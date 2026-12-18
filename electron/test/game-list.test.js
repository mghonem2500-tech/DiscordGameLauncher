const test = require('node:test');
const assert = require('node:assert/strict');
const { parseGameList } = require('../src/game-list');

test('accepts a non-empty Discord game list with valid names', () => {
  const games = parseGameList(JSON.stringify([{ name: 'Example Game', executables: [] }]));
  assert.equal(games.length, 1);
  assert.equal(games[0].name, 'Example Game');
});

test('rejects malformed JSON with a stable error code', () => {
  assert.throws(() => parseGameList('{'), error => error.code === 'invalid-json');
});

test('rejects empty and incorrectly shaped lists', () => {
  assert.throws(() => parseGameList('[]'), error => error.code === 'invalid-schema');
  assert.throws(() => parseGameList('{"items":[]}'), error => error.code === 'invalid-schema');
  assert.throws(() => parseGameList('[{"name":"   "}]'), error => error.code === 'invalid-schema');
});

test('keeps a large application id exact whether it arrives as a string or a number', () => {
  const quoted = parseGameList(JSON.stringify([{ id: '1531874756096295054', name: 'EA Sports FC 27', executables: [] }]));
  assert.equal(quoted[0].id, '1531874756096295054');

  const bare = parseGameList('[{"id":1531874756096295054,"name":"EA Sports FC 27","executables":[]}]');
  assert.equal(bare[0].id, '1531874756096295054');
  assert.notEqual(bare[0].id, String(Number('1531874756096295054')));

  const withStrings = parseGameList('[{"id":"123","name":"Small Game","note":"1531874756096295054"}]');
  assert.equal(withStrings[0].id, '123');
  assert.equal(withStrings[0].note, '1531874756096295054');
});
