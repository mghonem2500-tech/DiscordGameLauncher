'use strict';

// Keeps Discord's activity state in step with the games this launcher is
// running. A game with a Discord application id is reported straight to the
// Discord client over its local IPC pipe, so the executable name no longer
// matters. Games without an application id keep the placeholder-executable
// path as the fallback.

const { EventEmitter } = require('events');
const { DiscordIpcClient, buildActivityPayload } = require('./discord-ipc');

const APP_ID_PATTERN = /^\d{15,21}$/;
const RETRY_DELAYS_MS = [5000, 10000, 20000, 30000, 60000];
const STATE = Object.freeze({
  CONNECTING: 'connecting',
  REPORTED: 'reported',
  WAITING: 'waiting',
  FAILED: 'failed'
});

function normalizeAppId(value) {
  const text = String(value ?? '').trim();
  return APP_ID_PATTERN.test(text) ? text : '';
}

function normalizeGameName(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

// Name -> Discord application id, built from Discord's detectable catalog.
// This is the locally cached mapping used when a library entry has no id.
function buildCatalogIndex(detectableApps) {
  const index = new Map();
  for (const app of Array.isArray(detectableApps) ? detectableApps : []) {
    const id = normalizeAppId(app?.id);
    const name = normalizeGameName(app?.name);
    if (!id || !name || index.has(name)) continue;
    index.set(name, id);
  }
  return index;
}

// Order: an id the user typed, then the library entry's own id, then a name
// match against the cached catalog.
function resolveActivityAppId(game, catalogIndex) {
  const manual = normalizeAppId(game?.manualAppId);
  if (manual) return { appId: manual, source: 'manual' };

  const own = normalizeAppId(game?.appId);
  if (own) return { appId: own, source: 'library' };

  const name = normalizeGameName(game?.name);
  if (name && catalogIndex instanceof Map) {
    const matched = catalogIndex.get(name);
    if (matched) return { appId: matched, source: 'catalog' };
  }

  return { appId: '', source: '' };
}

function describeError(error) {
  const code = String(error?.code || '');
  if (code === 'discord-not-running') return 'Discord is not running.';
  if (code === 'invalid-client-id') return 'Discord does not recognise this application id.';
  if (code === 'handshake-timeout') return 'Discord did not answer the local connection.';
  return String(error?.message || 'Unknown error.');
}

class ActivityReporter extends EventEmitter {
  constructor({
    createClient = options => new DiscordIpcClient(options),
    retryDelaysMs = RETRY_DELAYS_MS,
    logger = null,
    pid = process.pid
  } = {}) {
    super();
    this.createClient = createClient;
    this.retryDelaysMs = Array.isArray(retryDelaysMs) && retryDelaysMs.length ? retryDelaysMs : RETRY_DELAYS_MS;
    this.logger = logger;
    this.pid = pid;
    this.sessions = new Map();
    // Application ids whose previous session is still being closed. Discord
    // answers slowly while an activity is being torn down, so a quick
    // stop-and-relaunch waits for the old connection instead of racing it.
    this.closing = new Map();
    this.disposed = false;
  }

  snapshot() {
    const result = {};
    for (const [gameKey, session] of this.sessions) {
      result[gameKey] = {
        state: session.state,
        appId: session.appId,
        source: session.source,
        error: session.error || '',
        code: session.code || ''
      };
    }
    return result;
  }

  status(gameKey) {
    const session = this.sessions.get(gameKey);
    if (!session) return null;
    return {
      state: session.state,
      appId: session.appId,
      source: session.source,
      error: session.error || '',
      code: session.code || ''
    };
  }

  report(gameKey, { appId, name = '', startedAt = Date.now(), source = '', pid } = {}) {
    if (this.disposed) return;
    const key = String(gameKey || '');
    const id = normalizeAppId(appId);
    if (!key || !id) return;

    const existing = this.sessions.get(key);
    if (existing) {
      if (existing.appId === id) return;
      void this.stop(key);
    }

    const session = {
      gameKey: key,
      appId: id,
      name: String(name || ''),
      source: String(source || ''),
      // Kept as given: the payload builder accepts a Date, an ISO string or epoch ms.
      startedAt: startedAt || Date.now(),
      pid: Number(pid) || this.pid,
      client: null,
      state: STATE.CONNECTING,
      error: '',
      code: '',
      attempt: 0,
      timer: null,
      stopped: false
    };

    this.sessions.set(key, session);
    this.#emitChange();

    const pendingClose = this.closing.get(id);
    if (pendingClose) {
      pendingClose
        .catch(() => {})
        .then(() => {
          if (!session.stopped) void this.#connect(session);
        });
      return;
    }
    void this.#connect(session);
  }

  async stop(gameKey) {
    const key = String(gameKey || '');
    const session = this.sessions.get(key);
    if (!session) return;

    session.stopped = true;
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = null;
    }
    this.sessions.delete(key);

    const client = session.client;
    session.client = null;

    const closing = (async () => {
      if (!client) return;
      try {
        if (client.connected) await client.clearActivity();
      } catch {
        // The activity disappears with the connection anyway.
      }
      try {
        client.close();
      } catch {
        // Already closed.
      }
    })();

    this.closing.set(session.appId, closing);
    this.#emitChange();

    await closing;
    if (this.closing.get(session.appId) === closing) this.closing.delete(session.appId);
  }

  async stopAll() {
    await Promise.all([...this.sessions.keys()].map(key => this.stop(key)));
  }

  dispose() {
    this.disposed = true;
    for (const session of this.sessions.values()) {
      if (session.timer) clearTimeout(session.timer);
      session.timer = null;
      try {
        session.client?.close();
      } catch {
        // Already closed.
      }
    }
    this.sessions.clear();
    this.removeAllListeners();
  }

  async #connect(session) {
    if (session.stopped || this.sessions.get(session.gameKey) !== session) return;

    session.attempt += 1;
    let client = null;

    try {
      client = this.createClient({ clientId: session.appId, pid: session.pid });
      await client.connect();
      if (session.stopped) {
        client.close();
        return;
      }
      session.client = client;
      client.on('closed', error => this.#handleClosed(session, client, error));
      client.on('frame', payload => {
        // Recorded so a rejected activity can be read back from the log.
        let text = '';
        try {
          text = JSON.stringify(payload);
        } catch {
          text = String(payload);
        }
        this.#log('info', `Discord replied: ${text.slice(0, 300)}`);
      });
      await client.setActivity(buildActivityPayload({ name: session.name, startedAt: session.startedAt }));
      if (session.stopped) return;

      session.state = STATE.REPORTED;
      session.error = '';
      session.code = '';
      session.attempt = 0;
      this.#log('success', `Reporting ${session.name || session.appId} to Discord (app id ${session.appId}, pid ${session.pid}).`);
      this.#emitChange();
    } catch (error) {
      if (client && client !== session.client) {
        try {
          client.close();
        } catch {
          // Already closed.
        }
      }
      if (session.stopped) return;

      const code = String(error?.code || '');
      session.error = describeError(error);
      session.code = code;

      if (code === 'invalid-client-id') {
        session.state = STATE.FAILED;
        session.client = null;
        this.#log('error', `Could not report ${session.name || session.appId}: ${session.error} (${code}).`);
        this.#emitChange();
        return;
      }

      session.state = code === 'discord-not-running' ? STATE.WAITING : STATE.FAILED;
      session.client = null;
      this.#log(
        code === 'discord-not-running' ? 'info' : 'error',
        code === 'discord-not-running'
          ? `Waiting for Discord to start before reporting ${session.name || session.appId}.`
          : `Could not report ${session.name || session.appId}: ${session.error} (${code}).`
      );
      this.#emitChange();
      this.#scheduleRetry(session);
    }
  }

  #handleClosed(session, client, error) {
    if (session.stopped || this.sessions.get(session.gameKey) !== session) return;
    if (session.client && session.client !== client) return;

    session.client = null;
    session.state = STATE.WAITING;
    session.error = describeError(error);
    session.code = String(error?.code || '');
    this.#log('info', `Discord closed the connection for ${session.name || session.appId}; reconnecting.`);
    this.#emitChange();
    this.#scheduleRetry(session);
  }

  #scheduleRetry(session) {
    if (session.stopped || this.disposed) return;
    if (session.timer) clearTimeout(session.timer);

    const delay = this.retryDelaysMs[Math.min(session.attempt, this.retryDelaysMs.length - 1)];
    session.timer = setTimeout(() => {
      session.timer = null;
      void this.#connect(session);
    }, delay);
    if (typeof session.timer.unref === 'function') session.timer.unref();
  }

  #log(level, message) {
    this.emit('log', { level, message, at: new Date().toISOString() });
    if (level === 'error') this.logger?.warn?.(`[activity] ${message}`);
  }

  #emitChange() {
    this.emit('change', this.snapshot());
  }
}

module.exports = {
  STATE,
  RETRY_DELAYS_MS,
  ActivityReporter,
  buildCatalogIndex,
  normalizeAppId,
  normalizeGameName,
  resolveActivityAppId,
  describeError
};
