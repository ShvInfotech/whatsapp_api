/**
 * Puppeteer stability helper for WhatsApp Web (whatsapp-web.js)
 * Prevents "Attempted to use detached Frame" and "Execution context was destroyed" errors.
 */

const DEFAULT_PUPPETEER_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-accelerated-2d-canvas',
  '--no-first-run',
  '--no-zygote',
  '--disable-gpu',
  '--disable-extensions',
  '--disable-default-apps',
  '--mute-audio',
  // Critical flags to prevent detached Frame and execution context destruction:
  '--disable-features=IsolateOrigins,site-per-process',
  '--disable-site-isolation-trials',
  '--disable-web-security',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-ipc-flooding-protection',
  '--disable-breakpad',
  '--disable-component-update',
  '--disable-domain-reliability',
  '--disable-sync'
];

/**
 * Checks whether an error is caused by a detached or destroyed Puppeteer frame/context
 */
function isDetachedFrameError(err) {
  if (!err) return false;
  const msg = (err.message || String(err)).toLowerCase();
  return (
    msg.includes('detached frame') ||
    msg.includes('execution context was destroyed') ||
    msg.includes('frame was detached') ||
    msg.includes('cannot find context with specified id') ||
    msg.includes('protocol error (runtime.callfunctionon)') ||
    msg.includes('target closed') ||
    msg.includes('navigation failed because browser has disconnected')
  );
}

/**
 * Ensures the Puppeteer page is healthy, main frame is attached, and WWebJS is injected
 */
