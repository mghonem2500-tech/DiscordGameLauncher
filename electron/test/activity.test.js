'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const {
  ActivityReporter,
  STATE,
  buildCatalogIndex,
  normalizeAppId,
  resolveActivityAppId
} = require('../src/activity');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

class FakeClient extends EventEmitter {
  constructor(options, behaviour) {
    super();
    this.options = options;
    this.behaviour = behaviour;
    this.connected = false;
    this.activities = [];
    this.closed = false;
    behaviour.clients.push(this);
  }

  async connect() {
    const next = this.behaviour.connectResults[Math.min(this.behaviour.connectCount, this.behaviour.connectResults.length - 1)];
    this.behaviour.connectCount += 1;
    if (next) throw next;
    this.connected = true;
    return this;
  }

  async setActivity(activity) {
    this.activities.push(activity);
    return {};
  }

  async clearActivity() {
    this.activities.push(null);
    return {};
  }

  close() {
    this.connected = false;
    this.closed = true;
    this.emit('closed', Object.assign(new Error('closed'), { code: 'closed' }));
  }
}

function makeReporter(connectResults = [null], options = {}) {
  const behaviour = { connectResults, connectCount: 0, clients: [] };
  const reporter = new ActivityReporter({
    createClient: clientOptions => new FakeClient(clientOptions, behaviour),
    retryDelaysMs: [50],
    ...options
  });
  return { reporter, behaviour };
}

test('application ids must be numeric snowflakes', () => {
  assert.equal(normalizeAppId('123456789012345678'), '123456789012345678');
  assert.equal(normalizeAppId(' 123456789012345678 '), '123456789012345678');
  assert.equal(normalizeAppId('abc'), '');
  assert.equal(normalizeAppId('123'), '');
  assert.equal(normalizeAppId('12345678901234567890x'), '');
  assert.equal(normalizeAppId(null), '');
});

test('a typed id wins over the library id, which wins over the cached catalog', () => {
  const index = buildCatalogIndex([
    { id: '999999999999999999', name: 'Counter-Strike 2' },
    { name: 'No Id Game' }
  ]);

  assert.deepEqual(
    resolveActivityAppId({ appId: '111111111111111111', manualAppId: '222222222222222222', name: 'Counter-Strike 2' }, index),
    { appId: '222222222222222222', source: 'manual' }
  );
  assert.deepEqual(
    resolveActivityAppId({ appId: '111111111111111111', name: 'Counter-Strike 2' }, index),
    { appId: '111111111111111111', source: 'library' }
  );
  assert.deepEqual(
    resolveActivityAppId({ appId: '', name: '  counter-strike   2 ' }, index),
    { appId: '999999999999999999', source: 'catalog' }
  );
  assert.deepEqual(
    resolveActivityAppId({ appId: '', name: 'Unknown Game' }, index),
    { appId: '', source: '' }
  );
  assert.deepEqual(
    resolveActivityAppId({ appId: '', name: 'No Id Game' }, index),
    { appId: '', source: '' }
  );
});

test('an application id above 2^53 reaches Discord as the exact digits', async t => {
  const bigId = '1531874756096295054';
  assert.notEqual(bigId, String(Number(bigId)));

  const { reporter, behaviour } = makeReporter();
  t.after(() => reporter.dispose());

  reporter.report('id::game.exe', { appId: bigId, name: 'EA Sports FC 27' });
  await wait(20);

  assert.equal(behaviour.clients[0].options.clientId, bigId);
  assert.equal(reporter.status('id::game.exe').appId, bigId);
});

test('reporting a game connects with its id and sets the activity', async t => {
  const { reporter, behaviour } = makeReporter();
  t.after(() => reporter.dispose());

  reporter.report('id::game.exe', { appId: '123456789012345678', name: 'Example Game' });
  await wait(20);

  assert.equal(behaviour.clients.length, 1);
  assert.equal(behaviour.clients[0].options.clientId, '123456789012345678');
  assert.equal(behaviour.clients[0].activities.length, 1);
  assert.equal(behaviour.clients[0].activities[0].details, 'Example Game');
  assert.equal(reporter.status('id::game.exe').state, STATE.REPORTED);
});

