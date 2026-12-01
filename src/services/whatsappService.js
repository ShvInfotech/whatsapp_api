require('../../patch-caption');
const path = require('path');
const { Client, LocalAuth } = require('whatsapp-web.js');
const QRCode = require('qrcode');
const config = require('../config');
const { buildMessageMedia } = require('./mediaService');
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

class WhatsAppService {
  constructor() {
    this.client = null;
    this.status = 'INITIALIZING'; // INITIALIZING, QR_READY, AUTHENTICATING, CONNECTED, DISCONNECTED, AUTH_FAILURE
    this.qrCodeRaw = null;
    this.qrCodeDataUrl = null;
    this.clientInfo = null;
    this.lastConnectedAt = null;
    this.lastDisconnectedAt = null;
    this.resetPromise = null;
    this.initializationPromise = null;
    this.lifecycleVersion = 0;
    this.sessionId = config.sessionId;
    this.healthInterval = null;
    this.sessionRestartPromise = null;
  }

  /**
   * Initialize WhatsApp Web Client with LocalAuth session persistence
   */
  initialize() {
    if (this.initializationPromise) {
      return this.initializationPromise;
    }

    const version = this.lifecycleVersion;
    const initialization = this.initializeClient(version);
    this.initializationPromise = initialization;
    initialization.then(
      () => {
        if (this.initializationPromise === initialization) this.initializationPromise = null;
      },
      () => {
        if (this.initializationPromise === initialization) this.initializationPromise = null;
      }
    );
    return initialization;
  }

  async initializeClient(version) {
    console.log('[WhatsAppService] Initializing WhatsApp Client...');
    this.status = 'INITIALIZING';

    const puppeteerOptions = {
      headless: config.headless,
      protocolTimeout: 180000,
      args: [...DEFAULT_PUPPETEER_ARGS]
    };

    if (config.chromePath) {
      console.log(`[WhatsAppService] Using Chrome browser executable at: ${config.chromePath}`);
      puppeteerOptions.executablePath = config.chromePath;
    }

    const client = new Client({
      authTimeoutMs: 120000,
      takeoverOnConflict: true,
      takeoverTimeoutMs: 0,
      authStrategy: new LocalAuth({
        clientId: this.sessionId,
        dataPath: config.authDataPath
      }),
      puppeteer: puppeteerOptions
    });
    this.client = client;

    this.registerEvents(client, version);

    // Clean up stale lockfile or orphaned Chrome on Windows if exists
    try {
      const fs = require('fs');
      const lockfilePath = path.join(config.authDataPath, `session-${this.sessionId}`, 'lockfile');
      if (fs.existsSync(lockfilePath)) {
        try {
          fs.unlinkSync(lockfilePath);
          console.log('[WhatsAppService] Removed stale lockfile before initialization.');
        } catch (lockErr) {
          console.warn('[WhatsAppService] Lockfile is busy, terminating orphaned Chrome...');
          if (process.platform === 'win32') {
            try {
              require('child_process').execSync(
                `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name = 'chrome.exe'\\" | Where-Object { $_.CommandLine -like '*${this.sessionId}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`,
                { stdio: 'ignore', timeout: 5000 }
              );
            } catch (e) {}
            try { fs.unlinkSync(lockfilePath); } catch (e) {}
          }
        }
      }
    } catch (e) {}

    try {
      await client.initialize();
      // A reset may have started while this asynchronous initialization ran.
      // Never let that obsolete client keep the Chrome profile locked.
      if (version !== this.lifecycleVersion || this.client !== client) {
        await client.destroy().catch(() => {});
        return;
      }
      if (client.pupBrowser?.process()) {
        this.browserPid = client.pupBrowser.process().pid;
        console.log(`[WhatsAppService] Puppeteer browser PID: ${this.browserPid}`);
      }
    } catch (err) {
      console.error('[WhatsAppService] Initialization Error:', err);
      if (version === this.lifecycleVersion) {
        this.status = 'DISCONNECTED';
      }
    }
  }

  killProcessTree(pid) {
    if (!pid) return;
    try {
      console.log(`[WhatsAppService] Terminating browser process tree PID ${pid}...`);
      if (process.platform === 'win32') {
        require('child_process').execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore' });
      } else {
        process.kill(pid, 'SIGKILL');
      }
    } catch (e) {}
  }

