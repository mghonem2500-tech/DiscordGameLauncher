'use strict';

// Minimal Discord local RPC client written from Discord's public RPC
// documentation (https://discord.com/developers/docs/topics/rpc):
//
//   Windows      \\?\pipe\discord-ipc-{n}
//   Linux/macOS  ${XDG_RUNTIME_DIR}|${TMPDIR}|${TMP}|${TEMP}|/tmp + /discord-ipc-{n}
//
// Every message is a frame: a little-endian uint32 opcode, a little-endian
// uint32 payload length, then a UTF-8 JSON payload.

const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const OPCODE = Object.freeze({
  HANDSHAKE: 0,
  FRAME: 1,
  CLOSE: 2,
  PING: 3,
  PONG: 4
});

const RPC_VERSION = 1;
const PIPE_COUNT = 10;
const MAX_FRAME_BYTES = 1024 * 1024;
const UNIX_PIPE_BASES = ['XDG_RUNTIME_DIR', 'TMPDIR', 'TMP', 'TEMP'];

class DiscordIpcError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'DiscordIpcError';
    this.code = code;
    Object.assign(this, details);
  }
}

function encodeFrame(opcode, payload) {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
  const body = Buffer.from(json, 'utf8');
  const frame = Buffer.allocUnsafe(8 + body.length);
  frame.writeUInt32LE(opcode >>> 0, 0);
  frame.writeUInt32LE(body.length, 4);
  body.copy(frame, 8);
  return frame;
}

// Incremental decoder: IPC reads arrive in arbitrary chunks, so frames can be
// split across reads or several frames can arrive in one read.
class FrameDecoder {
  constructor() {
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, incoming]) : incoming;

    const frames = [];
    while (this.buffer.length >= 8) {
      const opcode = this.buffer.readUInt32LE(0);
      const length = this.buffer.readUInt32LE(4);
      if (length > MAX_FRAME_BYTES) {
        this.buffer = Buffer.alloc(0);
        throw new DiscordIpcError('Discord sent an oversized message.', 'frame-too-large');
      }
      if (this.buffer.length < 8 + length) break;

      const body = this.buffer.subarray(8, 8 + length).toString('utf8');
      this.buffer = this.buffer.subarray(8 + length);

      let payload = null;
      if (body) {
        try {
          payload = JSON.parse(body);
        } catch {
          payload = null;
        }
      }
      frames.push({ opcode, payload });
    }
    return frames;
  }
}

function ipcPipePaths(platform = process.platform, env = process.env) {
  const paths = [];
  for (let index = 0; index < PIPE_COUNT; index++) {
    if (platform === 'win32') {
      paths.push(`\\\\?\\pipe\\discord-ipc-${index}`);
      continue;
    }

    const bases = [];
    for (const name of UNIX_PIPE_BASES) {
      const value = env?.[name];
      if (value && !bases.includes(value)) bases.push(value);
    }
    if (!bases.includes('/tmp')) bases.push('/tmp');

    for (const base of bases) paths.push(path.join(base, `discord-ipc-${index}`));
  }
  return paths;
}

// Discord wants the start of the session in Unix seconds. Accept a Date, an
// ISO string (how the launcher records a session) or epoch milliseconds.
function toUnixSeconds(value) {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? Math.floor(time / 1000) : 0;
  }

  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.floor(numeric > 1e12 ? numeric / 1000 : numeric);
  }

  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
}

function buildActivityPayload({ name = '', startedAt = Date.now() } = {}) {
  const start = toUnixSeconds(startedAt) || Math.floor(Date.now() / 1000);
  const activity = { type: 0, instance: false };
  if (start > 0) activity.timestamps = { start };
  // Discord shows the application name for the client id itself; "details" is
  // the free-form line under it. Keep it to the game name, never a URL.
  if (name) activity.details = String(name).slice(0, 128);
  return activity;
}

class DiscordIpcClient extends EventEmitter {
  #socket = null;
  #ready = false;
  #closed = false;
  #pending = new Map();