test('stopping a game clears the activity and drops the session', async t => {
  const { reporter, behaviour } = makeReporter();
  t.after(() => reporter.dispose());

  reporter.report('id::game.exe', { appId: '123456789012345678', name: 'Example Game' });
  await wait(20);
  await reporter.stop('id::game.exe');

  const client = behaviour.clients[0];
  assert.deepEqual(client.activities, [client.activities[0], null]);
  assert.equal(client.closed, true);
  assert.equal(reporter.status('id::game.exe'), null);
  assert.deepEqual(reporter.snapshot(), {});
});

test('a missing Discord client is retried until it answers', async t => {
  const missing = Object.assign(new Error('Discord is not running.'), { code: 'discord-not-running' });
  const { reporter, behaviour } = makeReporter([missing, null]);
  t.after(() => reporter.dispose());

  reporter.report('id::game.exe', { appId: '123456789012345678', name: 'Example Game' });
  await wait(20);
  assert.equal(reporter.status('id::game.exe').state, STATE.WAITING);

  await wait(120);
  assert.equal(reporter.status('id::game.exe').state, STATE.REPORTED);
  assert.equal(behaviour.clients.length, 2);
});

test('an id Discord rejects stops retrying and reports why', async t => {
  const rejected = Object.assign(new Error('Invalid Client ID'), { code: 'invalid-client-id' });
  const { reporter, behaviour } = makeReporter([rejected]);
  t.after(() => reporter.dispose());

  reporter.report('id::game.exe', { appId: '123456789012345678', name: 'Example Game' });
  await wait(160);

  assert.equal(behaviour.clients.length, 1);
  const status = reporter.status('id::game.exe');
  assert.equal(status.state, STATE.FAILED);
  assert.match(status.error, /does not recognise/);
});

test('a game without an id is not reported', async t => {
  const { reporter, behaviour } = makeReporter();
  t.after(() => reporter.dispose());

  reporter.report('::game.exe', { appId: '', name: 'Example Game' });
  reporter.report('id::game.exe', { appId: 'not-a-number', name: 'Example Game' });
  await wait(20);

  assert.equal(behaviour.clients.length, 0);
  assert.deepEqual(reporter.snapshot(), {});
});

test('re-reporting with a different id replaces the session', async t => {
  const { reporter, behaviour } = makeReporter();
  t.after(() => reporter.dispose());

  reporter.report('id::game.exe', { appId: '123456789012345678', name: 'Example Game' });
  await wait(20);
  reporter.report('id::game.exe', { appId: '987654321098765432', name: 'Example Game' });
  await wait(30);

  assert.equal(behaviour.clients.length, 2);
  assert.equal(behaviour.clients[0].closed, true);
  assert.equal(reporter.status('id::game.exe').appId, '987654321098765432');
});

test('a quick stop and relaunch waits for the old session to close', async t => {
  const events = [];
  let created = 0;

  class SlowClient extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.connected = false;
      this.id = ++created;
    }

    async connect() {
      events.push(`connect-${this.id}`);
      this.connected = true;
      return this;
    }

    async setActivity() {
      events.push(`activity-${this.id}`);
      return {};
    }

    async clearActivity() {
      await wait(60);
      events.push(`cleared-${this.id}`);
      return {};
    }

    close() {
      this.connected = false;
      events.push(`closed-${this.id}`);
      this.emit('closed', Object.assign(new Error('closed'), { code: 'closed' }));
    }
  }

  const reporter = new ActivityReporter({ createClient: options => new SlowClient(options), retryDelaysMs: [10] });
  t.after(() => reporter.dispose());

  reporter.report('id::game.exe', { appId: '123456789012345678', name: 'Example Game' });
  await wait(20);
  assert.equal(reporter.status('id::game.exe').state, STATE.REPORTED);

  const stopping = reporter.stop('id::game.exe');
  reporter.report('id::game.exe', { appId: '123456789012345678', name: 'Example Game' });
  await stopping;
  await wait(120);

  assert.deepEqual(events, [
    'connect-1',
    'activity-1',
    'cleared-1',
    'closed-1',
    'connect-2',
    'activity-2'
  ]);
  assert.equal(reporter.status('id::game.exe').state, STATE.REPORTED);
});

test('the activity is reported for the process that stands for the game', async t => {
  const { reporter, behaviour } = makeReporter();
  t.after(() => reporter.dispose());

  reporter.report('id::game.exe', { appId: '1531874756096295054', name: 'EA Sports FC 27', pid: 4242 });
  await wait(20);

  assert.equal(behaviour.clients[0].options.pid, 4242);
});
