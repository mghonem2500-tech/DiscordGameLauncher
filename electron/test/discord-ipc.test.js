'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const os = require('os');
const path = require('path');
const fs = require('fs');
const {
  OPCODE,
  DiscordIpcError,
  DiscordIpcClient,
  FrameDecoder,
  encodeFrame,
  ipcPipePaths,
  buildActivityPayload,
  toUnixSeconds
} = require('../src/discord-ipc');

function tempPipePath(label) {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\medo-${label}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `medo-${label}-`));
  return path.join(directory, 'discord-ipc-0');
}

// A stand-in for the local Discord client: speaks the documented frame format
// and records what the launcher sends.
function startFakeDiscord({ closeWith = null, readyDelayMs = 0, setActivityReply = null } = {}) {
  const pipePath = tempPipePath('discord');
  const received = [];
  const sockets = new Set();

  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const decoder = new FrameDecoder();

    socket.on('data', chunk => {
      for (const frame of decoder.push(chunk)) {
        received.push(frame);
        if (frame.opcode === OPCODE.HANDSHAKE) {
          if (closeWith) {
            socket.write(encodeFrame(OPCODE.CLOSE, closeWith));
            socket.end();
            continue;
          }
          setTimeout(() => {
            if (!socket.destroyed) {
              socket.write(encodeFrame(OPCODE.FRAME, {
                cmd: 'DISPATCH',
                evt: 'READY',
                data: { v: 1, config: {}, user: { id: '1', username: 'tester' } }
              }));
            }
          }, readyDelayMs);
          continue;
        }
        if (frame.opcode === OPCODE.FRAME && frame.payload?.cmd === 'SET_ACTIVITY') {
          socket.write(encodeFrame(OPCODE.FRAME, {
            cmd: 'SET_ACTIVITY',
            evt: null,
            nonce: frame.payload.nonce,
            data: setActivityReply ?? { activity: frame.payload.args?.activity ?? null }
          }));
        }
      }
    });
  });

  return new Promise(resolve => {
    server.listen(pipePath, () => {
      resolve({
        pipePath,
        received,
        ping: payload => {
          for (const socket of sockets) socket.write(encodeFrame(OPCODE.PING, payload));
        },
        close: () => new Promise(done => {
          for (const socket of sockets) socket.destroy();
          server.close(done);
        })
      });
    });
  });
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('frames carry a little-endian opcode, a length, then JSON', () => {
  const payload = { v: 1, client_id: '123456789012345678' };
  const frame = encodeFrame(OPCODE.HANDSHAKE, payload);
  const body = JSON.stringify(payload);

  assert.equal(frame.readUInt32LE(0), 0);
  assert.equal(frame.readUInt32LE(4), Buffer.byteLength(body));
  assert.equal(frame.subarray(8).toString('utf8'), body);
});

test('the decoder reassembles frames split across reads and several per read', () => {
  const first = encodeFrame(OPCODE.FRAME, { cmd: 'A', nonce: '1' });
  const second = encodeFrame(OPCODE.FRAME, { cmd: 'B', nonce: '2' });
  const combined = Buffer.concat([first, second]);

  const decoder = new FrameDecoder();
  assert.deepEqual(decoder.push(combined.subarray(0, 5)), []);

  const frames = decoder.push(combined.subarray(5));
  assert.equal(frames.length, 2);
  assert.deepEqual(frames.map(frame => frame.payload.cmd), ['A', 'B']);

  assert.deepEqual(decoder.push(encodeFrame(OPCODE.PING, {})).map(frame => frame.opcode), [OPCODE.PING]);
});

test('pipe paths follow the documented locations', () => {
  const windows = ipcPipePaths('win32', {});
  assert.equal(windows[0], '\\\\?\\pipe\\discord-ipc-0');
  assert.equal(windows.length, 10);

  const unix = ipcPipePaths('linux', { XDG_RUNTIME_DIR: '/run/user/1000', TMPDIR: '/var/tmp' });
  assert.equal(unix[0], path.join('/run/user/1000', 'discord-ipc-0'));
  assert.ok(unix.includes(path.join('/var/tmp', 'discord-ipc-0')));
  assert.ok(unix.includes(path.join('/tmp', 'discord-ipc-0')));
});

test('the activity payload reports Playing with an elapsed timer', () => {
  const payload = buildActivityPayload({ name: 'Example Game', startedAt: 1_700_000_000_500 });
  assert.equal(payload.type, 0);
  assert.equal(payload.instance, false);
  assert.equal(payload.details, 'Example Game');
  assert.equal(payload.timestamps.start, 1_700_000_000);
});

