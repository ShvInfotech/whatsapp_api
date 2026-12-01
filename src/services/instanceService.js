require('../../patch-caption');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Client, LocalAuth } = require('whatsapp-web.js');
const QRCode = require('qrcode');
const config = require('../config');
const { buildMessageMedia } = require('./mediaService');
const whatsappService = require('./whatsappService');
const {
  DEFAULT_PUPPETEER_ARGS,
  executeWithFrameRetry,
  ensurePageHealthyAndReady,
  withTimeout,
  getSocketStateSafe,
  isSessionLoggedOutOnPage,
  ensureClientSocketReady,
  isTransientSendError
} = require('./puppeteerHelper');

class InstanceService {
  constructor() {
    this.instances = new Map(); // instanceId -> InstanceState
    this.isInitialized = false;
  }

  /**
   * Safe read of data/instances.json
   */
  readStore() {
    try {
      if (!fs.existsSync(config.instancesDataPath)) {
        fs.writeFileSync(config.instancesDataPath, '[]', 'utf8');
        return [];
      }
      const raw = fs.readFileSync(config.instancesDataPath, 'utf8');
      return JSON.parse(raw || '[]');
    } catch (err) {
      console.error('[InstanceService] Error reading instances.json:', err);
      return [];
    }
  }

  /**
   * Safe write to data/instances.json
   */
  writeStore(data) {
    try {
      const dir = path.dirname(config.instancesDataPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(config.instancesDataPath, JSON.stringify(data, null, 2), 'utf8');
    } catch (err) {
      console.error('[InstanceService] Error writing instances.json:', err);
    }
  }

  /**
   * Initialize and restore all saved instances on server startup
   */
  async initAll() {
    if (this.isInitialized) return;
    this.isInitialized = true;

    console.log('[InstanceService] Booting Multi-Instance WhatsApp Manager...');
    const saved = this.readStore();

    for (const record of saved) {
      if (record.status === 'CONNECTED') {
        try {
          console.log(`[InstanceService] Restoring active instance ${record.name || ''} (${record.id})...`);
          await this.startClient(record.id, record.name, record.accessToken, record.createdAt);
          // Stagger instance startup to prevent simultaneous Chrome CPU/network choking on production
          await new Promise((resolve) => setTimeout(resolve, 3500));
        } catch (err) {
          console.error(`[InstanceService] Failed to restore instance ${record.id}:`, err);
        }
      } else {
        this.instances.set(record.id, {
          id: record.id,
          name: record.name,
          accessToken: record.accessToken,
          createdAt: record.createdAt,
          status: 'DISCONNECTED',
          qrCodeRaw: null,
          qrCodeDataUrl: null,
          clientInfo: null,
          lastConnectedAt: record.lastConnectedAt,
          lastDisconnectedAt: record.lastDisconnectedAt,
          lifecycleVersion: Date.now(),
          client: null,
          initPromise: null
        });
      }
    }
    console.log(`[InstanceService] Multi-Instance Manager loaded ${saved.length} instance(s).`);
  }

  /**
   * Generate SendBuddy-style 13-char uppercase hex ID
   */
  generateInstanceId() {
    return crypto.randomBytes(7).toString('hex').slice(0, 13).toUpperCase();
  }

  /**
   * Generate 24-character hex access token
   */
  generateAccessToken() {
    return crypto.randomBytes(12).toString('hex');
  }

  /**
   * Terminate any orphaned Chrome processes and clean stale lockfiles for an instance
   */
  cleanOrphanedBrowser(instanceId) {
    if (process.platform === 'win32') {
      try {
        const { execSync } = require('child_process');
        execSync(
          `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name = 'chrome.exe'\\" | Where-Object { $_.CommandLine -like '*session-${instanceId}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`,
          { stdio: 'ignore', timeout: 5000 }
        );
      } catch (_) {}
    } else {
      try {
        const { execSync } = require('child_process');
        execSync(`pkill -9 -f "session-${instanceId}"`, { stdio: 'ignore' });
      } catch (_) {}
    }

    try {
      const sessionDir = path.join(config.authDataPath, `session-${instanceId}`);
      if (fs.existsSync(sessionDir)) {
        const lockfile = path.join(sessionDir, 'lockfile');
        const singletonLock = path.join(sessionDir, 'SingletonLock');
        if (fs.existsSync(lockfile)) {
          try { fs.unlinkSync(lockfile); } catch (_) {}
        }
        if (fs.existsSync(singletonLock)) {
          try { fs.unlinkSync(singletonLock); } catch (_) {}
        }
      }
    } catch (_) {}
  }

  /**
   * Start a single WhatsApp Client instance
   */
  async startClient(instanceId, name, accessToken, createdAt) {
    const existing = this.instances.get(instanceId);
    if (existing && existing.client && (existing.status === 'INITIALIZING' || existing.status === 'AUTHENTICATING' || existing.status === 'CONNECTED')) {
      return existing;
    }
    if (existing && existing.initPromise) {
      return existing;
    }

    // Terminate any stale Chrome instances and remove stale locks
    this.cleanOrphanedBrowser(instanceId);

    const state = {
      id: instanceId,
      name: name || `Instance ${instanceId.slice(0, 6)}`,
      accessToken: accessToken || this.generateAccessToken(),
      createdAt: createdAt || new Date().toISOString(),
      status: 'INITIALIZING',
      qrCodeRaw: null,
      qrCodeDataUrl: null,
      clientInfo: null,
      lastConnectedAt: null,
      lastDisconnectedAt: null,
      lifecycleVersion: Date.now(),
      client: null,
      initPromise: null
    };

    this.instances.set(instanceId, state);

    const puppeteerOptions = {
      headless: config.headless,
      protocolTimeout: 180000,
      args: [...DEFAULT_PUPPETEER_ARGS]
    };

    if (config.chromePath) {
      puppeteerOptions.executablePath = config.chromePath;
    }

    const client = new Client({
      authTimeoutMs: 120000,
      takeoverOnConflict: true,
      takeoverTimeoutMs: 0,
      authStrategy: new LocalAuth({
        clientId: instanceId,
        dataPath: config.authDataPath
      }),
      puppeteer: puppeteerOptions
    });

    state.client = client;
    this.registerEvents(client, state);

    state.initPromise = client.initialize().catch((err) => {
      console.error(`[InstanceService] [${instanceId}] Initialization failed:`, err);
      state.status = 'DISCONNECTED';
    }).finally(() => {
      state.initPromise = null;
    });

    return state;
  }

  /**
   * Attach event listeners to an instance client
   */
  registerEvents(client, state) {
    const currentVersion = state.lifecycleVersion;
    const instanceId = state.id;

    client.on('loading_screen', (percent, message) => {
      if (state.lifecycleVersion !== currentVersion) return;
      state.loadingPercent = percent;
      console.log(`[InstanceService] [${instanceId}] Loading screen: ${percent}% - ${message}`);
    });

    client.on('qr', async (qr) => {
      if (state.lifecycleVersion !== currentVersion) return;
      const wasConnected = state.status === 'CONNECTED' || state.status === 'AUTHENTICATING';
      if (wasConnected) {
        console.warn(`[InstanceService] [${instanceId}] QR screen appeared while connected -> logged out from phone.`);
        this.stopInstanceWatchdog(state);
        state.clientInfo = null;
      }
      console.log(`[InstanceService] [${instanceId}] QR Code received.`);
      state.status = 'QR_READY';
      state.loadingPercent = 0;
      state.qrCodeRaw = qr;
      try {
        state.qrCodeDataUrl = await QRCode.toDataURL(qr, {
          width: 320,
          margin: 2,
          color: { dark: '#0f172a', light: '#ffffff' }
        });
      } catch (err) {
        console.error(`[InstanceService] [${instanceId}] QR Generation error:`, err);
      }
      this.updateStoreRecord(instanceId, wasConnected
        ? { status: state.status, phone: null, pushname: null }
        : { status: state.status }
      );
    });

    client.on('authenticated', () => {
      if (state.lifecycleVersion !== currentVersion) return;
      console.log(`[InstanceService] [${instanceId}] Authenticated.`);
      state.status = 'AUTHENTICATING';
      state.qrCodeRaw = null;
      state.qrCodeDataUrl = null;
      this.updateStoreRecord(instanceId, { status: state.status });

      // Start active connection poller to detect WhatsApp ready state without hanging
      let pollCount = 0;
      const authPollInterval = setInterval(async () => {
        pollCount += 1;
        if (state.lifecycleVersion !== currentVersion || state.status === 'CONNECTED' || pollCount > 40) {
          clearInterval(authPollInterval);
          return;
        }
        const connected = await this.syncConnectionState(instanceId);
        if (connected) {
          clearInterval(authPollInterval);
        }
      }, 1500);
    });

    client.on('ready', async () => {
      if (state.lifecycleVersion !== currentVersion) return;
      console.log(`[InstanceService] [${instanceId}] WhatsApp is READY and connected!`);
      state.status = 'CONNECTED';
      state.loadingPercent = 100;
      state.qrCodeRaw = null;
      state.qrCodeDataUrl = null;
      state.lastConnectedAt = new Date().toISOString();

      try {
        const info = client.info;
        if (info) {
          state.clientInfo = {
            pushname: info.pushname || 'User',
            phone: info.wid ? (info.wid.user || String(info.wid).replace(/\D/g, '')) : 'Unknown',
            platform: info.platform || 'Unknown'
          };
        }
      } catch (err) {
        console.warn(`[InstanceService] [${instanceId}] Could not read client.info:`, err);
      }

      this.updateStoreRecord(instanceId, {
        status: state.status,
        lastConnectedAt: state.lastConnectedAt,
        phone: state.clientInfo ? state.clientInfo.phone : null,
        pushname: state.clientInfo ? state.clientInfo.pushname : null
      });

      // Pre-warm LID and memoize patches
      whatsappService.primeContactLid(client, null).catch(() => {});
      this.startInstanceWatchdog(instanceId);
    });

    client.on('change_state', (sockState) => {
      if (state.lifecycleVersion !== currentVersion) return;
      console.log(`[InstanceService] [${instanceId}] Socket state changed: ${sockState}`);
      if (sockState === 'UNPAIRED' || sockState === 'UNPAIRED_IDLE' || sockState === 'SMB_TOS_BLOCK') {
        this.markInstanceLoggedOut(instanceId, `Socket state: ${sockState}`);
      } else if ((sockState === 'TIMEOUT' || sockState === 'CONFLICT') && state.status === 'CONNECTED') {
        ensureClientSocketReady(client, { logPrefix: `[InstanceService][${instanceId}]` })
          .then((res) => {
            if (res.loggedOut) {
              this.markInstanceLoggedOut(instanceId, `Socket check: ${res.state}`);
            } else if (!res.ok && res.needsRestart) {
              this.restartInstancePreservingSession(instanceId).catch(() => {});
            }
          })
          .catch(() => {});
      }
    });

    client.on('disconnected', (reason) => {
      if (state.lifecycleVersion !== currentVersion) return;
      console.warn(`[InstanceService] [${instanceId}] Disconnected:`, reason);
      const isPhoneLogout = reason === 'LOGOUT' || reason === 'UNPAIRED' || reason === 'UNPAIRED_IDLE';
      if (isPhoneLogout) {
        this.markInstanceLoggedOut(instanceId, `Disconnected: ${reason}`);
        return;
      }
      this.stopInstanceWatchdog(state);
      state.status = 'DISCONNECTED';
      state.clientInfo = null;
      state.loadingPercent = 0;
      state.qrCodeRaw = null;
      state.qrCodeDataUrl = null;
      state.lastDisconnectedAt = new Date().toISOString();
      this.updateStoreRecord(instanceId, {
        status: state.status,
        lastDisconnectedAt: state.lastDisconnectedAt
      });
    });

    client.on('auth_failure', (msg) => {
      if (state.lifecycleVersion !== currentVersion) return;
      console.error(`[InstanceService] [${instanceId}] Authentication failure:`, msg);
      this.stopInstanceWatchdog(state);
      state.status = 'AUTH_FAILURE';
      state.loadingPercent = 0;
      state.qrCodeRaw = null;
      state.qrCodeDataUrl = null;
      this.updateStoreRecord(instanceId, { status: state.status });
    });
  }

  /**
   * Marks an instance as logged out (e.g. manual logout from mobile phone) and clears stale phone metadata
   */
  markInstanceLoggedOut(instanceId, reason = 'LOGOUT') {
    const state = this.instances.get(instanceId);
    console.warn(`[InstanceService] [${instanceId}] Marking instance DISCONNECTED (${reason}).`);
    if (state) {
      this.stopInstanceWatchdog(state);
      state.status = 'DISCONNECTED';
      state.clientInfo = null;
      if (state.client) {
        try { state.client.info = null; } catch (_) {}
      }
      state.loadingPercent = 0;
      state.qrCodeRaw = null;
      state.qrCodeDataUrl = null;
      state.lastDisconnectedAt = new Date().toISOString();
    }
    this.updateStoreRecord(instanceId, {
      status: 'DISCONNECTED',
      phone: null,
      pushname: null,
      lastDisconnectedAt: new Date().toISOString()
    });
  }

  /**
   * Periodic keep-alive & socket watchdog (every 30s) to detect mobile logout & heal stale sockets
   */
  startInstanceWatchdog(instanceId) {
    const state = this.instances.get(instanceId);
    if (!state) return;
    this.stopInstanceWatchdog(state);

    state.healthInterval = setInterval(async () => {
      const cur = this.instances.get(instanceId);
      if (!cur || cur !== state || cur.status !== 'CONNECTED' || !cur.client || cur.sessionRestartPromise) {
        return;
      }
      try {
        // 1. Detect if user manually logged out from their phone (page reverted to QR screen)
        if (await isSessionLoggedOutOnPage(cur.client)) {
          this.markInstanceLoggedOut(instanceId, 'Watchdog detected QR/logout screen');
          return;
        }

        const sockState = await getSocketStateSafe(cur.client, 5000);
        if (sockState === 'CONNECTED') {
          await withTimeout(
            cur.client.pupPage.evaluate(() => {
              try {
                window.require?.('WAWebPresenceChatAction')?.sendPresenceAvailable?.();
              } catch (_) {}
              return true;
            }),
            4000,
            'keepAlivePing'
          ).catch(() => {});
          return;
        }

        console.warn(`[InstanceService] [${instanceId}] [Watchdog] Session stale (Socket.state=${sockState}). Healing...`);
        const res = await ensureClientSocketReady(cur.client, { logPrefix: `[InstanceService][${instanceId}][Watchdog]` });
        if (res.loggedOut) {
          this.markInstanceLoggedOut(instanceId, `Watchdog socket=${res.state}`);
        } else if (!res.ok && res.needsRestart) {
          await this.restartInstancePreservingSession(instanceId);
        }
      } catch (err) {
        console.warn(`[InstanceService] [${instanceId}] [Watchdog] Health check error:`, err.message);
      }
    }, 30000);

    if (typeof state.healthInterval.unref === 'function') {
      state.healthInterval.unref();
    }
  }

  stopInstanceWatchdog(state) {
    if (state && state.healthInterval) {
      clearInterval(state.healthInterval);
      state.healthInterval = null;
    }
  }

  /**
   * Soft-restart an instance client using its saved LocalAuth session (NO logout, NO QR rescan)
   */
  async restartInstancePreservingSession(instanceId) {
    const state = this.instances.get(instanceId);
    if (state && state.sessionRestartPromise) {
      return state.sessionRestartPromise;
    }

    const record = this.getInstanceRecord(instanceId);
    if (!record) return false;

    const restartWork = (async () => {
      console.warn(`[InstanceService] [${instanceId}] Soft-restarting client while preserving LocalAuth session...`);
      if (state) {
        this.stopInstanceWatchdog(state);
        state.lifecycleVersion = Date.now();
        if (state.client) {
          await withTimeout(state.client.destroy(), 6000, 'destroyStaleInstance').catch(() => {});
        }
        state.client = null;
        state.status = 'DISCONNECTED';
        state.initPromise = null;
      }

      this.cleanOrphanedBrowser(instanceId);
      const nextState = await this.startClient(record.id, record.name, record.accessToken, record.createdAt);

      for (let i = 0; i < 30; i++) {
        if (nextState.status === 'CONNECTED') {
          console.log(`[InstanceService] [${instanceId}] Soft-restart succeeded! Instance is CONNECTED again.`);
          return true;
        }
        if (nextState.status === 'QR_READY' || nextState.status === 'AUTH_FAILURE') {
          return false;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      return nextState.status === 'CONNECTED';
    })();

    if (state) {
      state.sessionRestartPromise = restartWork.finally(() => {
        if (state) state.sessionRestartPromise = null;
      });
      return state.sessionRestartPromise;
    }
    return restartWork;
  }

  /**
   * Actively check and sync connected state from client socket/page
   */
  async syncConnectionState(instanceId) {
    const state = this.instances.get(instanceId);
    if (!state || !state.client) return false;

    if (state.status === 'CONNECTED' && state.clientInfo?.phone && state.clientInfo.phone !== 'Unknown') {
      return true;
    }

    try {
      const client = state.client;

      // 0. If page is showing QR/logout screen, immediately mark logged out & never flip to CONNECTED
      if (await isSessionLoggedOutOnPage(client)) {
        if (state.status !== 'QR_READY') {
          this.markInstanceLoggedOut(instanceId, 'syncConnectionState detected QR/logout screen');
        }
        return false;
      }

      let isConnected = false;

      // 1. Check live socket state (authoritative source)
      const socketState = await getSocketStateSafe(client, 4000);
      if (socketState === 'UNPAIRED' || socketState === 'UNPAIRED_IDLE' || socketState === 'SMB_TOS_BLOCK') {
        this.markInstanceLoggedOut(instanceId, `syncConnectionState socket=${socketState}`);
        return false;
      }
      if (socketState === 'CONNECTED') {
        isConnected = true;
      }

      // If socket is NOT CONNECTED, never falsely restore CONNECTED from stale cached client.info
      if (!isConnected) {
        return false;
      }

      // 2. Read client.info (or inspect page if client.info is not populated yet)
      let info = client.info;
      let phone = info?.wid ? (info.wid.user || String(info.wid).replace(/\D/g, '')) : null;
      let pushname = info?.pushname || null;
      let platform = info?.platform || 'WhatsApp Web';

      if ((!phone || phone === 'Unknown') && client.pupPage) {
        try {
          const evalData = await client.pupPage.evaluate(() => {
            try {
              const me = window.require?.('WAWebUserPrefsMeUser')?.getMaybeMePnUser?.() ||
                         window.require?.('WAWebUserPrefsMeUser')?.getMaybeMeLidUser?.() ||
                         window.Store?.Conn?.wid?._serialized ||
                         window.Store?.User?.getMaybeMeUser?.()?._serialized;
              const name = window.Store?.Conn?.pushname ||
                           window.require?.('WAWebConnModel')?.Conn?.pushname || '';
              return { me: me ? String(me) : null, name };
            } catch (e) {
              return null;
            }
          }).catch(() => null);

          if (evalData?.me) {
            phone = evalData.me.replace(/\D/g, '');
            pushname = evalData.name || pushname;
          }
        } catch (_) {}
      }

      if (isConnected) {
        state.status = 'CONNECTED';
        state.qrCodeRaw = null;
        state.qrCodeDataUrl = null;
        state.lastConnectedAt = state.lastConnectedAt || new Date().toISOString();
        state.clientInfo = {
          pushname: pushname || state.clientInfo?.pushname || 'User',
          phone: phone || state.clientInfo?.phone || 'Connected',
          platform: platform
        };

        this.updateStoreRecord(instanceId, {
          status: state.status,
          lastConnectedAt: state.lastConnectedAt,
          phone: state.clientInfo.phone,
          pushname: state.clientInfo.pushname
        });
        return true;
      }
    } catch (err) {
      console.warn(`[InstanceService] [${instanceId}] syncConnectionState warning:`, err.message);
    }
    return false;
  }

  /**
   * Helper to update record metadata in data/instances.json
   */
  updateStoreRecord(instanceId, updates) {
    const list = this.readStore();
    const idx = list.findIndex((x) => x.id === instanceId);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...updates, updatedAt: new Date().toISOString() };
      this.writeStore(list);
    }
  }

  updateInstanceRecord(instanceId, updates) {
    this.updateStoreRecord(instanceId, updates);
    const state = this.instances.get(instanceId);
    if (state) {
      if (updates.phone !== undefined && state.clientInfo) state.clientInfo.phone = updates.phone;
      if (updates.pushname !== undefined && state.clientInfo) state.clientInfo.pushname = updates.pushname;
      if (updates.status !== undefined) state.status = updates.status;
    }
  }

  /**
   * Create a new instance
   */
  async createInstance(name, ownerUserId = null) {
    const instanceId = this.generateInstanceId();
    const accessToken = this.generateAccessToken();
    const createdAt = new Date().toISOString();

    const newRecord = {
      id: instanceId,
      name: name ? name.trim() : `Instance ${instanceId.slice(0, 6)}`,
      ownerUserId: ownerUserId ? ownerUserId.toString() : null,
      accessToken,
      createdAt,
      status: 'INITIALIZING',
      phone: null,
      pushname: null,
      lastConnectedAt: null,
      lastDisconnectedAt: null
    };

    const list = this.readStore();
    list.unshift(newRecord);
    this.writeStore(list);

    const state = await this.startClient(instanceId, newRecord.name, accessToken, createdAt);
    return this.serializeInstance(state);
  }

  /**
   * Get all instances formatted for dashboard
   */
  getAllInstances() {
    const list = this.readStore();
    const results = [];

    // Always include Default Device session at top
    try {
      const whatsappService = require('./whatsappService');
      const defaultStatus = whatsappService.getStatus();
      results.push({
        id: config.sessionId || 'safevault-session',
        name: 'Default Device (Primary)',
        accessToken: config.apiKey || 'safevault_default_token',
        isDefault: true,
        createdAt: 'Primary Session',
        status: defaultStatus.status,
        isConnected: defaultStatus.isConnected,
        qrReady: defaultStatus.qrReady,
        phone: (defaultStatus.clientInfo && defaultStatus.clientInfo.phone) || null,
        pushname: (defaultStatus.clientInfo && defaultStatus.clientInfo.pushname) || null,
        lastConnectedAt: defaultStatus.lastConnectedAt
      });
    } catch (_) {}

    for (const record of list) {
      if (record.id === config.sessionId) continue;
      const active = this.instances.get(record.id);
      results.push({
        id: record.id,
        name: record.name,
        ownerUserId: record.ownerUserId || null,
        accessToken: record.accessToken,
        createdAt: record.createdAt,
        status: active ? active.status : (record.status || 'DISCONNECTED'),
        isConnected: active ? active.status === 'CONNECTED' : false,
        qrReady: active ? active.status === 'QR_READY' : false,
        phone: (active && active.clientInfo && active.clientInfo.phone) || record.phone || null,
        pushname: (active && active.clientInfo && active.clientInfo.pushname) || record.pushname || null,
        lastConnectedAt: (active && active.lastConnectedAt) || record.lastConnectedAt || null
      });
    }

    return results;
  }

  /** Get only the WhatsApp instances owned by one registered user. */
  getInstancesForUser(userId) {
    const ownerId = userId.toString();
    return this.getAllInstances().filter((instance) => instance.ownerUserId === ownerId);
  }

  /**
   * Backfill an instance for users created before instance ownership was added.
   * This also makes user login resilient if a previous instance record was lost.
   */
  async ensureUserInstance(user) {
    const ownerId = user._id.toString();
    const existing = this.getInstancesForUser(ownerId);
    if (existing.length) {
      const record = existing[0];
      if (!this.instances.has(record.id)) {
        await this.startClient(record.id, record.name, record.accessToken, record.createdAt);
      }
      return existing[0];
    }
    return this.createInstance(`${user.fullName || user.username}'s WhatsApp`, ownerId);
  }

  /** A user can only access their own instance. */
  userOwnsInstance(userId, instanceId) {
    const record = this.getInstanceRecord(instanceId);
    return Boolean(record && record.ownerUserId === userId.toString());
  }

  /**
   * Find an instance state by ID
   */
  getInstance(instanceId) {
    return this.instances.get(instanceId) || null;
  }

  /**
   * Get instance record from JSON store
   */
  getInstanceRecord(instanceId) {
    const list = this.readStore();
    return list.find((x) => x.id === instanceId) || null;
  }

  /**
   * Validate instance_id and access_token
   */
  validateAuth(instanceId, accessToken) {
    if (!instanceId || !accessToken) return { valid: false, error: 'Missing instance_id or access_token' };

    // Check if targeting default device
    if (instanceId === config.sessionId || instanceId === 'default' || instanceId === 'safevault-session') {
      const defaultToken = config.apiKey || 'safevault_default_token';
      if (accessToken === defaultToken || !config.apiKey) {
        return { valid: true, record: { id: config.sessionId, name: 'Default Device' } };
      }
      return { valid: false, error: 'Invalid access_token for default device.' };
    }

    const record = this.getInstanceRecord(instanceId);
    if (!record) {
      return { valid: false, error: 'Instance not found. Check instance_id.' };
    }
    if (record.accessToken !== accessToken) {
      return { valid: false, error: 'Invalid access_token.' };
    }
    return { valid: true, record };
  }

  /**
   * Get QR code for an instance
   */
  async getInstanceQr(instanceId) {
    // If targeting default device
    if (instanceId === config.sessionId || instanceId === 'default' || instanceId === 'safevault-session') {
      const whatsappService = require('./whatsappService');
      const qrInfo = whatsappService.getQrCode();
      const qrUrl = qrInfo.qrDataUrl || qrInfo.qrRaw;
      return {
        status: qrInfo.status,
        isConnected: qrInfo.isConnected,
        qrReady: qrInfo.qrReady,
        qr: qrUrl,
        qrDataUrl: qrInfo.qrDataUrl,
        qrRaw: qrInfo.qrRaw,
        phone: qrInfo.clientInfo ? qrInfo.clientInfo.phone : null,
        pushname: qrInfo.clientInfo ? qrInfo.clientInfo.pushname : null
      };
    }

    let state = this.instances.get(instanceId);
    if (!state) {
      const record = this.getInstanceRecord(instanceId);
      if (record) {
        state = await this.startClient(record.id, record.name, record.accessToken, record.createdAt);
      } else {
        return null;
      }
    } else if (!state.client && !state.initPromise) {
      const record = this.getInstanceRecord(instanceId);
      if (record && !state._isAutoStarting) {
        state._isAutoStarting = true;
        this.startClient(record.id, record.name, record.accessToken, record.createdAt)
          .finally(() => { if (state) state._isAutoStarting = false; });
      }
    }

    // Actively verify connection if authenticating or client is active
    if (state.status === 'AUTHENTICATING' || (state.client && state.status !== 'CONNECTED')) {
      await this.syncConnectionState(instanceId);
    }

    let dataUrl = state.qrCodeDataUrl;
    if (!dataUrl && state.qrCodeRaw) {
      try {
        dataUrl = await QRCode.toDataURL(state.qrCodeRaw, {
          width: 320,
          margin: 2,
          color: { dark: '#0f172a', light: '#ffffff' }
        });
        state.qrCodeDataUrl = dataUrl;
      } catch (_) {}
    }

    const hasQr = Boolean(dataUrl || state.qrCodeRaw);
    return {
      status: state.status,
      isConnected: state.status === 'CONNECTED',
      qrReady: hasQr,
      qr: dataUrl || state.qrCodeRaw,
      qrDataUrl: dataUrl,
      qrRaw: state.qrCodeRaw,
      phone: state.clientInfo ? state.clientInfo.phone : null,
      pushname: state.clientInfo ? state.clientInfo.pushname : null,
      loadingPercent: state.loadingPercent || 0
    };
  }

  /**
   * Request an 8-digit WhatsApp pairing code for phone number linking
   */
  async requestPairingCode(instanceId, phoneNumber) {
    const cleanPhone = String(phoneNumber || '').replace(/\D/g, '');
    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      throw new Error('Please enter a valid WhatsApp phone number with country code (digits only, e.g. 919876543210).');
    }

    let state = this.instances.get(instanceId);
    if (!state) {
      const record = this.getInstanceRecord(instanceId);
      if (!record) {
        throw new Error('WhatsApp instance not found.');
      }
      state = await this.startClient(record.id, record.name, record.accessToken, record.createdAt);
    }

    if (state.status === 'CONNECTED') {
      throw new Error('WhatsApp is already connected for this instance.');
    }

    if (state.initPromise) {
      await state.initPromise.catch(() => {});
    }

    if (!state.client || !state.client.pupPage) {
      throw new Error('WhatsApp client is still initializing. Please wait a few seconds and try again.');
    }

    const timeoutMs = 30000;
    const pairingPromise = state.client.requestPairingCode(cleanPhone, true);
    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('Timed out waiting for WhatsApp pairing code. Please refresh QR and try again.')), timeoutMs);
    });

    const code = await Promise.race([pairingPromise, timeoutPromise]);
    const rawCode = String(code || '').trim().toUpperCase();
    if (!rawCode) {
      throw new Error('WhatsApp did not return a pairing code. Please try again.');
    }

    const formattedCode = rawCode.length === 8
      ? `${rawCode.slice(0, 4)}-${rawCode.slice(4)}`
      : rawCode;

    return {
      code: rawCode,
      formattedCode,
      phoneNumber: cleanPhone
    };
  }

  /**
   * Send WhatsApp message from a specific instance
   */
  async sendMessage(instanceId, recipientPhone, message, mediaOptions = null) {
    // Check if targeting default session
    if (instanceId === config.sessionId || instanceId === 'default' || instanceId === 'safevault-session') {
      const sent = await whatsappService.sendMessage(recipientPhone, message, mediaOptions);
      return {
        messageId: sent.messageId,
        to: sent.recipient,
        from: whatsappService.clientInfo ? whatsappService.clientInfo.phone : 'Default',
        timestamp: sent.timestamp
      };
    }

    let state = this.instances.get(instanceId);
    if (!state) {
      const record = this.readStore().find((r) => r.id === instanceId);
      if (record && record.phone) {
        console.log(`[InstanceService] [${instanceId}] Starting client on demand...`);
        try {
          state = await this.startClient(record.id, record.name, record.accessToken, record.createdAt);
        } catch (e) {
          console.warn(`[InstanceService] [${instanceId}] Failed to auto-start client:`, e.message);
        }
      }
    }

    if (!state) {
      throw new Error(`Instance '${instanceId}' is not active on this server.`);
    }

    if (state.status !== 'CONNECTED' || !state.client) {
      const record = this.readStore().find((r) => r.id === instanceId);
      if (record && record.phone && (state.status === 'DISCONNECTED' || !state.client) && !state.initPromise) {
        console.log(`[InstanceService] [${instanceId}] Instance is disconnected. Attempting auto-reconnection...`);
        try {
          const restored = await this.startClient(record.id, record.name, record.accessToken, record.createdAt);
          if (restored && restored.status === 'CONNECTED' && restored.client) {
            state = restored;
          }
        } catch (restErr) {
          console.warn(`[InstanceService] [${instanceId}] Auto-reconnect attempt failed:`, restErr.message);
        }
      }
    }

    if (state.sessionRestartPromise) {
      await state.sessionRestartPromise.catch(() => {});
      state = this.instances.get(instanceId) || state;
    }

    if (state.status !== 'CONNECTED' || !state.client) {
      throw new Error(`WhatsApp instance '${state.name || instanceId}' is not connected. Current status: ${state.status}`);
    }

    // Verify socket is genuinely CONNECTED (not stuck in TIMEOUT/OPENING/CONFLICT) & soft-recover if stale
    const socketCheck = await ensureClientSocketReady(state.client, { logPrefix: `[InstanceService][${instanceId}]` });
    if (socketCheck.loggedOut) {
      this.markInstanceLoggedOut(instanceId, `Send check socket=${socketCheck.state}`);
      throw new Error(`WhatsApp instance '${state.name || instanceId}' was logged out from phone. Please scan QR code again.`);
    }
    if (!socketCheck.ok && socketCheck.needsRestart) {
      const restarted = await this.restartInstancePreservingSession(instanceId);
      state = this.instances.get(instanceId) || state;
      if (!restarted || state.status !== 'CONNECTED' || !state.client) {
        throw new Error(`WhatsApp instance '${state.name || instanceId}' could not auto-recover (socket=${socketCheck.state}).`);
      }
    }

    if (!recipientPhone || !recipientPhone.toString().trim()) {
      throw new Error('Recipient phone number is required.');
    }

    const hasMedia = !!mediaOptions;
    const msgText = message !== undefined && message !== null ? message.toString().trim() : '';

    if (!msgText && !hasMedia) {
      throw new Error('Message content or image attachment is required.');
    }

    // Sanitize phone number (strip all non-digits, e.g. +, spaces, dashes)
    let sanitized = recipientPhone.toString().replace(/\D/g, '');
    if (sanitized.startsWith('00')) sanitized = sanitized.slice(2);
    else if (sanitized.startsWith('0')) sanitized = sanitized.slice(1);
    // If exactly 10 digits, auto-prefix India country code (91)
    if (sanitized.length === 10) {
      sanitized = `91${sanitized}`;
    }
    if (sanitized.length < 10 || sanitized.length > 15) {
      throw new Error(`Invalid phone number length (${sanitized.length} digits). Provide full number with country code.`);
    }

    const chatId = `${sanitized}@c.us`;
    let targetJid = chatId;

    // Resolve registered WhatsApp ID via getNumberId with detached frame retry
    try {
      if (typeof state.client.getNumberId === 'function') {
        const numberDetails = await executeWithFrameRetry(
          () => state.client.getNumberId(sanitized),
          state.client,
          { maxRetries: 3, initialDelay: 800, logPrefix: `[InstanceService][${instanceId}]` }
        );
        if (numberDetails && numberDetails._serialized) {
          targetJid = numberDetails._serialized;
        }
      }
    } catch (checkErr) {
      console.warn(`[InstanceService] [${instanceId}] getNumberId check warning:`, checkErr.message);
    }

    // Prime LID cache to prevent WhatsApp Web "No LID for user" errors
    let lidInfo = null;
    try {
      lidInfo = await whatsappService.primeContactLid(state.client, targetJid);
    } catch (lidErr) {
      console.warn(`[InstanceService] [${instanceId}] LID priming warning:`, lidErr.message);
    }

    const captionText = msgText || (mediaOptions && mediaOptions.caption ? mediaOptions.caption.toString().trim() : '');

    console.log(`[InstanceService] [${instanceId}] Send request -> recipient: ${sanitized}, message length: ${msgText.length}, hasImage: ${hasMedia}, caption length: ${captionText.length}`);

    // Build media attachment if provided
    let media = null;
    if (hasMedia) {
      media = await buildMessageMedia(mediaOptions);
      if (!media) {
        throw new Error('Could not parse image attachment.');
      }

      // Convert WebP to JPEG so WhatsApp Web sends it as a standard photo with caption (not a sticker without caption)
      if (media.mimetype && media.mimetype.includes('webp') && state.client && state.client.pupPage) {
        try {
          const convertedJpeg = await executeWithFrameRetry(
            () => state.client.pupPage.evaluate(async (base64Webp) => {
              return new Promise((resolve) => {
                const img = new Image();
                img.onload = () => {
                  try {
                    const canvas = document.createElement('canvas');
                    canvas.width = img.naturalWidth || 800;
                    canvas.height = img.naturalHeight || 800;
                    const ctx = canvas.getContext('2d');
                    ctx.fillStyle = '#FFFFFF';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    ctx.drawImage(img, 0, 0);
                    resolve(canvas.toDataURL('image/jpeg', 0.92));
                  } catch (e) {
                    resolve(null);
                  }
                };
                img.onerror = () => resolve(null);
                img.src = base64Webp.startsWith('data:') ? base64Webp : `data:image/webp;base64,${base64Webp}`;
              });
            }, media.data),
            state.client,
            { maxRetries: 2, initialDelay: 500, logPrefix: `[InstanceService][${instanceId}]` }
          );

          if (convertedJpeg && convertedJpeg.startsWith('data:image/jpeg;base64,')) {
            media.data = convertedJpeg.replace(/^data:image\/jpeg;base64,/, '');
            media.mimetype = 'image/jpeg';
            media.filename = (media.filename || 'attachment').replace(/\.webp$/i, '') + '.jpg';
            console.log(`[InstanceService] [${instanceId}] Converted WebP attachment to JPEG (${media.filename}) so caption is sent.`);
          }
        } catch (convErr) {
          console.warn(`[InstanceService] [${instanceId}] WebP to JPEG conversion warning:`, convErr.message);
        }
      }
    }

    // Helper to send content with LID & standard chatId recovery and detached frame / stale socket resilience
    const sendToTarget = async (content, options = null) => {
      const sendOpts = { ...(options || {}), sendSeen: false };
      const doSend = (to) => {
        const curClient = (this.instances.get(instanceId) || state).client;
        return withTimeout(
          curClient.sendMessage(to, content, sendOpts),
          45000,
          'WhatsApp sendMessage'
        );
      };

      try {
        return await executeWithFrameRetry(
          () => doSend(targetJid),
          state.client,
          { maxRetries: 3, initialDelay: 1000, logPrefix: `[InstanceService][${instanceId}]` }
        );
      } catch (sendErr) {
        console.warn(`[InstanceService] [${instanceId}] Send to ${targetJid} failed (${sendErr.message}). Attempting recovery...`);

        // If transient socket/timeout/page error occurred, heal socket (or soft-restart session) and retry once
        if (isTransientSendError(sendErr)) {
          try {
            const curState = this.instances.get(instanceId) || state;
            const rec = await ensureClientSocketReady(curState.client, { logPrefix: `[InstanceService][${instanceId}][SendRecovery]` });
            let canRetry = rec.ok;
            if (!rec.ok && rec.needsRestart) {
              canRetry = await this.restartInstancePreservingSession(instanceId);
            }
            const refreshed = this.instances.get(instanceId) || state;
            if (canRetry && refreshed.client) {
              return await doSend(targetJid);
            }
          } catch (recoveryErr) {
            console.warn(`[InstanceService] [${instanceId}] Socket/session recovery retry failed:`, recoveryErr.message);
          }
        }

        // If "No LID for user" occurs, attempt to force contact & chat store sync
        if (sendErr.message && sendErr.message.includes('No LID for user') && state.client && state.client.pupPage) {
          try {
            console.log(`[InstanceService] [${instanceId}] Syncing contact & chat store to resolve LID for ${targetJid}...`);
            await state.client.pupPage.evaluate(async (jid) => {
              try {
                const widFactory = window.require ? window.require('WAWebWidFactory') : null;
                const findChatAction = window.require ? window.require('WAWebFindChatAction') : null;
                const queryJob = window.require ? window.require('WAWebQueryExistsJob') : null;
                if (widFactory && widFactory.createWid) {
                  const wid = widFactory.createWid(jid);
                  if (queryJob && typeof queryJob.queryWidExists === 'function') {
                    await queryJob.queryWidExists(wid);
                  }
                  if (findChatAction && typeof findChatAction.findOrCreateLatestChat === 'function') {
                    await findChatAction.findOrCreateLatestChat(wid);
                  }
                }
              } catch (_) {}
            }, targetJid);

            return await executeWithFrameRetry(
              () => doSend(targetJid),
              state.client,
              { maxRetries: 2, initialDelay: 1000, logPrefix: `[InstanceService][${instanceId}]` }
            );
          } catch (syncRetryErr) {
            console.warn(`[InstanceService] [${instanceId}] Post-sync retry failed:`, syncRetryErr.message);
          }
        }

        // 1. Try sending directly to LID if available and different from targetJid
        if (lidInfo && lidInfo.lid && lidInfo.lid !== targetJid) {
          try {
            console.log(`[InstanceService] [${instanceId}] Retrying send directly to LID: ${lidInfo.lid}`);
            return await executeWithFrameRetry(
              () => doSend(lidInfo.lid),
              state.client,
              { maxRetries: 2, initialDelay: 1000, logPrefix: `[InstanceService][${instanceId}]` }
            );
          } catch (lidRetryErr) {
            console.warn(`[InstanceService] [${instanceId}] Direct LID send failed:`, lidRetryErr.message);
          }
        }

        // 2. Try sending to raw chatId if target was different
        if (targetJid !== chatId) {
          try {
            console.log(`[InstanceService] [${instanceId}] Retrying send to standard chatId: ${chatId}`);
            return await executeWithFrameRetry(
              () => doSend(chatId),
              state.client,
              { maxRetries: 2, initialDelay: 1000, logPrefix: `[InstanceService][${instanceId}]` }
            );
          } catch (chatRetryErr) {
            console.warn('[InstanceService] Standard chatId send failed:', chatRetryErr.message);
          }
        }

        if (sendErr.message && sendErr.message.includes('No LID for user')) {
          throw new Error(`Recipient (+${sanitized}) is not registered on WhatsApp or does not have an active account.`);
        }

        throw sendErr;
      }
    };

    // Send Message:
    // 1. Image + Text (<= 1024 chars): client.sendMessage(targetJid, media, { caption: message })
    // 2. Image + Text (> 1024 chars): fallback: send image first, 2s delay, then send text separately
    // 3. Only Image: client.sendMessage(targetJid, media)
    // 4. Only Text: client.sendMessage(targetJid, msgText)
    let sent = null;
    if (hasMedia) {
      if (captionText) {
        if (captionText.length <= 1024) {
          console.log(`[InstanceService] [${instanceId}] Sending combined photo + caption (${captionText.length} chars) to ${targetJid}`);
          sent = await sendToTarget(media, { caption: captionText });
        } else {
          console.log(`[InstanceService] [${instanceId}] Caption exceeds 1024 chars (${captionText.length} chars). Fallback: sending image first, then text after 2s delay.`);
          sent = await sendToTarget(media);
          await new Promise((r) => setTimeout(r, 2000));
          const textSent = await sendToTarget(captionText);
          if (textSent) sent = textSent;
        }
      } else {
        console.log(`[InstanceService] [${instanceId}] Sending photo only to ${targetJid}`);
        sent = await sendToTarget(media);
      }
    } else {
      console.log(`[InstanceService] [${instanceId}] Sending text message only (${msgText.length} chars) to ${targetJid}`);
      sent = await sendToTarget(msgText);
    }

    const messageId = (sent && sent.id && sent.id._serialized)
      ? sent.id._serialized
      : (sent && sent.id ? sent.id : `msg_${Date.now()}`);

    return {
      messageId: messageId,
      to: sanitized,
      from: state.clientInfo ? state.clientInfo.phone : 'Me',
      timestamp: (sent && sent.timestamp) ? sent.timestamp : Math.floor(Date.now() / 1000)
    };
  }

  /**
   * Reset session and generate fresh QR for an instance
   */
  async resetInstanceSession(instanceId) {
    const state = this.instances.get(instanceId);
    if (state) {
      this.stopInstanceWatchdog(state);
      state.lifecycleVersion = Date.now();
      state.status = 'INITIALIZING';
      state.qrCodeRaw = null;
      state.qrCodeDataUrl = null;
      state.clientInfo = null;

      if (state.client) {
        try {
          await state.client.logout().catch(() => {});
          await state.client.destroy().catch(() => {});
        } catch (_) {}
      }
    }

    // Ensure Chrome processes are killed so Windows unlocks the directory
    this.cleanOrphanedBrowser(instanceId);

    // Remove session directory on disk
    const sessionDir = path.join(config.authDataPath, `session-${instanceId}`);
    try {
      if (fs.existsSync(sessionDir)) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
        console.log(`[InstanceService] [${instanceId}] Removed session directory.`);
      }
    } catch (rmErr) {
      console.warn(`[InstanceService] [${instanceId}] Could not delete session dir:`, rmErr.message);
    }

    // Restart client
    const record = this.getInstanceRecord(instanceId);
    if (record) {
      this.instances.delete(instanceId);
      return await this.startClient(record.id, record.name, record.accessToken, record.createdAt);
    }
    return null;
  }

  /**
   * Delete an instance completely
   */
  async deleteInstance(instanceId) {
    if (instanceId === config.sessionId || instanceId === 'default' || instanceId === 'safevault-session') {
      throw new Error('Cannot delete primary default session.');
    }

    const state = this.instances.get(instanceId);
    if (state && state.client) {
      try {
        state.lifecycleVersion = Date.now();
        await state.client.logout().catch(() => {});
        await state.client.destroy().catch(() => {});
      } catch (_) {}
      this.instances.delete(instanceId);
    }

    // Remove session dir
    const sessionDir = path.join(config.authDataPath, `session-${instanceId}`);
    try {
      if (fs.existsSync(sessionDir)) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
      }
    } catch (_) {}

    // Remove from JSON store
    const list = this.readStore();
    const filtered = list.filter((x) => x.id !== instanceId);
    this.writeStore(filtered);

    return true;
  }

  /**
   * Graceful shutdown of all instances
   */
  async destroyAll() {
    console.log('[InstanceService] Terminating all active WhatsApp instances...');
    for (const [id, state] of this.instances.entries()) {
      this.stopInstanceWatchdog(state);
      if (state.client) {
        try {
          await state.client.destroy();
          console.log(`[InstanceService] Instance ${id} closed.`);
        } catch (_) {}
      }
    }
    this.instances.clear();
  }

  serializeInstance(state) {
    return {
      id: state.id,
      name: state.name,
      accessToken: state.accessToken,
      createdAt: state.createdAt,
      status: state.status,
      isConnected: state.status === 'CONNECTED',
      qrReady: state.status === 'QR_READY',
      phone: state.clientInfo ? state.clientInfo.phone : null,
      pushname: state.clientInfo ? state.clientInfo.pushname : null,
      lastConnectedAt: state.lastConnectedAt
    };
  }
}

// Export Singleton Instance
module.exports = new InstanceService();