  /**
   * Bind WhatsApp Client lifecycle events
   */
  registerEvents(client, version) {
    // Fired when a QR code is generated for initial authentication (or after mobile logout)
    client.on('qr', async (qr) => {
      if (version !== this.lifecycleVersion || this.client !== client) return;
      if (this.status === 'CONNECTED' || this.status === 'AUTHENTICATING') {
        console.warn('[WhatsAppService] QR screen appeared while connected -> session was logged out from phone.');
        this.clientInfo = null;
        this.stopHealthWatchdog();
      }
      this.status = 'QR_READY';
      this.qrCodeRaw = qr;
      try {
        this.qrCodeDataUrl = await QRCode.toDataURL(qr, { width: 300, margin: 2 });
        console.log('[WhatsAppService] QR Code generated. Scan it via WhatsApp on your phone.');
        console.log('[WhatsAppService] QR code image available at: http://localhost:' + config.port + '/api/qr');
      } catch (err) {
        console.error('[WhatsAppService] Failed to generate QR Data URL:', err);
      }
    });

    client.on('loading_screen', (percent, message) => {
      if (version !== this.lifecycleVersion || this.client !== client) return;
      this.loadingPercent = percent;
      console.log(`[WhatsAppService] Loading screen: ${percent}% - ${message}`);
    });

    // Fired when session is successfully authenticated
    client.on('authenticated', () => {
      if (version !== this.lifecycleVersion || this.client !== client) return;
      this.status = 'AUTHENTICATING';
      this.qrCodeRaw = null;
      this.qrCodeDataUrl = null;
      console.log('[WhatsAppService] Client authenticated successfully. Loading session...');

      // Actively poll to detect WhatsApp connected state without hanging
      let pollCount = 0;
      const authPollInterval = setInterval(async () => {
        pollCount += 1;
        if (version !== this.lifecycleVersion || this.client !== client || this.status === 'CONNECTED' || pollCount > 40) {
          clearInterval(authPollInterval);
          return;
        }
        const connected = await this.syncConnectionState();
        if (connected) {
          clearInterval(authPollInterval);
        }
      }, 1500);
    });

    // Fired when authentication fails (e.g., invalidated session)
    client.on('auth_failure', (msg) => {
      if (version !== this.lifecycleVersion || this.client !== client) return;
      this.status = 'AUTH_FAILURE';
      this.loadingPercent = 0;
      console.error('[WhatsAppService] Authentication Failure:', msg);
    });

    // Fired when client is connected and fully ready to send/receive messages
    client.on('ready', () => {
      if (version !== this.lifecycleVersion || this.client !== client) return;
      this.status = 'CONNECTED';
      this.loadingPercent = 100;
      this.lastConnectedAt = new Date().toISOString();
      this.clientInfo = {
        pushname: client.info?.pushname || 'Safe Vault User',
        phone: client.info?.wid ? (client.info.wid.user || String(client.info.wid).replace(/\D/g, '')) : 'Unknown',
        platform: client.info?.platform || 'Unknown'
      };
      console.log(`[WhatsAppService] WhatsApp Client is READY! Logged in as: ${this.clientInfo.pushname} (${this.clientInfo.phone})`);
      this.startHealthWatchdog();
      // Pre-warm LID and memoize patches
      this.primeContactLid(client, null).catch(() => {});
    });

    // Monitor WhatsApp Web socket state transitions (TIMEOUT, CONFLICT, OPENING, etc.)
    client.on('change_state', (state) => {
      if (version !== this.lifecycleVersion || this.client !== client) return;
      console.log(`[WhatsAppService] Socket state changed: ${state}`);
      if (state === 'UNPAIRED' || state === 'UNPAIRED_IDLE' || state === 'SMB_TOS_BLOCK') {
        this.status = 'DISCONNECTED';
        this.clientInfo = null;
        this.lastDisconnectedAt = new Date().toISOString();
        this.stopHealthWatchdog();
      } else if ((state === 'TIMEOUT' || state === 'CONFLICT') && this.status === 'CONNECTED') {
        ensureClientSocketReady(client, { logPrefix: '[WhatsAppService]' })
          .then((res) => {
            if (res.loggedOut) {
              this.status = 'DISCONNECTED';
              this.clientInfo = null;
              this.stopHealthWatchdog();
            } else if (!res.ok && res.needsRestart) {
              this.restartClientPreservingSession().catch(() => {});
            }
          })
          .catch(() => {});
      }
    });

    // Fired when client gets disconnected
    client.on('disconnected', (reason) => {
      if (version !== this.lifecycleVersion || this.client !== client) return;
      this.status = 'DISCONNECTED';
      this.lastDisconnectedAt = new Date().toISOString();
      this.clientInfo = null;
      try { client.info = null; } catch (_) {}
      this.loadingPercent = 0;
      this.stopHealthWatchdog();
      console.warn('[WhatsAppService] Client was disconnected. Reason:', reason);
    });
  }

