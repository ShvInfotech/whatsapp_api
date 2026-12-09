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
    this.profilePicCache = new Map(); // chatId -> { url, fetchedAt }
    this.mediaCache = new Map(); // messageId -> { mimetype, data, filename, isThumbnail }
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
      const isDocumentMedia = media && media.mimetype && !media.mimetype.startsWith('image/') && !media.mimetype.startsWith('video/') && !media.mimetype.startsWith('audio/');
      const mediaSendOpts = isDocumentMedia ? { sendMediaAsDocument: true } : {};

      if (captionText) {
        if (captionText.length <= 1024) {
          console.log(`[InstanceService] [${instanceId}] Sending combined ${isDocumentMedia ? 'document' : 'photo'} + caption (${captionText.length} chars) to ${targetJid}`);
          sent = await sendToTarget(media, { ...mediaSendOpts, caption: captionText });
        } else {
          console.log(`[InstanceService] [${instanceId}] Caption exceeds 1024 chars (${captionText.length} chars). Fallback: sending media first, then text after 2s delay.`);
          sent = await sendToTarget(media, mediaSendOpts);
          await new Promise((r) => setTimeout(r, 2000));
          const textSent = await sendToTarget(captionText);
          if (textSent) sent = textSent;
        }
      } else {
        console.log(`[InstanceService] [${instanceId}] Sending ${isDocumentMedia ? 'document' : 'photo'} only to ${targetJid}`);
        sent = await sendToTarget(media, mediaSendOpts);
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

  /**
   * Ensure the target instance is connected and its WhatsApp socket is ready.
   */
  async getConnectedClientState(instanceId) {
    let state = this.instances.get(instanceId);
    if (!state) {
      const record = this.readStore().find((r) => r.id === instanceId);
      if (record && record.phone) {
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

    const socketCheck = await ensureClientSocketReady(state.client, { logPrefix: `[InstanceService][${instanceId}]` });
    if (socketCheck.loggedOut) {
      this.markInstanceLoggedOut(instanceId, `Chat check socket=${socketCheck.state}`);
      throw new Error(`WhatsApp instance '${state.name || instanceId}' was logged out from phone. Please scan QR code again.`);
    }
    if (!socketCheck.ok && socketCheck.needsRestart) {
      const restarted = await this.restartInstancePreservingSession(instanceId);
      state = this.instances.get(instanceId) || state;
      if (!restarted || state.status !== 'CONNECTED' || !state.client) {
        throw new Error(`WhatsApp instance '${state.name || instanceId}' could not auto-recover (socket=${socketCheck.state}).`);
      }
    }

    return state;
  }

  /**
   * Fetch recent WhatsApp chats & contacts for a connected instance.
   */
  async getChats(instanceId, limit = 5000) {
    const state = await this.getConnectedClientState(instanceId);
    const chatMap = new Map();

    // 1. Fetch active WhatsApp chats
    let rawChats = [];
    try {
      rawChats = await executeWithFrameRetry(
        () => withTimeout(state.client.getChats(), 30000, 'WhatsApp getChats'),
        state.client,
        { maxRetries: 2, initialDelay: 800, logPrefix: `[InstanceService][${instanceId}]` }
      );
    } catch (chatErr) {
      console.warn(`[InstanceService] [${instanceId}] getChats warning:`, chatErr.message);
    }

    for (const c of (Array.isArray(rawChats) ? rawChats : [])) {
      const id = c && c.id && c.id._serialized;
      if (!id || id === 'status@broadcast' || id.endsWith('@newsletter')) continue;
      const isLid = id.endsWith('@lid');
      const lm = c.lastMessage;
      const ts = c.timestamp || (lm && lm.timestamp) || 0;
      chatMap.set(id, {
        id,
        name: c.name || (!isLid && c.id.user) || 'WhatsApp Contact',
        phone: (c.isGroup || isLid) ? null : (c.id.user || null),
        isGroup: Boolean(c.isGroup),
        unreadCount: Number(c.unreadCount || 0),
        timestamp: Number(ts || 0),
        lastMessage: lm
          ? {
              body: (lm.body && /^(\/9j\/|iVBORw|UklGR|R0lGOD)/.test(lm.body))
                ? ((lm._data && lm._data.caption) || '📷 Photo')
                : (lm.type === 'call_log'
                    ? '📞 Call'
                    : ((lm.type === 'vcard' || (lm.body && lm.body.startsWith('BEGIN:VCARD')))
                        ? `👤 Contact${(lm.body && lm.body.match(/^FN:(.+)$/m)) ? `: ${lm.body.match(/^FN:(.+)$/m)[1].trim()}` : ''}`
                        : (lm.body || (lm.hasMedia ? `[${lm.type || 'Media'}]` : '')))),
              fromMe: Boolean(lm.fromMe),
              timestamp: Number(lm.timestamp || 0),
              type: lm.type || 'chat'
            }
          : null
      });
    }

    // 2. Also fetch saved WhatsApp contacts (isMyContact) so saved phone contacts appear
    let rawContacts = [];
    try {
      rawContacts = await executeWithFrameRetry(
        () => withTimeout(state.client.getContacts(), 30000, 'WhatsApp getContacts'),
        state.client,
        { maxRetries: 2, initialDelay: 800, logPrefix: `[InstanceService][${instanceId}]` }
      );
    } catch (contactErr) {
      console.warn(`[InstanceService] [${instanceId}] getContacts warning:`, contactErr.message);
    }

    for (const contact of (Array.isArray(rawContacts) ? rawContacts : [])) {
      const id = contact && contact.id && contact.id._serialized;
      if (!id || id === 'status@broadcast' || id.endsWith('@newsletter') || contact.isMe || contact.isGroup) continue;
      if (!contact.isMyContact) continue;
      const isLid = id.endsWith('@lid');
      // Never trust contact.number for @lid contacts because whatsapp-web.js sets contact.number = id.user (the 15-digit LID)
      const realPhone = !isLid ? (contact.number || contact.id.user || null) : null;
      const displayName = contact.name || contact.pushname || contact.verifiedName || realPhone;
      if (!displayName) continue;

      if (!chatMap.has(id)) {
        chatMap.set(id, {
          id,
          name: displayName,
          phone: realPhone,
          isGroup: false,
          unreadCount: 0,
          timestamp: 0,
          lastMessage: null
        });
      } else {
        const existing = chatMap.get(id);
        if ((!existing.name || existing.name === existing.phone || existing.name === 'WhatsApp Contact') && displayName) {
          existing.name = displayName;
        }
        if (!existing.phone && realPhone) {
          existing.phone = realPhone;
        }
      }
    }

    console.log(`[InstanceService] [${instanceId}] Loaded ${Array.isArray(rawChats) ? rawChats.length : 0} chat(s), ${Array.isArray(rawContacts) ? rawContacts.length : 0} contact(s) -> ${chatMap.size} total.`);

    // 3. Resilient direct Store fallback if WWebJS.getChats failed or returned 0
    if ((!Array.isArray(rawChats) || rawChats.length === 0) && state.client && state.client.pupPage) {
      try {
        const directItems = await executeWithFrameRetry(
          () => withTimeout(
            state.client.pupPage.evaluate(() => {
              const results = [];
              const seen = new Set();
              let collections = null;
              try {
                collections = typeof window.require === 'function' ? window.require('WAWebCollections') : null;
              } catch (_) {}
              const store = window.Store || collections || {};
              const chatCol = (collections && collections.Chat) || store.Chat;
              const contactCol = (collections && collections.Contact) || store.Contact;

              const rawChatModels = (chatCol && typeof chatCol.getModelsArray === 'function')
                ? chatCol.getModelsArray()
                : [];

              for (const ch of rawChatModels) {
                try {
                  const id = ch && ch.id && (ch.id._serialized || (typeof ch.id === 'string' ? ch.id : null));
                  if (!id || id === 'status@broadcast' || id.endsWith('@newsletter') || seen.has(id)) continue;
                  // Skip deleted / hidden chats that WhatsApp Web does not show in the chat list
                  if (ch.shouldAppearInList === false || ch.isHidden === true) continue;

                  const msgs = ch.msgs && typeof ch.msgs.getModelsArray === 'function' ? ch.msgs.getModelsArray() : [];
                  const stubTypes = new Set(['e2e_notification', 'notification_template', 'gp2', 'ciphertext']);
                  const realMsgs = msgs.filter((m) => m && !stubTypes.has(m.type));
                  if (realMsgs.length === 0 && (!ch.t || msgs.length > 0)) continue;

                  seen.add(id);
                  const isGroup = Boolean(ch.isGroup || id.endsWith('@g.us'));
                  const isLid = id.endsWith('@lid');
                  const user = (ch.id && ch.id.user) || id.split('@')[0] || '';
                  const contactObj = ch.contact || null;
                  const realPhone = isGroup ? null : ((contactObj && contactObj.phoneNumber && contactObj.phoneNumber.user) || (!isLid ? user : null));
                  const name =
                    ch.formattedTitle ||
                    ch.name ||
                    (contactObj && (contactObj.name || contactObj.pushname || contactObj.verifiedName)) ||
                    realPhone ||
                    'WhatsApp Contact';

                  let lastMsg = null;
                  try {
                    const last = realMsgs.length ? realMsgs[realMsgs.length - 1] : (ch.lastReceivedKey || null);
                    if (last && !stubTypes.has(last.type) && (last.body !== undefined || last.type)) {
                      const rawLmBody = typeof last.body === 'string' ? last.body : '';
                      const isLmB64 = /^(\/9j\/|iVBORw|UklGR|R0lGOD)/.test(rawLmBody);
                      const vcardFnMatch = rawLmBody.startsWith('BEGIN:VCARD') ? rawLmBody.match(/^FN:(.+)$/m) : null;
                      const lmPreview = isLmB64
                        ? (last.caption || '📷 Photo')
                        : (last.type === 'call_log'
                            ? '📞 Call'
                            : (last.type === 'vcard' || rawLmBody.startsWith('BEGIN:VCARD')
                                ? `👤 Contact${vcardFnMatch ? `: ${vcardFnMatch[1].trim()}` : ''}`
                                : (rawLmBody || (last.type && last.type !== 'chat' ? `[${last.type}]` : ''))));
                      lastMsg = {
                        body: lmPreview,
                        fromMe: Boolean(last.fromMe || (last.id && last.id.fromMe)),
                        timestamp: Number(last.t || last.timestamp || 0),
                        type: last.type || 'chat'
                      };
                    }
                  } catch (_) {}

                  const ts = Number((lastMsg && lastMsg.timestamp) || ch.t || ch.timestamp || 0);
                  results.push({
                    id,
                    name,
                    phone: realPhone,
                    isGroup,
                    unreadCount: Number(ch.unreadCount || 0),
                    timestamp: ts,
                    lastMessage: lastMsg
                  });
                } catch (_) {}
              }

              const rawContactModels = (contactCol && typeof contactCol.getModelsArray === 'function')
                ? contactCol.getModelsArray()
                : [];

              for (const ct of rawContactModels) {
                try {
                  const id = ct && ct.id && (ct.id._serialized || (typeof ct.id === 'string' ? ct.id : null));
                  if (!id || id === 'status@broadcast' || id.endsWith('@newsletter') || id.endsWith('@g.us') || ct.isMe || seen.has(id)) continue;
                  if (!ct.isMyContact) continue;
                  seen.add(id);
                  const isLid = id.endsWith('@lid');
                  const user = (ct.phoneNumber && ct.phoneNumber.user) || (!isLid ? ((ct.id && ct.id.user) || ct.userid || id.split('@')[0]) : null) || null;
                  const name = ct.name || ct.pushname || ct.verifiedName || ct.shortName || user;
                  if (!name) continue;
                  results.push({
                    id,
                    name,
                    phone: user,
                    isGroup: false,
                    unreadCount: 0,
                    timestamp: 0,
                    lastMessage: null
                  });
                } catch (_) {}
              }

              return results;
            }),
            25000,
            'WhatsApp direct Store chats'
          ),
          state.client,
          { maxRetries: 2, initialDelay: 600, logPrefix: `[InstanceService][${instanceId}]` }
        );

        for (const item of (Array.isArray(directItems) ? directItems : [])) {
          if (!item || !item.id) continue;
          if (!chatMap.has(item.id)) {
            chatMap.set(item.id, item);
          } else {
            const existing = chatMap.get(item.id);
            if (item.timestamp > (existing.timestamp || 0)) {
              existing.timestamp = item.timestamp;
            }
            if (item.lastMessage && !existing.lastMessage) {
              existing.lastMessage = item.lastMessage;
            }
            if (item.unreadCount > (existing.unreadCount || 0)) {
              existing.unreadCount = item.unreadCount;
            }
            if ((!existing.name || existing.name === existing.phone || existing.name === 'WhatsApp Contact') && item.name) {
              existing.name = item.name;
            }
            if (!existing.phone && item.phone) {
              existing.phone = item.phone;
            }
          }
        }
        console.log(`[InstanceService] [${instanceId}] Direct Store fallback loaded ${chatMap.size} total chats/contacts.`);
      } catch (fallbackErr) {
        console.warn(`[InstanceService] [${instanceId}] Direct Store fallback warning:`, fallbackErr.message);
      }
    }

    // 4. Resolve real phone numbers for any @lid entries via WAWebApiContact.getPhoneNumber
    const lidIds = Array.from(chatMap.keys()).filter((id) => id.endsWith('@lid'));
    if (lidIds.length > 0 && state.client && state.client.pupPage) {
      try {
        const lidToPhone = await state.client.pupPage.evaluate((ids) => {
          const map = {};
          let widFactory = null;
          let contactApi = null;
          try { widFactory = window.require('WAWebWidFactory'); } catch (_) {}
          try { contactApi = window.require('WAWebApiContact'); } catch (_) {}
          if (!widFactory || !widFactory.createWid || !contactApi || !contactApi.getPhoneNumber) return map;

          for (const lidStr of ids) {
            try {
              const wid = widFactory.createWid(lidStr);
              const pnWid = contactApi.getPhoneNumber(wid);
              const pnUser = pnWid && (pnWid.user || (typeof pnWid._serialized === 'string' ? pnWid._serialized.split('@')[0] : null));
              if (pnUser && /^\d{7,15}$/.test(String(pnUser))) {
                map[lidStr] = String(pnUser);
              }
            } catch (_) {}
          }
          return map;
        }, lidIds);

        for (const [lidId, realPhone] of Object.entries(lidToPhone || {})) {
          const entry = chatMap.get(lidId);
          if (entry && realPhone) {
            entry.phone = realPhone;
          }
        }
      } catch (lidResolveErr) {
        console.warn(`[InstanceService] [${instanceId}] LID phone resolve warning:`, lidResolveErr.message);
      }
    }

    // Deduplicate when both @c.us and @lid exist for the same real phone number
    const deduped = new Map();
    for (const item of chatMap.values()) {
      const key = (!item.isGroup && item.phone) ? `pn:${item.phone}` : `id:${item.id}`;
      if (!deduped.has(key)) {
        deduped.set(key, item);
      } else {
        const prev = deduped.get(key);
        // Prefer the entry with newer timestamp / lastMessage, or @c.us over @lid
        const itemBetter =
          item.timestamp > prev.timestamp ||
          (item.timestamp === prev.timestamp && !item.id.endsWith('@lid') && prev.id.endsWith('@lid'));
        if (itemBetter) {
          if ((!item.name || item.name === item.phone || item.name === 'WhatsApp Contact') && prev.name) {
            item.name = prev.name;
          }
          deduped.set(key, item);
        } else {
          if ((!prev.name || prev.name === prev.phone || prev.name === 'WhatsApp Contact') && item.name) {
            prev.name = item.name;
          }
        }
      }
    }

    const sorted = Array.from(deduped.values()).sort((a, b) => {
      if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });

    return sorted.slice(0, Math.max(1, Math.min(10000, Number(limit) || 5000)));
  }

  /**
   * Fetch message history for a specific WhatsApp chatId.
   */
  async getChatMessages(instanceId, chatId, limit = 1000) {
    if (!chatId || !String(chatId).trim()) {
      throw new Error('Chat ID is required.');
    }
    const cleanChatId = String(chatId).trim();
    const state = await this.getConnectedClientState(instanceId);
    const safeLimit = Math.max(1, Math.min(5000, Number(limit) || 1000));

    let chatMeta = {
      id: cleanChatId,
      name: cleanChatId.split('@')[0] || cleanChatId,
      phone: cleanChatId.endsWith('@c.us') ? cleanChatId.replace(/@c\.us$/, '') : null,
      isGroup: cleanChatId.endsWith('@g.us')
    };
    let formatted = [];

    // 1. Primary: whatsapp-web.js getChatById + fetchMessages
    try {
      const chat = await executeWithFrameRetry(
        () => withTimeout(state.client.getChatById(cleanChatId), 20000, 'WhatsApp getChatById'),
        state.client,
        { maxRetries: 1, initialDelay: 500, logPrefix: `[InstanceService][${instanceId}]` }
      );

      if (chat) {
        chatMeta = {
          id: chat.id ? chat.id._serialized : cleanChatId,
          name: chat.name || (chat.id && chat.id.user) || cleanChatId,
          phone: (chat.isGroup || cleanChatId.endsWith('@lid')) ? null : ((chat.id && chat.id.user) || null),
          isGroup: Boolean(chat.isGroup)
        };

        const messages = await executeWithFrameRetry(
          () => withTimeout(chat.fetchMessages({ limit: safeLimit }), 25000, 'WhatsApp fetchMessages'),
          state.client,
          { maxRetries: 1, initialDelay: 500, logPrefix: `[InstanceService][${instanceId}]` }
        );

        formatted = (Array.isArray(messages) ? messages : []).map((m) => {
          const type = m.type || 'chat';
          const rawBody = typeof m.body === 'string' ? m.body : '';
          const isB64Thumb = /^(\/9j\/|iVBORw|UklGR|R0lGOD)/.test(rawBody);
          let body = isB64Thumb ? '' : rawBody;
          const caption = (m._data && typeof m._data.caption === 'string' ? m._data.caption : '') || '';
          if (!body && caption) body = caption;

          let thumbnail = null;
          if (isB64Thumb) {
            const mime = rawBody.startsWith('iVBORw') ? 'image/png' : (rawBody.startsWith('UklGR') ? 'image/webp' : 'image/jpeg');
            thumbnail = `data:${mime};base64,${rawBody}`;
          }

          if (type === 'call_log') {
            const sub = String((m._data && m._data.subtype) || '').toLowerCase();
            const isVideo = Boolean((m._data && m._data.isVideo) || sub.includes('video'));
            const kind = isVideo ? 'Video call' : 'Voice call';
            const dur = Number((m._data && m._data.duration) || 0);
            if (sub.includes('miss')) body = `Missed ${kind.toLowerCase()}`;
            else if (dur > 0) {
              const mins = Math.floor(dur / 60);
              const secs = dur % 60;
              body = `${m.fromMe ? 'Outgoing' : 'Incoming'} ${kind.toLowerCase()} (${mins > 0 ? `${mins}m ` : ''}${secs}s)`;
            } else {
              body = `${m.fromMe ? 'Outgoing' : 'Incoming'} ${kind.toLowerCase()}`;
            }
          }

          return {
            id: (m.id && (m.id._serialized || m.id.id)) || '',
            body,
            thumbnail,
            filename: (m._data && m._data.filename) || null,
            fromMe: Boolean(m.fromMe),
            timestamp: Number(m.timestamp || 0),
            type,
            hasMedia: Boolean(m.hasMedia),
            ack: typeof m.ack === 'number' ? m.ack : 0,
            author: m.author || null
          };
        });
      }
    } catch (primaryErr) {
      console.warn(`[InstanceService] [${instanceId}] getChatMessages primary warning for ${cleanChatId}:`, primaryErr.message);
    }

    // 2. Resilient direct Store fallback if primary failed or returned 0 messages
    if (formatted.length === 0 && state.client && state.client.pupPage) {
      try {
        const directResult = await executeWithFrameRetry(
          () => withTimeout(
            state.client.pupPage.evaluate(async (targetId, msgLimit) => {
              let collections = null;
              try { collections = typeof window.require === 'function' ? window.require('WAWebCollections') : null; } catch (_) {}
              const store = window.Store || collections || {};
              const chatCol = (collections && collections.Chat) || store.Chat;
              if (!chatCol) return null;

              let chat = typeof chatCol.get === 'function' ? chatCol.get(targetId) : null;
              if (!chat && typeof chatCol.find === 'function') {
                try { chat = await chatCol.find(targetId); } catch (_) {}
              }
              if (!chat) return null;

              let rawMsgs = (chat.msgs && typeof chat.msgs.getModelsArray === 'function')
                ? chat.msgs.getModelsArray()
                : [];

              // Load earlier messages in batches (supports both return-array and mutate-chat.msgs behaviors)
              try {
                const loadApi = typeof window.require === 'function' ? window.require('WAWebChatLoadMessages') : null;
                for (let attempt = 0; attempt < 60 && rawMsgs.length < msgLimit; attempt++) {
                  const prevCount = chat.msgs && typeof chat.msgs.getModelsArray === 'function' ? chat.msgs.getModelsArray().length : 0;
                  let loadedMessages = null;
                  if (loadApi && typeof loadApi.loadEarlierMsgs === 'function') {
                    loadedMessages = await loadApi.loadEarlierMsgs({ chat }).catch(() => null);
                    if ((!Array.isArray(loadedMessages) || loadedMessages.length === 0) && attempt === 0) {
                      loadedMessages = await loadApi.loadEarlierMsgs(chat).catch(() => null);
                    }
                  } else if (typeof chat.loadEarlierMsgs === 'function') {
                    loadedMessages = await chat.loadEarlierMsgs().catch(() => null);
                  }
                  const nextArr = chat.msgs && typeof chat.msgs.getModelsArray === 'function' ? chat.msgs.getModelsArray() : [];
                  if (Array.isArray(loadedMessages) && loadedMessages.length > 0) {
                    rawMsgs = [...loadedMessages, ...rawMsgs];
                  } else if (nextArr.length > prevCount) {
                    rawMsgs = nextArr;
                  } else {
                    break;
                  }
                }
              } catch (_) {}

              // Deduplicate and sort chronologically
              const seenMsgIds = new Set();
              const uniqueMsgs = [];
              for (const m of rawMsgs) {
                if (!m) continue;
                const mid = (m.id && (m.id._serialized || m.id.id)) || null;
                if (mid) {
                  if (seenMsgIds.has(mid)) continue;
                  seenMsgIds.add(mid);
                }
                uniqueMsgs.push(m);
              }
              uniqueMsgs.sort((a, b) => Number(a.t || a.timestamp || 0) - Number(b.t || b.timestamp || 0));

              const out = [];
              const sliceStart = Math.max(0, uniqueMsgs.length - msgLimit);
              for (let i = sliceStart; i < uniqueMsgs.length; i++) {
                const m = uniqueMsgs[i];
                try {
                  if (!m) continue;
                  const type = m.type || 'chat';
                  const hasMedia = Boolean(m.isMedia || m.mediaData || ['image', 'video', 'audio', 'ptt', 'document', 'sticker'].includes(type));
                  const rawBody = typeof m.body === 'string' ? m.body : '';
                  const isB64Thumb = /^(\/9j\/|iVBORw|UklGR|R0lGOD)/.test(rawBody);

                  let body = '';
                  if (rawBody && !isB64Thumb) {
                    body = rawBody;
                  } else if (typeof m.caption === 'string' && m.caption) {
                    body = m.caption;
                  }

                  let thumbnail = null;
                  if (isB64Thumb) {
                    const mime = rawBody.startsWith('iVBORw') ? 'image/png' : (rawBody.startsWith('UklGR') ? 'image/webp' : 'image/jpeg');
                    thumbnail = `data:${mime};base64,${rawBody}`;
                  } else if (m.mediaData && typeof m.mediaData.preview === 'string' && m.mediaData.preview.length > 20) {
                    thumbnail = m.mediaData.preview.startsWith('data:')
                      ? m.mediaData.preview
                      : `data:image/jpeg;base64,${m.mediaData.preview}`;
                  }

                  if (type === 'call_log') {
                    const sub = String(m.subtype || '').toLowerCase();
                    const isVideo = Boolean(m.isVideo || sub.includes('video'));
                    const kind = isVideo ? 'video call' : 'voice call';
                    const fromMe = Boolean(m.fromMe || (m.id && m.id.fromMe));
                    const dur = Number(m.duration || 0);
                    if (sub.includes('miss') || sub.includes('silence')) {
                      body = `Missed ${kind}`;
                    } else if (dur > 0) {
                      const mins = Math.floor(dur / 60);
                      const secs = dur % 60;
                      body = `${fromMe ? 'Outgoing' : 'Incoming'} ${kind} (${mins > 0 ? `${mins}m ` : ''}${secs}s)`;
                    } else {
                      body = `${fromMe ? 'Outgoing' : 'Incoming'} ${kind}`;
                    }
                  } else if (type === 'revoked') {
                    body = 'This message was deleted';
                  }

                  if (!body && !hasMedia && !thumbnail && (type === 'e2e_notification' || type === 'notification_template' || type === 'gp2' || type === 'ciphertext')) {
                    continue;
                  }

                  out.push({
                    id: (m.id && (m.id._serialized || m.id.id)) || `msg_${i}`,
                    body,
                    thumbnail,
                    filename: m.filename || null,
                    fromMe: Boolean(m.fromMe || (m.id && m.id.fromMe)),
                    timestamp: Number(m.t || m.timestamp || 0),
                    type,
                    hasMedia,
                    ack: typeof m.ack === 'number' ? m.ack : 0,
                    author: m.author ? (m.author._serialized || String(m.author)) : null
                  });
                } catch (_) {}
              }

              const contactObj = chat.contact || null;
              return {
                chat: {
                  id: (chat.id && chat.id._serialized) || targetId,
                  name: chat.formattedTitle || chat.name || (contactObj && (contactObj.name || contactObj.pushname)) || targetId.split('@')[0],
                  isGroup: Boolean(chat.isGroup || targetId.endsWith('@g.us'))
                },
                messages: out
              };
            }, cleanChatId, safeLimit),
            safeLimit > 250 ? 90000 : 30000,
            'WhatsApp direct Store messages'
          ),
          state.client,
          { maxRetries: 1, initialDelay: 500, logPrefix: `[InstanceService][${instanceId}]` }
        );

        if (directResult && Array.isArray(directResult.messages)) {
          formatted = directResult.messages;
          if (directResult.chat) {
            chatMeta = { ...chatMeta, ...directResult.chat };
          }
        }
      } catch (fallbackErr) {
        console.warn(`[InstanceService] [${instanceId}] getChatMessages fallback warning:`, fallbackErr.message);
      }
    }

    return {
      chat: chatMeta,
      messages: formatted
    };
  }

  /**
   * Send a text or media message directly to an existing WhatsApp chatId (@c.us, @g.us, @lid).
   */
  async sendChatMessage(instanceId, chatId, message, mediaOptions = null) {
    if (!chatId || !String(chatId).trim()) {
      throw new Error('Chat ID is required.');
    }
    const cleanChatId = String(chatId).trim();
    const hasMedia = !!mediaOptions;
    const msgText = message !== undefined && message !== null ? message.toString().trim() : '';

    if (!msgText && !hasMedia) {
      throw new Error('Message content or attachment is required.');
    }

    // For standard 1:1 @c.us chats, reuse the battle-tested sendMessage pipeline
    if (cleanChatId.endsWith('@c.us')) {
      const phone = cleanChatId.replace(/@c\.us$/, '');
      return this.sendMessage(instanceId, phone, msgText, mediaOptions);
    }

    const state = await this.getConnectedClientState(instanceId);
    let media = null;
    if (hasMedia) {
      media = await buildMessageMedia(mediaOptions);
      if (!media) {
        throw new Error('Could not parse media attachment.');
      }
    }

    const sendOpts = { sendSeen: false };
    let sentMsg;
    if (media) {
      if (msgText) sendOpts.caption = msgText;
      sentMsg = await executeWithFrameRetry(
        () => withTimeout(state.client.sendMessage(cleanChatId, media, sendOpts), 45000, 'WhatsApp sendChatMedia'),
        state.client,
        { maxRetries: 2, initialDelay: 800, logPrefix: `[InstanceService][${instanceId}]` }
      );
    } else {
      sentMsg = await executeWithFrameRetry(
        () => withTimeout(state.client.sendMessage(cleanChatId, msgText, sendOpts), 45000, 'WhatsApp sendChatMessage'),
        state.client,
        { maxRetries: 2, initialDelay: 800, logPrefix: `[InstanceService][${instanceId}]` }
      );
    }

    return {
      messageId: sentMsg && sentMsg.id ? (sentMsg.id._serialized || sentMsg.id.id) : null,
      to: cleanChatId,
      from: state.clientInfo ? state.clientInfo.phone : null,
      timestamp: sentMsg && sentMsg.timestamp ? sentMsg.timestamp : Math.floor(Date.now() / 1000)
    };
  }

  /**
   * Download full media (image/video/document/audio) for a specific message ID.
   */
  async getChatMessageMedia(instanceId, chatId, messageId) {
    if (!chatId || !messageId) {
      throw new Error('Chat ID and Message ID are required.');
    }
    const cacheKey = `${instanceId}:${messageId}`;
    const cachedMedia = this.mediaCache.get(cacheKey);
    if (cachedMedia && !cachedMedia.isThumbnail) {
      return cachedMedia;
    }

    const state = await this.getConnectedClientState(instanceId);

    // Try standard whatsapp-web.js getMessageById first
    try {
      if (typeof state.client.getMessageById === 'function') {
        const msg = await withTimeout(state.client.getMessageById(messageId), 12000, 'WhatsApp getMessageById');
        if (msg && msg.hasMedia) {
          const media = await withTimeout(msg.downloadMedia(), 20000, 'WhatsApp downloadMedia');
          if (media && media.data) {
            const res = {
              mimetype: media.mimetype || 'application/octet-stream',
              data: media.data,
              filename: media.filename || null,
              isThumbnail: false
            };
            if (this.mediaCache.size > 200) this.mediaCache.clear();
            this.mediaCache.set(cacheKey, res);
            return res;
          }
        }
      }
    } catch (_) {}

    // Fallback via Store.Msg / Chat.msgs + WAWebDownloadManager (exact WhatsApp Web download flow)
    if (state.client && state.client.pupPage) {
      const mediaRes = await withTimeout(
        state.client.pupPage.evaluate(async (cId, mId) => {
          let collections = null;
          try { collections = typeof window.require === 'function' ? window.require('WAWebCollections') : null; } catch (_) {}
          const store = window.Store || collections || {};
          const msgCol = (collections && collections.Msg) || store.Msg;
          const chatCol = (collections && collections.Chat) || store.Chat;

          let msg = msgCol && typeof msgCol.get === 'function' ? msgCol.get(mId) : null;
          if (!msg && chatCol && typeof chatCol.get === 'function') {
            const chat = chatCol.get(cId);
            const arr = chat && chat.msgs && typeof chat.msgs.getModelsArray === 'function' ? chat.msgs.getModelsArray() : [];
            msg = arr.find((x) => x && x.id && (x.id._serialized === mId || x.id.id === mId));
          }
          if (!msg && msgCol && typeof msgCol.getMessagesById === 'function') {
            try {
              const found = await msgCol.getMessagesById([mId]);
              msg = found && found.messages && found.messages[0];
            } catch (_) {}
          }
          if (!msg) return null;

          // Helper to race any WhatsApp Web promise so it never hangs the page evaluation
          const raceMs = (promise, ms) => Promise.race([
            promise,
            new Promise((resolve) => setTimeout(() => resolve(null), ms))
          ]);

          const blobToBase64 = (blob) => new Promise((resolve) => {
            try {
              const reader = new FileReader();
              reader.onload = () => {
                const res = String(reader.result || '');
                const idx = res.indexOf(',');
                resolve(idx !== -1 ? res.slice(idx + 1) : res);
              };
              reader.onerror = () => resolve(null);
              reader.readAsDataURL(blob);
            } catch (_) {
              resolve(null);
            }
          });

          // Attempt WhatsApp Web media resolution & decryption (fast 15s cap)
          try {
            // 0. Check if mediaBlob is already resolved in memory
            const existingBlob = msg.mediaData && (msg.mediaData.mediaBlob || (msg.mediaData.filehash && msg.mediaData._blob));
            if (existingBlob instanceof Blob) {
              const b64 = await blobToBase64(existingBlob);
              if (b64 && b64.length > 100) {
                return {
                  mimetype: msg.mimetype || existingBlob.type || 'image/jpeg',
                  data: b64,
                  filename: msg.filename || null,
                  isThumbnail: false
                };
              }
            }

            if (msg.mediaData && msg.mediaData.mediaStage !== 'RESOLVED' && msg.mediaData.mediaStage !== 'REUPLOADING') {
              if (typeof msg.downloadMedia === 'function') {
                await raceMs(msg.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1 }).catch(() => null), 10000);
              }
            }

            const afterBlob = msg.mediaData && msg.mediaData.mediaBlob;
            if (afterBlob instanceof Blob) {
              const b64 = await blobToBase64(afterBlob);
              if (b64 && b64.length > 100) {
                return {
                  mimetype: msg.mimetype || afterBlob.type || 'image/jpeg',
                  data: b64,
                  filename: msg.filename || null,
                  isThumbnail: false
                };
              }
            }

            const directPath = msg.directPath || (msg.mediaObject && msg.mediaObject.directPath);
            const mediaKey = msg.mediaKey || (msg.mediaObject && msg.mediaObject.mediaKey);
            const encFilehash = msg.encFilehash || (msg.mediaObject && msg.mediaObject.encFilehash);
            const filehash = msg.filehash || (msg.mediaObject && msg.mediaObject.filehash);
            const mediaKeyTimestamp = msg.mediaKeyTimestamp || (msg.mediaObject && msg.mediaObject.mediaKeyTimestamp);

            if (directPath && mediaKey) {
              const dlModule = window.require('WAWebDownloadManager');
              if (dlModule && dlModule.downloadManager && typeof dlModule.downloadManager.downloadAndMaybeDecrypt === 'function') {
                const mockQpl = { addAnnotations() { return this; }, addPoint() { return this; } };
                const decrypted = await raceMs(
                  dlModule.downloadManager.downloadAndMaybeDecrypt({
                    directPath,
                    encFilehash,
                    filehash,
                    mediaKey,
                    mediaKeyTimestamp,
                    type: msg.type,
                    signal: new AbortController().signal,
                    downloadQpl: mockQpl
                  }).catch(() => null),
                  15000
                );

                if (decrypted) {
                  let b64 = null;
                  if (window.WWebJS && typeof window.WWebJS.arrayBufferToBase64Async === 'function') {
                    b64 = await window.WWebJS.arrayBufferToBase64Async(decrypted);
                  } else {
                    const bytes = new Uint8Array(decrypted);
                    let binary = '';
                    for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
                    b64 = window.btoa(binary);
                  }

                  if (b64 && b64.length > 100) {
                    return {
                      mimetype: msg.mimetype || 'image/jpeg',
                      data: b64,
                      filename: msg.filename || null,
                      isThumbnail: false
                    };
                  }
                }
              }
            }
          } catch (_) {}

          // Final fallback: return embedded base64 thumbnail if available
          if (typeof msg.body === 'string' && /^(\/9j\/|iVBORw|UklGR|R0lGOD)/.test(msg.body)) {
            const mime = msg.body.startsWith('iVBORw') ? 'image/png' : (msg.body.startsWith('UklGR') ? 'image/webp' : 'image/jpeg');
            return {
              mimetype: mime,
              data: msg.body,
              filename: msg.filename || 'preview.jpg',
              isThumbnail: true
            };
          }
          if (msg.mediaData && typeof msg.mediaData.preview === 'string' && msg.mediaData.preview.length > 20) {
            const cleanPreview = msg.mediaData.preview.replace(/^data:[^;]+;base64,/, '');
            return {
              mimetype: 'image/jpeg',
              data: cleanPreview,
              filename: msg.filename || 'preview.jpg'
            };
          }

          return null;
        }, chatId, messageId),
        30000,
        'WhatsApp Store downloadMedia'
      );

      if (mediaRes && mediaRes.data) {
        const finalMedia = {
          mimetype: mediaRes.mimetype || 'application/octet-stream',
          data: mediaRes.data,
          filename: mediaRes.filename || null,
          isThumbnail: Boolean(mediaRes.isThumbnail)
        };
        if (!finalMedia.isThumbnail) {
          if (this.mediaCache.size > 200) this.mediaCache.clear();
          this.mediaCache.set(cacheKey, finalMedia);
        }
        return finalMedia;
      }
    }

    throw new Error('Media is no longer available on WhatsApp Web.');
  }

  /**
   * Batch fetch WhatsApp profile picture URLs for a list of chatIds.
   */
  async getChatProfilePics(instanceId, chatIds = []) {
    if (!Array.isArray(chatIds) || chatIds.length === 0) return {};
    const state = await this.getConnectedClientState(instanceId);
    const now = Date.now();
    const TTL_MS = 15 * 60 * 1000;
    const result = {};
    const toFetch = [];

    for (const rawId of chatIds.slice(0, 30)) {
      const id = String(rawId || '').trim();
      if (!id) continue;
      const cacheKey = `${instanceId}:${id}`;
      const cached = this.profilePicCache.get(cacheKey);
      if (cached && (now - cached.fetchedAt) < TTL_MS) {
        if (cached.url) result[id] = cached.url;
      } else {
        toFetch.push(id);
      }
    }

    if (toFetch.length > 0 && state.client && state.client.pupPage) {
      try {
        const fetched = await withTimeout(
          state.client.pupPage.evaluate(async (ids) => {
            const out = {};
            let collections = null;
            try { collections = typeof window.require === 'function' ? window.require('WAWebCollections') : null; } catch (_) {}
            const picCol = collections && collections.ProfilePicThumb;
            const chatCol = collections && collections.Chat;
            const contactCol = collections && collections.Contact;
            const widFactory = typeof window.require === 'function' ? (() => { try { return window.require('WAWebWidFactory'); } catch (_) { return null; } })() : null;
            const picBridge = typeof window.require === 'function' ? (() => { try { return window.require('WAWebContactProfilePicThumbBridge'); } catch (_) { return null; } })() : null;

            const fetchOne = async (id) => {
              try {
                let thumb = picCol && typeof picCol.get === 'function' ? picCol.get(id) : null;
                let url = (thumb && (thumb.eurl || thumb.img || thumb.imgFull)) || null;

                const chatObj = chatCol && typeof chatCol.get === 'function' ? chatCol.get(id) : null;
                const contactObj = (chatObj && chatObj.contact) || (contactCol && typeof contactCol.get === 'function' ? contactCol.get(id) : null);
                if (!url && contactObj && contactObj.profilePicThumbObj) {
                  url = contactObj.profilePicThumbObj.eurl || contactObj.profilePicThumbObj.img || contactObj.profilePicThumbObj.imgFull || null;
                }

                if (!url && picBridge && typeof picBridge.requestProfilePicFromServer === 'function') {
                  let target = chatObj || null;
                  if (!target && window.WWebJS && typeof window.WWebJS.getChat === 'function') {
                    target = await window.WWebJS.getChat(id).catch(() => null);
                  }
                  if (!target && widFactory && typeof widFactory.createWid === 'function') {
                    target = widFactory.createWid(id);
                  }
                  if (target) {
                    const res = await Promise.race([
                      picBridge.requestProfilePicFromServer(target).catch(() => null),
                      new Promise((r) => setTimeout(() => r(null), 3500))
                    ]);
                    url = (res && (res.eurl || res.img || res.imgFull)) || null;
                  }
                }
                out[id] = url || null;
              } catch (_) {
                out[id] = null;
              }
            };

            // Run in parallel chunks of 10 so 20-30 DPs finish in ~2-3 seconds
            for (let i = 0; i < ids.length; i += 10) {
              await Promise.all(ids.slice(i, i + 10).map(fetchOne));
            }
            return out;
          }, toFetch),
          20000,
          'WhatsApp profile pics'
        );

        for (const id of toFetch) {
          const url = fetched && fetched[id] ? fetched[id] : null;
          this.profilePicCache.set(`${instanceId}:${id}`, { url, fetchedAt: now });
          if (url) result[id] = url;
        }
      } catch (err) {
        console.warn(`[InstanceService] [${instanceId}] getChatProfilePics warning:`, err.message);
      }
    }

    return result;
  }
}

// Export Singleton Instance
module.exports = new InstanceService();