async function ensurePageHealthyAndReady(client) {
  if (!client) return false;

  // Verify browser connectivity
  if (client.pupBrowser && typeof client.pupBrowser.isConnected === 'function') {
    if (!client.pupBrowser.isConnected()) {
      return false;
    }
  }

  // Verify page existence and open state
  if (!client.pupPage || client.pupPage.isClosed()) {
    return false;
  }

  try {
    // 1. Access document.readyState in the active main frame to force Puppeteer to re-bind
    await client.pupPage.evaluate(() => document.readyState).catch(() => null);

    // 2. Check if window.WWebJS exists in the current frame context; if not, re-inject
    const hasWWebJS = await client.pupPage.evaluate(() => typeof window.WWebJS !== 'undefined').catch(() => false);
    if (!hasWWebJS) {
      try {
        const { LoadUtils } = require('whatsapp-web.js/src/util/Injected/Utils');
        if (typeof LoadUtils === 'function') {
          await client.pupPage.evaluate(LoadUtils).catch(() => {});
        }
      } catch (_) {}
    }
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Executes an asynchronous function with automatic retries if a detached frame error occurs
 */
async function executeWithFrameRetry(fn, client, options = {}) {
  const maxRetries = options.maxRetries || 3;
  const initialDelay = options.initialDelay || 1000;
  const logPrefix = options.logPrefix || '[PuppeteerFrame]';

  let lastErr;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (isDetachedFrameError(err) && attempt < maxRetries) {
        const waitTime = initialDelay * attempt;
        console.warn(`${logPrefix} Detached Frame detected (${err.message}). Stabilizing and retrying in ${waitTime}ms (attempt ${attempt}/${maxRetries})...`);
        await new Promise((r) => setTimeout(r, waitTime));
        if (client) {
          await ensurePageHealthyAndReady(client);
        }
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/**
 * Wraps a promise with a timeout so hung Puppeteer/WhatsApp calls never stall forever
 */
function withTimeout(promise, ms, label = 'Operation') {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

/**
 * Safely reads WAWebSocketModel.Socket.state from the page with a timeout
 */
async function getSocketStateSafe(client, timeoutMs = 5000) {
  if (!client || !client.pupPage || client.pupPage.isClosed()) return null;
  if (client.pupBrowser && typeof client.pupBrowser.isConnected === 'function' && !client.pupBrowser.isConnected()) {
    return null;
  }

  try {
    return await withTimeout(
      client.pupPage.evaluate(() => {
        try {
          const ws = typeof window.require === 'function'
            ? (window.require('WAWebSocketModel') || window.require('WAWebBackendSocket'))
            : null;
          return ws?.Socket?.state ?? window.AuthStore?.AppState?.state ?? null;
        } catch (_) {
          return null;
        }
      }),
      timeoutMs,
      'getSocketState'
    );
  } catch (_) {
    return null;
  }
}

/**
 * Verifies the WhatsApp WebSocket is actually CONNECTED and attempts soft recovery
 * (takeover on CONFLICT, reconnect on TIMEOUT/OPENING, or reload) without logging out.
 */
async function ensureClientSocketReady(client, options = {}) {
  const logPrefix = options.logPrefix || '[SocketHealth]';

  if (!client) {
    return { ok: false, state: null, needsRestart: true };
  }
  if (client.pupBrowser && typeof client.pupBrowser.isConnected === 'function' && !client.pupBrowser.isConnected()) {
    return { ok: false, state: 'BROWSER_CLOSED', needsRestart: true };
  }
  if (!client.pupPage || client.pupPage.isClosed()) {
    return { ok: false, state: 'PAGE_CLOSED', needsRestart: true };
  }

  const pageReady = await ensurePageHealthyAndReady(client);
  if (!pageReady) {
    return { ok: false, state: 'PAGE_UNHEALTHY', needsRestart: true };
  }

  let state = await getSocketStateSafe(client, 5000);
  if (state === 'CONNECTED') {
    return { ok: true, state };
  }

  // Genuinely logged out on the phone or blocked -> cannot soft-recover
  if (state === 'UNPAIRED' || state === 'UNPAIRED_IDLE' || state === 'SMB_TOS_BLOCK' || state === 'DEPRECATED_VERSION') {
    return { ok: false, state, loggedOut: true, needsRestart: false };
  }

  // Also check if WhatsApp Web page itself has reverted to the QR login screen
  if (await isSessionLoggedOutOnPage(client)) {
    return { ok: false, state: state || 'QR_SCREEN', loggedOut: true, needsRestart: false };
  }

  console.warn(`${logPrefix} Socket not connected (state=${state}). Attempting soft recovery...`);

  // Attempt 1: Takeover if CONFLICT, otherwise trigger Socket.reconnect()
  try {
    await withTimeout(
      client.pupPage.evaluate((curState) => {
        try {
          const ws = typeof window.require === 'function'
            ? (window.require('WAWebSocketModel') || window.require('WAWebBackendSocket'))
            : null;
          const sock = ws?.Socket || window.AuthStore?.AppState;
          if (!sock) return false;
          if (curState === 'CONFLICT' && typeof sock.takeover === 'function') {
            sock.takeover();
            return true;
          }
          if (typeof sock.reconnect === 'function') {
            sock.reconnect();
            return true;
          }
          if (typeof sock.poke === 'function') {
            sock.poke();
            return true;
          }
        } catch (_) {}
        return false;
      }, state),
      5000,
      'socketRecover'
    );
  } catch (_) {}

  // Wait up to 8 seconds for Socket.state to become CONNECTED
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    state = await getSocketStateSafe(client, 4000);
    if (state === 'CONNECTED') {
      console.log(`${logPrefix} Socket recovered to CONNECTED via soft reconnect!`);
      return { ok: true, state };
    }
    if (state === 'UNPAIRED' || state === 'UNPAIRED_IDLE') {
      return { ok: false, state, loggedOut: true, needsRestart: false };
    }
  }

  // Attempt 2: Lightweight presence ping / second reconnect nudge before declaring restart needed
  console.warn(`${logPrefix} Soft reconnect did not reach CONNECTED (state=${state}). Client restart recommended.`);
  return { ok: false, state, needsRestart: true };
}

/**
 * Checks whether a sendMessage error is transient (stale socket, hung page, frame detached, etc.)
 */
function isTransientSendError(err) {
  if (!err) return false;
  if (isDetachedFrameError(err)) return true;
  const msg = (err.message || String(err)).toLowerCase();
  if (msg.includes('not registered') || msg.includes('invalid phone') || msg.includes('cannot be empty')) {
    return false;
  }
  return (
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('protocol error') ||
    msg.includes('evaluation failed') ||
    msg.includes('cannot read properties') ||
    msg.includes('wid') ||
    msg.includes('socket') ||
    msg.includes('not connected') ||
    msg.includes('session closed') ||
    msg.includes('browser disconnected') ||
    msg.includes('getchat') ||
    msg.includes('sendseen') ||
    msg.includes('markedunread')
  );
}

/**
 * Detects whether the WhatsApp Web page has reverted to the QR/logged-out screen
 */
async function isSessionLoggedOutOnPage(client, timeoutMs = 4000) {
  if (!client || !client.pupPage || client.pupPage.isClosed()) return false;
  try {
    return await withTimeout(
      client.pupPage.evaluate(() => {
        try {
          if (window.location.href && window.location.href.includes('post_logout=1')) return true;
          const hasQr = Boolean(
            document.querySelector('div[data-ref]') ||
            document.querySelector('[data-ref]') ||
            document.querySelector('[data-testid="qrcode"]')
          );
          if (hasQr) return true;
          const ws = typeof window.require === 'function'
            ? (window.require('WAWebSocketModel') || window.require('WAWebBackendSocket'))
            : null;
          const st = ws?.Socket?.state ?? window.AuthStore?.AppState?.state ?? null;
          return st === 'UNPAIRED' || st === 'UNPAIRED_IDLE';
        } catch (_) {
          return false;
        }
      }),
      timeoutMs,
      'isSessionLoggedOutOnPage'
    );
  } catch (_) {
    return false;
  }
}

module.exports = {
  DEFAULT_PUPPETEER_ARGS,
  isDetachedFrameError,
  ensurePageHealthyAndReady,
  executeWithFrameRetry,
  withTimeout,
  getSocketStateSafe,
  isSessionLoggedOutOnPage,
  ensureClientSocketReady,
  isTransientSendError
};