  /**
   * Periodic keep-alive & socket watchdog (every 30s) to detect mobile logout & heal stale sockets
   */
  startHealthWatchdog() {
    this.stopHealthWatchdog();
    this.healthInterval = setInterval(async () => {
      if (this.status !== 'CONNECTED' || !this.client || this.resetPromise || this.sessionRestartPromise) {
        return;
      }
      try {
        // 1. Detect if user manually logged out from their phone (page reverted to QR screen)
        if (await isSessionLoggedOutOnPage(this.client)) {
          console.warn('[WhatsAppService] [Watchdog] Detected manual logout / QR screen on WhatsApp Web. Marking DISCONNECTED.');
          this.status = 'DISCONNECTED';
          this.clientInfo = null;
          this.lastDisconnectedAt = new Date().toISOString();
          this.stopHealthWatchdog();
          return;
        }

        const sockState = await getSocketStateSafe(this.client, 5000);
        if (sockState === 'CONNECTED') {
          // Lightweight presence/eval ping to prevent Chrome/WebSocket idle sleep
          await withTimeout(
            this.client.pupPage.evaluate(() => {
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

        console.warn(`[WhatsAppService] [Watchdog] Session looks stale (Socket.state=${sockState}). Healing...`);
        const res = await ensureClientSocketReady(this.client, { logPrefix: '[WhatsAppService][Watchdog]' });
        if (res.loggedOut) {
          this.status = 'DISCONNECTED';
          this.clientInfo = null;
          this.lastDisconnectedAt = new Date().toISOString();
          this.stopHealthWatchdog();
        } else if (!res.ok && res.needsRestart) {
          await this.restartClientPreservingSession();
        }
      } catch (err) {
        console.warn('[WhatsAppService] [Watchdog] Health check error:', err.message);
      }
    }, 30000);
    if (typeof this.healthInterval.unref === 'function') {
      this.healthInterval.unref();
    }
  }

  stopHealthWatchdog() {
    if (this.healthInterval) {
      clearInterval(this.healthInterval);
      this.healthInterval = null;
    }
  }

  /**
   * Restarts Puppeteer + WhatsApp client using saved LocalAuth session (NO logout, NO QR rescan)
   */
  async restartClientPreservingSession() {
    if (this.sessionRestartPromise) {
      return this.sessionRestartPromise;
    }

    this.sessionRestartPromise = (async () => {
      console.warn('[WhatsAppService] Soft-restarting client while preserving LocalAuth session...');
      this.stopHealthWatchdog();
      this.lifecycleVersion += 1;
      const oldClient = this.client;
      const oldPid = oldClient?.pupBrowser?.process()?.pid || this.browserPid;
      this.client = null;
      this.initializationPromise = null;

      if (oldClient) {
        try {
          await withTimeout(oldClient.destroy(), 6000, 'destroyStaleClient').catch(() => {});
        } catch (_) {}
      }
      if (oldPid) {
        this.killProcessTree(oldPid);
      }

      this.status = 'INITIALIZING';
      this.initialize().catch((err) => {
        console.error('[WhatsAppService] Soft-restart initialize error:', err.message);
      });

      // Wait up to 30s for restored session to become CONNECTED
      for (let i = 0; i < 30; i++) {
        if (this.status === 'CONNECTED') {
          console.log('[WhatsAppService] Soft-restart succeeded! Session is CONNECTED again.');
          return true;
        }
        if (this.status === 'QR_READY' || this.status === 'AUTH_FAILURE') {
          return false;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      return this.status === 'CONNECTED';
    })().finally(() => {
      this.sessionRestartPromise = null;
    });

    return this.sessionRestartPromise;
  }

  /**
   * Actively check and sync connected state from client socket/page
   */
  async syncConnectionState() {
    if (!this.client) return false;
    if (this.status === 'CONNECTED' && this.clientInfo?.phone && this.clientInfo.phone !== 'Unknown') {
      return true;
    }

    try {
      if (await isSessionLoggedOutOnPage(this.client)) {
        if (this.status !== 'QR_READY') {
          this.status = 'DISCONNECTED';
          this.clientInfo = null;
          try { this.client.info = null; } catch (_) {}
          this.stopHealthWatchdog();
        }
        return false;
      }

      const socketState = await getSocketStateSafe(this.client, 4000);
      if (socketState === 'UNPAIRED' || socketState === 'UNPAIRED_IDLE' || socketState === 'SMB_TOS_BLOCK') {
        this.status = 'DISCONNECTED';
        this.clientInfo = null;
        try { this.client.info = null; } catch (_) {}
        this.stopHealthWatchdog();
        return false;
      }
      if (socketState !== 'CONNECTED') {
        return false;
      }

      let info = this.client.info;
      let phone = info?.wid ? (info.wid.user || String(info.wid).replace(/\D/g, '')) : null;
      let pushname = info?.pushname || null;
      let platform = info?.platform || 'WhatsApp Web';

      if ((!phone || phone === 'Unknown') && this.client.pupPage) {
        try {
          const evalData = await this.client.pupPage.evaluate(() => {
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

      this.status = 'CONNECTED';
      this.qrCodeRaw = null;
      this.qrCodeDataUrl = null;
      this.lastConnectedAt = this.lastConnectedAt || new Date().toISOString();
      this.clientInfo = {
        pushname: pushname || this.clientInfo?.pushname || 'Safe Vault User',
        phone: phone || this.clientInfo?.phone || 'Connected',
        platform: platform
      };
      console.log(`[WhatsAppService] Proactively detected connected state! Logged in as: ${this.clientInfo.pushname} (${this.clientInfo.phone})`);
      return true;
    } catch (err) {
      console.warn('[WhatsAppService] syncConnectionState warning:', err.message);
    }
    return false;
  }

  /**
   * Returns current status information
   */
  getStatus() {
    return {
      status: this.status,
      isConnected: this.status === 'CONNECTED',
      qrReady: this.status === 'QR_READY',
      qrDataUrl: this.qrCodeDataUrl,
      clientInfo: this.clientInfo,
      lastConnectedAt: this.lastConnectedAt,
      lastDisconnectedAt: this.lastDisconnectedAt,
      instanceId: this.sessionId || config.sessionId || 'safevault-session',
      accessToken: config.apiKey || 'safevault_default_token',
      loadingPercent: this.loadingPercent || 0
    };
  }

  /**
   * Returns current QR code (raw and base64 Data URL)
   */
  getQrCode() {
    return {
      status: this.status,
      isConnected: this.status === 'CONNECTED',
      qrReady: this.status === 'QR_READY',
      qrRaw: this.qrCodeRaw,
      qrDataUrl: this.qrCodeDataUrl,
      clientInfo: this.clientInfo,
      loadingPercent: this.loadingPercent || 0
    };
  }

  /**
   * Formats raw phone number to WhatsApp standard JID (e.g., 919876543210@c.us)
   * Handles country code cleanups, spaces, dashes, plus signs
   */
  formatPhoneNumber(phone) {
    if (!phone) {
      throw new Error('Phone number is required');
    }

    // Convert to string and remove all non-digit characters
    let cleaned = phone.toString().replace(/\D/g, '');

    // Remove leading zeros if present
    if (cleaned.startsWith('00')) {
      cleaned = cleaned.substring(2);
    } else if (cleaned.startsWith('0')) {
      cleaned = cleaned.substring(1);
    }
    // Auto-prefix India country code if 10 digits
    if (cleaned.length === 10) {
      cleaned = `91${cleaned}`;
    }

    // Must be at least 10 digits to be a valid phone number with country code
    if (cleaned.length < 10 || cleaned.length > 15) {
      throw new Error(`Invalid phone number format: "${phone}". Must include country code without symbols (e.g. 919876543210).`);
    }

    const jid = `${cleaned}@c.us`;
    return { cleaned, jid };
  }

  /**
   * Sends a single WhatsApp message
   */
  /**
   * Prime WhatsApp Web's internal contact store and LID cache
   * to prevent "No LID for user" exceptions on newer WhatsApp Web bundles.
   */
  async primeContactLid(client, targetJid) {
    if (!client || !client.pupPage) return null;

    if (!client.pupPage.__patchConsoleAttached) {
      client.pupPage.__patchConsoleAttached = true;
      client.pupPage.on('console', msg => {
        const txt = msg.text();
        if (txt.includes('[PATCH')) {
          console.log(txt);
        }
      });
    }

    try {
      return await client.pupPage.evaluate(async (chatId) => {
        // 1. Safe patch for LID migration gating to prevent unhandled throws
        try {
          if (window.WWebJS && typeof window.WWebJS.injectToFunction === 'function') {
            window.WWebJS.injectToFunction(
              { module: 'WAWebLid1X1MigrationGating', function: 'Lid1X1MigrationUtils.isLidMigrated' },
              (module, func, ...args) => {
                try {
                  return func.apply(module, args);
                } catch (_) {
                  return false;
                }
              }
            );
          }
        } catch (_) {}

        // 2. Apply caption and memoize patches FIRST (before LID resolution which may return early)
        try {
          if (window.WWebJS) {
            // Intercept sendMessage to safely hold the pending caption
            if (typeof window.WWebJS.sendMessage === 'function' && !window.WWebJS.__sendMsgPatched) {
              window.WWebJS.__sendMsgPatched = true;
              const origSendMessage = window.WWebJS.sendMessage;
              window.WWebJS.sendMessage = async function(chat, content, options = {}) {
                if (options && options.caption) {
                  window.WWebJS.__pendingCaption = String(options.caption).trim();
                } else {
                  window.WWebJS.__pendingCaption = null;
                }
                return origSendMessage.apply(this, arguments);
              };
            }

            // Patch processMediaData so __x_id and undefined id never leak into outgoing message
            if (typeof window.WWebJS.processMediaData === 'function' && !window.WWebJS.__mediaProcessPatched) {
              window.WWebJS.__mediaProcessPatched = true;
              const origProcessMedia = window.WWebJS.processMediaData;
              window.WWebJS.processMediaData = async function(...args) {
                const res = await origProcessMedia.apply(this, args);
                if (res) {
                  try {
                    delete res.__x_id;
                    delete res.id;
                    if (window.WWebJS && window.WWebJS.__pendingCaption) {
                      res.caption = window.WWebJS.__pendingCaption;
                      if (typeof res.set === 'function') {
                        res.set('caption', window.WWebJS.__pendingCaption);
                      }
                    }
                    if (typeof res.toJSON === 'function') {
                      const origToJSON = res.toJSON.bind(res);
                      res.toJSON = function() {
                        const json = origToJSON();
                        if (json) {
                          delete json.__x_id;
                          delete json.id;
                          if (window.WWebJS && window.WWebJS.__pendingCaption) {
                            json.caption = window.WWebJS.__pendingCaption;
                          } else if (json.caption === undefined || json.caption === null) {
                            delete json.caption;
                          }
                        }
                        return json;
                      };
                    }
                  } catch (_) {}
                }
                return res;
              };
            }

            // Patch WAWebSendMsgChatAction.addAndSendMsgToChat
            const sendMsgModule = window.require ? window.require('WAWebSendMsgChatAction') : null;
            if (sendMsgModule && typeof sendMsgModule.addAndSendMsgToChat === 'function' && !sendMsgModule.__chatActionPatched) {
              sendMsgModule.__chatActionPatched = true;
              const origAddAndSend = sendMsgModule.addAndSendMsgToChat;
              sendMsgModule.addAndSendMsgToChat = function(chat, message) {
                let pendingCap = (window.WWebJS && window.WWebJS.__pendingCaption) || (message ? message.caption : undefined);
                if (pendingCap && typeof pendingCap === 'string' && !pendingCap.startsWith('data:')) {
                  pendingCap = pendingCap.trim();
                } else {
                  pendingCap = null;
                }

                if (message) {
                  try {
                    delete message.__x_id;
                    if (pendingCap) {
                      message.caption = pendingCap;
                      message.isCaptionByUser = true;
                      if (!message.mediaData) {
                        message.mediaData = {};
                      }
                      message.mediaData.caption = pendingCap;
                      if (typeof message.mediaData.set === 'function') {
                        message.mediaData.set('caption', pendingCap);
                      }
                      if (message.id) {
                        if (!window.WWebJS.__captionByMsgKey) window.WWebJS.__captionByMsgKey = new Map();
                        if (message.id._serialized) window.WWebJS.__captionByMsgKey.set(message.id._serialized, pendingCap);
                        if (message.id.id) window.WWebJS.__captionByMsgKey.set(message.id.id, pendingCap);
                      }
                      window.WWebJS.__lastCaption = pendingCap;
                      window.WWebJS.__lastCaptionTime = Date.now();
                    } else if (message.caption && typeof message.caption === 'string' && message.caption.startsWith('data:')) {
                      message.caption = '';
                    }
                  } catch (_) {}
                }

                const result = origAddAndSend.apply(this, arguments);

                // Ensure newly instantiated MsgModel also preserves caption in attributes and mediaData
                if (result && Array.isArray(result) && result[0] && typeof result[0].then === 'function' && pendingCap) {
                  result[0].then((msgModel) => {
                    if (msgModel) {
                      try {
                        msgModel.caption = pendingCap;
                        msgModel.isCaptionByUser = true;
                        if (typeof msgModel.set === 'function') {
                          msgModel.set('caption', pendingCap);
                          msgModel.set('isCaptionByUser', true);
                        }
                        if (msgModel.attributes) {
                          msgModel.attributes.caption = pendingCap;
                          msgModel.attributes.isCaptionByUser = true;
                        }
                        if (msgModel.mediaData) {
                          msgModel.mediaData.caption = pendingCap;
                          if (typeof msgModel.mediaData.set === 'function') {
                            msgModel.mediaData.set('caption', pendingCap);
                          }
                        }
                      } catch (_) {}
                    }
                  }).catch(() => {});
                }
                return result;
              };
            }

            // Hook WAWebE2EProtoGenerator so outgoing WebSocket Protobuf ALWAYS contains caption
            const protoGenModule = window.require ? window.require('WAWebE2EProtoGenerator') : null;
            if (protoGenModule && !protoGenModule.__captionHookInstalled) {
              protoGenModule.__captionHookInstalled = true;
              for (const k of ['createMsgProtobuf', 'getProtobufMessage']) {
                if (typeof protoGenModule[k] === 'function') {
                  const origGenFn = protoGenModule[k];
                  protoGenModule[k] = function(...genArgs) {
                    const protoResult = origGenFn.apply(this, genArgs);
                    try {
                      const targetMsg = protoResult && (protoResult.imageMessage || protoResult.videoMessage || protoResult.documentMessage);
                      if (targetMsg && !targetMsg.caption) {
                        const a0 = genArgs[0];
                        const mKey = (a0 && a0.id && (a0.id._serialized || a0.id.id || a0.id)) || (a0 && a0.__x_id && (a0.__x_id._serialized || a0.__x_id.id)) || null;
                        let resolved = null;
                        if (window.WWebJS && window.WWebJS.__captionByMsgKey && mKey) {
                          resolved = window.WWebJS.__captionByMsgKey.get(mKey) || window.WWebJS.__captionByMsgKey.get(String(mKey));
                        }
                        if (!resolved && a0) {
                          resolved = (typeof a0.caption === 'string' && !a0.caption.startsWith('data:') && a0.caption.trim()) ||
                                     (a0.attributes && typeof a0.attributes.caption === 'string' && a0.attributes.caption.trim()) ||
                                     (a0.mediaData && typeof a0.mediaData.caption === 'string' && a0.mediaData.caption.trim()) ||
                                     null;
                        }
                        if (!resolved && genArgs[1] && typeof genArgs[1].caption === 'string' && genArgs[1].caption.trim()) {
                          resolved = genArgs[1].caption.trim();
                        }
                        if (!resolved && window.WWebJS && window.WWebJS.__lastCaption && (Date.now() - (window.WWebJS.__lastCaptionTime || 0) < 120000)) {
                          resolved = window.WWebJS.__lastCaption;
                        }
                        if (resolved) {
                          targetMsg.caption = resolved;
                        }
                      }
                    } catch (_) {}
                    return protoResult;
                  };
                }
              }
            }
          }
        } catch (_) {}

        // 3. Resolve & cache LID in WhatsApp Web contact store
        try {
          if (window.WWebJS && typeof window.WWebJS.enforceLidAndPnRetrieval === 'function') {
            const res = await window.WWebJS.enforceLidAndPnRetrieval(chatId);
            return {
              lid: res?.lid?._serialized || null,
              pn: res?.phone?._serialized || null
            };
          }

          const widFactory = window.require ? window.require('WAWebWidFactory') : null;
          const contactApi = window.require ? window.require('WAWebApiContact') : null;
          const queryJob = window.require ? window.require('WAWebQueryExistsJob') : null;

          if (widFactory && widFactory.createWid) {
            const wid = widFactory.createWid(chatId);
            const isLid = wid.server === 'lid';
            let lid = isLid ? wid : (contactApi?.getCurrentLid ? contactApi.getCurrentLid(wid) : null);
            let phone = isLid ? (contactApi?.getPhoneNumber ? contactApi.getPhoneNumber(wid) : null) : wid;

            if (!isLid && !lid && queryJob?.queryWidExists) {
              const queryRes = await queryJob.queryWidExists(wid);
              if (queryRes?.wid && contactApi?.getCurrentLid) {
                lid = contactApi.getCurrentLid(wid);
              }
            }

            return {
              lid: lid?._serialized || (typeof lid === 'string' ? lid : null),
              pn: phone?._serialized || (typeof phone === 'string' ? phone : null)
            };
          }
        } catch (_) {}

        return null;
      }, targetJid);
    } catch (err) {
      return null;
    }
  }

  async sendMessage(phoneNumber, message, mediaOptions = null) {
    if (this.sessionRestartPromise) {
      await this.sessionRestartPromise.catch(() => {});
    }

    if (this.status !== 'CONNECTED' || !this.client) {
      throw new Error(`WhatsApp client is not ready. Current status: ${this.status}. Please scan QR code first.`);
    }

    // Verify socket is genuinely CONNECTED (not stuck in TIMEOUT/OPENING/CONFLICT) & soft-recover if stale
    const socketCheck = await ensureClientSocketReady(this.client, { logPrefix: '[WhatsAppService]' });
    if (socketCheck.loggedOut) {
      this.status = 'DISCONNECTED';
      this.stopHealthWatchdog();
      throw new Error('WhatsApp session was logged out from your phone. Please scan QR code again.');
    }
    if (!socketCheck.ok && socketCheck.needsRestart) {
      const restarted = await this.restartClientPreservingSession();
      if (!restarted || this.status !== 'CONNECTED' || !this.client) {
        throw new Error(`WhatsApp session could not auto-recover (socket=${socketCheck.state}). Please check connection or re-scan QR.`);
      }
    }

    const hasMedia = !!mediaOptions;
    const msgText = (typeof message === 'string') ? message.trim() : (message !== undefined && message !== null ? message.toString().trim() : '');

    if (!msgText && !hasMedia) {
      throw new Error('Message text or image attachment cannot be empty');
    }

    const { cleaned, jid } = this.formatPhoneNumber(phoneNumber);

    // Get the registered WhatsApp ID for the number with detached frame retry
    let targetJid = jid;
    try {
      const numberDetails = await executeWithFrameRetry(
        () => this.client.getNumberId(cleaned),
        this.client,
        { maxRetries: 3, initialDelay: 800, logPrefix: '[WhatsAppService]' }
      );
      if (numberDetails && numberDetails._serialized) {
        targetJid = numberDetails._serialized;
      } else {
        const isRegistered = await executeWithFrameRetry(
          () => this.client.isRegisteredUser(jid),
          this.client,
          { maxRetries: 2, initialDelay: 800, logPrefix: '[WhatsAppService]' }
        );
        if (!isRegistered) {
          throw new Error(`Phone number ${cleaned} is not registered on WhatsApp.`);
        }
      }
    } catch (checkErr) {
      if (checkErr.message.includes('not registered')) {
        throw checkErr;
      }
      console.warn('[WhatsAppService] getNumberId fallback to jid:', checkErr.message);
    }

    // Prime LID cache to prevent WhatsApp Web "No LID for user" errors
    let lidInfo = null;
    try {
      lidInfo = await this.primeContactLid(this.client, targetJid);
    } catch (lidErr) {
      console.warn('[WhatsAppService] LID priming warning:', lidErr.message);
    }

    const captionText = msgText || (mediaOptions && mediaOptions.caption ? mediaOptions.caption.toString().trim() : '');

    console.log(`[WhatsAppService] Send request -> recipient: ${cleaned}, message length: ${msgText.length}, hasImage: ${hasMedia}, caption length: ${captionText.length}`);

    let media = null;
    if (hasMedia) {
      media = await buildMessageMedia(mediaOptions);
      if (!media) throw new Error('Could not parse image attachment.');

      // Convert WebP to JPEG so WhatsApp Web sends it as a standard photo with caption (not a sticker without caption)
      if (media.mimetype && media.mimetype.includes('webp') && this.client && this.client.pupPage) {
        try {
          const convertedJpeg = await executeWithFrameRetry(
            () => this.client.pupPage.evaluate(async (base64Webp) => {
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
            this.client,
            { maxRetries: 2, initialDelay: 500, logPrefix: '[WhatsAppService]' }
          );

          if (convertedJpeg && convertedJpeg.startsWith('data:image/jpeg;base64,')) {
            media.data = convertedJpeg.replace(/^data:image\/jpeg;base64,/, '');
            media.mimetype = 'image/jpeg';
            media.filename = (media.filename || 'attachment').replace(/\.webp$/i, '') + '.jpg';
            console.log(`[WhatsAppService] Converted WebP attachment to JPEG (${media.filename}) so caption is sent.`);
          }
        } catch (convErr) {
          console.warn('[WhatsAppService] WebP to JPEG conversion warning:', convErr.message);
        }
      }
    }

    // Helper to send content with LID & standard jid recovery and detached frame / stale socket resilience
    const sendToTarget = async (content, options = null) => {
      const sendOpts = { ...(options || {}), sendSeen: false };
      const doSend = (to) => withTimeout(
        this.client.sendMessage(to, content, sendOpts),
        45000,
        'WhatsApp sendMessage'
      );

      try {
        return await executeWithFrameRetry(
          () => doSend(targetJid),
          this.client,
          { maxRetries: 3, initialDelay: 1000, logPrefix: '[WhatsAppService]' }
        );
      } catch (sendErr) {
        console.warn(`[WhatsAppService] Send to ${targetJid} failed (${sendErr.message}). Attempting recovery...`);

        // If transient socket/timeout/page error occurred, heal socket (or soft-restart session) and retry once
        if (isTransientSendError(sendErr)) {
          try {
            const rec = await ensureClientSocketReady(this.client, { logPrefix: '[WhatsAppService][SendRecovery]' });
            let canRetry = rec.ok;
            if (!rec.ok && rec.needsRestart) {
              canRetry = await this.restartClientPreservingSession();
            }
            if (canRetry && this.client) {
              return await doSend(targetJid);
            }
          } catch (recoveryErr) {
            console.warn('[WhatsAppService] Socket/session recovery retry failed:', recoveryErr.message);
          }
        }

        // If "No LID for user" occurs, attempt to force contact & chat store sync
        if (sendErr.message && sendErr.message.includes('No LID for user') && this.client && this.client.pupPage) {
          try {
            console.log(`[WhatsAppService] Syncing contact & chat store to resolve LID for ${targetJid}...`);
            await this.client.pupPage.evaluate(async (jid) => {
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
              this.client,
              { maxRetries: 2, initialDelay: 1000, logPrefix: '[WhatsAppService]' }
            );
          } catch (syncRetryErr) {
            console.warn('[WhatsAppService] Post-sync retry failed:', syncRetryErr.message);
          }
        }

        // 1. Try sending directly to LID if available and different from targetJid
        if (lidInfo && lidInfo.lid && lidInfo.lid !== targetJid) {
          try {
            console.log(`[WhatsAppService] Retrying send directly to LID: ${lidInfo.lid}`);
            return await executeWithFrameRetry(
              () => doSend(lidInfo.lid),
              this.client,
              { maxRetries: 2, initialDelay: 1000, logPrefix: '[WhatsAppService]' }
            );
          } catch (lidRetryErr) {
            console.warn('[WhatsAppService] Direct LID send failed:', lidRetryErr.message);
          }
        }

        // 2. Try sending to raw jid
        if (targetJid !== jid) {
          try {
            console.log(`[WhatsAppService] Retrying send to standard jid: ${jid}`);
            return await executeWithFrameRetry(
              () => doSend(jid),
              this.client,
              { maxRetries: 2, initialDelay: 1000, logPrefix: '[WhatsAppService]' }
            );
          } catch (jidRetryErr) {
            console.warn('[WhatsAppService] Standard jid send failed:', jidRetryErr.message);
          }
        }

        if (sendErr.message && sendErr.message.includes('No LID for user')) {
          throw new Error(`Recipient (+${cleaned}) is not registered on WhatsApp or does not have an active account.`);
        }

        throw sendErr;
      }
    };

    // Send Message:
    // 1. Image + Text (<= 1024 chars): client.sendMessage(targetJid, media, { caption: message })
    // 2. Image + Text (> 1024 chars): fallback: send image first, 2s delay, then send text separately
    // 3. Only Image: client.sendMessage(targetJid, media)
    // 4. Only Text: client.sendMessage(targetJid, msgText)
    let response = null;
    if (hasMedia) {
      if (captionText) {
        if (captionText.length <= 1024) {
          console.log(`[WhatsAppService] Sending combined photo + caption (${captionText.length} chars) to ${targetJid}`);
          response = await sendToTarget(media, { caption: captionText });
        } else {
          console.log(`[WhatsAppService] Caption exceeds 1024 chars (${captionText.length} chars). Fallback: sending image first, then text after 2s delay.`);
          response = await sendToTarget(media);
          await new Promise((r) => setTimeout(r, 2000));
          const textResponse = await sendToTarget(captionText);
          if (textResponse) response = textResponse;
        }
      } else {
        console.log(`[WhatsAppService] Sending photo only to ${targetJid}`);
        response = await sendToTarget(media);
      }
    } else {
      console.log(`[WhatsAppService] Sending text message only (${msgText.length} chars) to ${targetJid}`);
      response = await sendToTarget(msgText);
    }

    console.log('[WhatsAppService] Send response received:', response ? 'Success' : 'Empty');

    return {
      success: true,
      messageId: response?.id?._serialized || response?.id || 'sent',
      recipient: cleaned,
      timestamp: response?.timestamp || Math.floor(Date.now() / 1000)
    };
  }

  /**
   * Sends bulk messages with anti-ban rate limiting and jitter delay
   * @param {Array<string|object>} recipients Array of phone numbers or objects [{ phoneNumber, message, media }]
   * @param {string} defaultMessage Fallback message if recipient object doesn't provide one
   * @param {object} options Options including minDelayMs, maxDelayMs, media, mediaUrl
   */
  async sendBulk(recipients, defaultMessage = '', options = {}) {
    if (this.status !== 'CONNECTED' || !this.client) {
      throw new Error(`WhatsApp client is not ready. Current status: ${this.status}. Please scan QR code first.`);
    }

    if (!Array.isArray(recipients) || recipients.length === 0) {
      throw new Error('Recipients must be a non-empty array of phone numbers or recipient objects');
    }

    const minDelay = options.minDelayMs || config.rateLimitMinDelayMs;
    const maxDelay = options.maxDelayMs || config.rateLimitMaxDelayMs;
    const globalMedia = options.media || options.mediaUrl || null;

    console.log(`[WhatsAppService] Starting bulk send to ${recipients.length} recipients with anti-ban delay (${minDelay}-${maxDelay}ms)...`);

    const results = [];
    let successCount = 0;
    let failureCount = 0;

    for (let i = 0; i < recipients.length; i++) {
      const item = recipients[i];
      const phoneNumber = typeof item === 'object' ? item.phoneNumber : item;
      const messageText = (typeof item === 'object' && item.message !== undefined) ? item.message : defaultMessage;
      const mediaOptions = (typeof item === 'object' && (item.media || item.mediaUrl)) ? (item.media || item.mediaUrl) : globalMedia;

      try {
        const sendResult = await this.sendMessage(phoneNumber, messageText, mediaOptions);
        results.push({
          phoneNumber,
          status: 'sent',
          messageId: sendResult.messageId,
          timestamp: sendResult.timestamp
        });
        successCount++;
        console.log(`[WhatsAppService] [${i + 1}/${recipients.length}] Sent to ${phoneNumber}`);
      } catch (err) {
        results.push({
          phoneNumber,
          status: 'failed',
          error: err.message
        });
        failureCount++;
        console.warn(`[WhatsAppService] [${i + 1}/${recipients.length}] Failed for ${phoneNumber}: ${err.message}`);
      }

      // If not the last message, apply randomized jitter delay for anti-ban safety
      if (i < recipients.length - 1) {
        const jitterDelay = Math.floor(Math.random() * (maxDelay - minDelay + 1)) + minDelay;
        console.log(`[WhatsAppService] Waiting ${jitterDelay}ms before next message (anti-ban protection)...`);
        await new Promise((resolve) => setTimeout(resolve, jitterDelay));
      }
    }

    return {
      total: recipients.length,
      successful: successCount,
      failed: failureCount,
      results
    };
  }

  /**
   * Explicitly log out from the session and clean up
   */
  async logout() {
    if (this.client) {
      console.log('[WhatsAppService] Logging out from WhatsApp...');
      try {
        await this.client.logout();
        this.status = 'DISCONNECTED';
        this.clientInfo = null;
        this.qrCodeRaw = null;
        this.qrCodeDataUrl = null;
        return { success: true, message: 'Logged out successfully' };
      } catch (err) {
        console.error('[WhatsAppService] Logout Error:', err);
        throw err;
      }
    }
    return { success: true, message: 'No active client to log out' };
  }

  /**
   * Reset session: Cleans local auth cache and re-generates fresh QR code
   */
  async resetSession() {
    // A second reset while Chrome is still closing leaves the profile locked on
    // Windows. Share the in-progress reset instead of running two cleanups.
    if (this.resetPromise) {
      return this.resetPromise;
    }

    this.resetPromise = this.performResetSession().finally(() => {
      this.resetPromise = null;
    });

    return this.resetPromise;
  }

  async performResetSession() {
    console.log('[WhatsAppService] Resetting session and clearing auth folder...');
    // Invalidate any in-flight initialize() before it can open the old profile.
    this.lifecycleVersion += 1;
    const oldInitialization = this.initializationPromise;
    this.status = 'INITIALIZING';
    this.qrCodeRaw = null;
    this.qrCodeDataUrl = null;
    this.clientInfo = null;

    if (this.client) {
      const pid = this.client?.pupBrowser?.process()?.pid || this.browserPid;
      try {
        // Tell WhatsApp to invalidate the linked-device session before removing
        // its local profile. `destroy()` alone only closes Chrome.
        if (this.status === 'CONNECTED') {
          console.log('[WhatsAppService] Logging out linked WhatsApp device...');
          await Promise.race([
            this.client.logout(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('WhatsApp logout timed out')), 10000))
          ]);
        }
      } catch (e) {
        // Profile removal/new profile fallback below still guarantees a fresh QR.
        console.warn('[WhatsAppService] WhatsApp logout warning:', e.message);
      }

      try {
        console.log('[WhatsAppService] Destroying client browser...');
        await Promise.race([
          this.client.destroy(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Browser close timed out')), 10000))
        ]);
      } catch (e) {
        console.warn('[WhatsAppService] Destroy warning:', e.message);
      }

      if (pid) {
        try {
          console.log(`[WhatsAppService] Ensuring browser process PID ${pid} is closed...`);
          if (process.platform === 'win32') {
            require('child_process').execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore' });
          } else {
            process.kill(pid, 'SIGKILL');
          }
        } catch (e) {}
      }

      this.client = null;
      this.browserPid = null;
    }

    // Give an obsolete initialize() a chance to finish its own cleanup. If it
    // does not, detach it; its lifecycle version prevents it affecting the new client.
    if (oldInitialization) {
      await Promise.race([
        oldInitialization.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 10000))
      ]);
      if (this.initializationPromise === oldInitialization) {
        this.initializationPromise = null;
      }
    }

    // Windows releases Chrome profile handles shortly after taskkill completes.
    await new Promise((resolve) => setTimeout(resolve, 2000));

    const fs = require('fs');
    // LocalAuth stores this client's Chrome profile in its own session folder.
    // Removing the parent `.wwebjs_auth` directory can stall on Windows while
    // the directory handle itself is being released; removing this profile is
    // both sufficient for logout and avoids that parent-directory lock.
    const sessionAuthPath = path.join(config.authDataPath, `session-${this.sessionId}`);
    if (fs.existsSync(sessionAuthPath)) {
      let lastError;
      for (let attempt = 1; attempt <= 8; attempt++) {
        try {
          fs.rmSync(sessionAuthPath, {
            recursive: true,
            force: true,
            maxRetries: 2,
            retryDelay: 500
          });
          console.log('[WhatsAppService] Cleared WhatsApp session profile:', sessionAuthPath);
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
          console.warn(`[WhatsAppService] Waiting for Chrome profile lock to release (${attempt}/8):`, err.message);
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }

      if (lastError) {
        // Windows can retain a Chrome profile handle after its browser process
        // has exited. A distinct LocalAuth client id creates a clean profile,
        // so pairing can continue immediately instead of leaving the UI stuck.
        const lockedSessionId = this.sessionId;
        this.sessionId = `${config.sessionId}-reset-${Date.now()}`;
        console.warn(`[WhatsAppService] Old profile ${lockedSessionId} is locked (${lastError.code || lastError.message}). Starting a fresh profile: ${this.sessionId}`);
      }
    }

    // Start a fresh client only after the old profile was actually removed.
    this.initialize().catch((initErr) => {
      console.error('[WhatsAppService] Re-initialization error after reset:', initErr);
    });

    return { success: true, message: 'Session reset. Generating fresh QR code...' };
  }

  /**
   * Graceful shutdown of WhatsApp client and Puppeteer browser
   */
  async destroy() {
    this.stopHealthWatchdog();
    if (this.client) {
      console.log('[WhatsAppService] Destroying client and closing Puppeteer browser...');
      try {
        await this.client.destroy();
        this.status = 'DISCONNECTED';
        console.log('[WhatsAppService] WhatsApp client destroyed cleanly.');
      } catch (err) {
        console.error('[WhatsAppService] Error destroying client:', err);
      }
    }
  }
}

// Export singleton instance
const whatsappService = new WhatsAppService();
module.exports = whatsappService;