test('a session handshakes, sets activity, clears it, and closes', async t => {
  const fake = await startFakeDiscord();
  t.after(() => fake.close());

  const client = new DiscordIpcClient({
    clientId: '123456789012345678',
    pid: 4242,
    pipePaths: [fake.pipePath]
  });
  t.after(() => client.close());

  await client.connect();
  assert.equal(client.connected, true);

  const handshake = fake.received.find(frame => frame.opcode === OPCODE.HANDSHAKE);
  assert.deepEqual(handshake.payload, { v: 1, client_id: '123456789012345678' });

  await client.setActivity(buildActivityPayload({ name: 'Example Game', startedAt: Date.now() }));
  const setActivity = fake.received.find(frame => frame.payload?.cmd === 'SET_ACTIVITY');
  assert.equal(setActivity.payload.args.pid, 4242);
  assert.equal(setActivity.payload.args.activity.details, 'Example Game');
  assert.ok(setActivity.payload.nonce);

  await client.clearActivity();
  const cleared = fake.received.filter(frame => frame.payload?.cmd === 'SET_ACTIVITY').pop();
  assert.equal(cleared.payload.args.activity, null);

  client.close();
  await wait(50);
  assert.ok(fake.received.some(frame => frame.opcode === OPCODE.CLOSE));
});

test('a ping is answered with a pong', async t => {
  const fake = await startFakeDiscord();
  t.after(() => fake.close());

  const client = new DiscordIpcClient({ clientId: '123456789012345678', pipePaths: [fake.pipePath] });
  t.after(() => client.close());
  await client.connect();

  fake.ping({ probe: 'keepalive' });
  await wait(150);

  const pong = fake.received.find(frame => frame.opcode === OPCODE.PONG);
  assert.deepEqual(pong.payload, { probe: 'keepalive' });
});

test('a rejected client id surfaces as invalid-client-id', async t => {
  const fake = await startFakeDiscord({ closeWith: { code: 4000, message: 'Invalid Client ID' } });
  t.after(() => fake.close());

  const client = new DiscordIpcClient({ clientId: '000000000000000000', pipePaths: [fake.pipePath] });
  await assert.rejects(
    () => client.connect(),
    error => error instanceof DiscordIpcError && error.code === 'invalid-client-id'
  );
});

test('a missing Discord client surfaces as discord-not-running', async () => {
  const client = new DiscordIpcClient({ clientId: '123456789012345678', pipePaths: [tempPipePath('absent')] });
  await assert.rejects(
    () => client.connect(),
    error => error.code === 'discord-not-running'
  );
});

test('the session start is read from a Date, an ISO string or epoch numbers', () => {
  const iso = '2026-12-18T15:14:00.000Z';
  const expected = Math.floor(Date.parse(iso) / 1000);

  assert.equal(toUnixSeconds(iso), expected);
  assert.equal(toUnixSeconds(new Date(iso)), expected);
  assert.equal(toUnixSeconds(expected * 1000), expected);
  assert.equal(toUnixSeconds(expected), expected);
  assert.equal(buildActivityPayload({ name: 'X', startedAt: iso }).timestamps.start, expected);
  assert.ok(buildActivityPayload({ name: 'X', startedAt: 'not a date' }).timestamps.start > 0);
});

test('an error code inside the reply counts as a failure', async t => {
  const fake = await startFakeDiscord({
    setActivityReply: { code: 4000, message: 'Invalid Client ID' }
  });
  t.after(() => fake.close());

  const client = new DiscordIpcClient({ clientId: '1531874756096295054', pipePaths: [fake.pipePath] });
  t.after(() => client.close());
  await client.connect();

  await assert.rejects(
    () => client.setActivity(buildActivityPayload({ name: 'EA Sports FC 27' })),
    error => error.code === 'command-failed' && error.discordCode === 4000
  );
});

test('the client id travels as an exact string above 2^53', async t => {
  const fake = await startFakeDiscord();
  t.after(() => fake.close());

  const bigId = '1531874756096295054';
  const client = new DiscordIpcClient({ clientId: bigId, pipePaths: [fake.pipePath] });
  t.after(() => client.close());
  await client.connect();

  const handshake = fake.received.find(frame => frame.opcode === OPCODE.HANDSHAKE);
  assert.equal(handshake.payload.client_id, bigId);
  assert.equal(typeof handshake.payload.client_id, 'string');
});