  constructor({
    clientId,
    platform = process.platform,
    env = process.env,
    pid = process.pid,
    handshakeTimeoutMs = 5000,
    requestTimeoutMs = 8000,
    pipePaths = null
  } = {}) {
    super();
    this.clientId = String(clientId || '');
    this.platform = platform;
    this.env = env;
    this.pid = pid;
    // Only used by the tests, which point the client at a local fake server.
    this.pipePaths = Array.isArray(pipePaths) && pipePaths.length ? pipePaths.slice() : null;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.pipePath = '';
  }

  get connected() {
    return this.#ready && !this.#closed;
  }

  async connect() {
    if (this.connected) return this;

    let lastError = new DiscordIpcError('Discord is not running.', 'discord-not-running');
    const candidates = this.pipePaths || ipcPipePaths(this.platform, this.env);
    for (const pipePath of candidates) {
      try {
        await this.#handshake(pipePath);
        this.pipePath = pipePath;
        this.#ready = true;
        this.emit('ready', { pipePath });
        return this;
      } catch (error) {
        lastError = error;
        // A CLOSE or a timeout means Discord answered on this pipe, so trying
        // the other pipes would only repeat the same rejection.
        if (error.code === 'invalid-client-id' || error.code === 'handshake-timeout') break;
      }
    }
    throw lastError;
  }

  #handshake(pipePath) {
    return new Promise((resolve, reject) => {
      const decoder = new FrameDecoder();
      const socket = net.createConnection({ path: pipePath });
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        socket.removeAllListeners('data');
        socket.removeAllListeners('error');
        socket.removeAllListeners('close');
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        reject(error);
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.#attach(socket, decoder);
        resolve();
      };

      const timer = setTimeout(() => {
        fail(new DiscordIpcError('Discord did not answer the handshake.', 'handshake-timeout', { pipePath }));
      }, this.handshakeTimeoutMs);

      socket.on('error', (error) => {
        if (['ENOENT', 'ECONNREFUSED', 'EACCES', 'ENOTDIR'].includes(error?.code)) {
          fail(new DiscordIpcError('Discord is not running.', 'discord-not-running', { pipePath }));
          return;
        }
        fail(new DiscordIpcError(String(error?.message || error), 'socket-error', { pipePath }));
      });

      socket.once('connect', () => {
        try {
          socket.write(encodeFrame(OPCODE.HANDSHAKE, { v: RPC_VERSION, client_id: this.clientId }));
        } catch (error) {
          fail(new DiscordIpcError(String(error?.message || error), 'socket-error', { pipePath }));
        }
      });

      socket.on('data', (chunk) => {
        let frames;
        try {
          frames = decoder.push(chunk);
        } catch (error) {
          fail(error);
          return;
        }

        for (const frame of frames) {
          if (frame.opcode === OPCODE.PING) {
            socket.write(encodeFrame(OPCODE.PONG, frame.payload ?? {}));
            continue;
          }
          if (frame.opcode === OPCODE.CLOSE) {
            const discordCode = Number(frame.payload?.code) || 0;
            const message = String(frame.payload?.message || 'Discord closed the connection.');
            fail(new DiscordIpcError(message, discordCode === 4000 ? 'invalid-client-id' : 'closed', { discordCode, pipePath }));
            return;
          }
          if (frame.opcode === OPCODE.FRAME && frame.payload?.evt === 'READY') {
            succeed();
            return;
          }
          if (frame.opcode === OPCODE.FRAME && frame.payload?.evt === 'ERROR') {
            const message = String(frame.payload?.data?.message || 'Discord rejected the connection.');
            fail(new DiscordIpcError(message, 'rpc-error', { pipePath }));
            return;
          }
        }
      });
    });
  }

  #attach(socket, decoder) {
    this.#socket = socket;
    socket.setNoDelay?.(true);

    socket.on('data', (chunk) => {
      let frames;
      try {
        frames = decoder.push(chunk);
      } catch (error) {
        this.#shutdown(error);
        return;
      }
      for (const frame of frames) this.#handleFrame(socket, frame);
    });

    socket.on('error', (error) => {
      this.#shutdown(new DiscordIpcError(String(error?.message || error), 'socket-error'));
    });

    socket.on('close', () => {
      this.#shutdown(new DiscordIpcError('Discord closed the connection.', 'closed'));
    });
  }

  #handleFrame(socket, frame) {
    if (frame.opcode === OPCODE.PING) {
      socket.write(encodeFrame(OPCODE.PONG, frame.payload ?? {}));
      return;
    }
    if (frame.opcode === OPCODE.CLOSE) {
      const discordCode = Number(frame.payload?.code) || 0;
      const message = String(frame.payload?.message || 'Discord closed the connection.');
      this.#shutdown(new DiscordIpcError(message, discordCode === 4000 ? 'invalid-client-id' : 'closed', { discordCode }));
      return;
    }
    if (frame.opcode !== OPCODE.FRAME || !frame.payload) return;

    const payload = frame.payload;
    this.emit('frame', payload);
    const pending = payload.nonce ? this.#pending.get(payload.nonce) : null;
    if (pending) {
      this.#pending.delete(payload.nonce);
      clearTimeout(pending.timer);
      const discordCode = Number(payload.data?.code) || 0;
      if (payload.evt === 'ERROR' || discordCode !== 0) {
        pending.reject(new DiscordIpcError(
          String(payload.data?.message || 'Discord rejected the command.'),
          'command-failed',
          { discordCode }
        ));
      } else {
        pending.resolve(payload.data ?? {});
      }
      return;
    }

    if (payload.evt) this.emit('event', payload);
  }

  #shutdown(error) {
    if (this.#closed) return;
    this.#closed = true;
    this.#ready = false;

    for (const [, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error || new DiscordIpcError('Connection closed.', 'closed'));
    }
    this.#pending.clear();

    if (this.#socket) {
      try {
        this.#socket.destroy();
      } catch {
        // Already gone.
      }
      this.#socket = null;
    }
    this.emit('closed', error || new DiscordIpcError('Connection closed.', 'closed'));
  }

  #request(command, args) {
    if (!this.connected) {
      return Promise.reject(new DiscordIpcError('Not connected to Discord.', 'not-connected'));
    }

    const nonce = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(nonce);
        reject(new DiscordIpcError(`Discord did not answer ${command}.`, 'request-timeout'));
      }, this.requestTimeoutMs);

      this.#pending.set(nonce, { resolve, reject, timer });

      try {
        this.#socket.write(encodeFrame(OPCODE.FRAME, { cmd: command, args, nonce }));
      } catch (error) {
        this.#pending.delete(nonce);
        clearTimeout(timer);
        reject(new DiscordIpcError(String(error?.message || error), 'socket-error'));
      }
    });
  }

  setActivity(activity) {
    return this.#request('SET_ACTIVITY', { pid: this.pid, activity: activity ?? null });
  }

  clearActivity() {
    return this.setActivity(null);
  }

  close() {
    if (this.#closed) return;
    const socket = this.#socket;
    this.#closed = true;
    this.#ready = false;

    for (const [, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(new DiscordIpcError('Connection closed.', 'closed'));
    }
    this.#pending.clear();

    if (socket) {
      try {
        socket.write(encodeFrame(OPCODE.CLOSE, {}));
      } catch {
        // Best effort.
      }
      try {
        socket.end();
        socket.destroy();
      } catch {
        // Already gone.
      }
      this.#socket = null;
    }
    this.emit('closed', new DiscordIpcError('Connection closed by the launcher.', 'closed'));
  }
}

module.exports = {
  OPCODE,
  RPC_VERSION,
  MAX_FRAME_BYTES,
  DiscordIpcError,
  DiscordIpcClient,
  FrameDecoder,
  encodeFrame,
  ipcPipePaths,
  buildActivityPayload,
  toUnixSeconds
};
