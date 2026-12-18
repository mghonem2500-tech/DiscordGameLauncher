'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  matchesGameName,
  numberToRoman,
  romanToNumber,
  queryVariants
} = require('../src/search');

test('roman numerals convert both ways for the numbers games use', () => {
  assert.equal(numberToRoman(25), 'XXV');
  assert.equal(numberToRoman(4), 'IV');
  assert.equal(numberToRoman(1999), 'MCMXCIX');
  assert.equal(romanToNumber('XXV'), 25);
  assert.equal(romanToNumber('vi'), 6);
  assert.equal(romanToNumber('IIII'), 0);
  assert.equal(romanToNumber('VV'), 0);
  assert.equal(numberToRoman(0), '');
  assert.equal(numberToRoman(4000), '');
});

test('digits in the query also match a Roman numeral in the name', () => {
  assert.equal(matchesGameName('Grand Theft Auto V', 'grand theft auto 5'), true);
  assert.equal(matchesGameName('EA SPORTS FC 25', 'fc 25'), true);
  assert.equal(matchesGameName('Final Fantasy XVI', 'final fantasy 16'), true);
});

test('Roman numerals in the query also match digits in the name', () => {
  assert.equal(matchesGameName('EA SPORTS FC 25', 'fc xxv'), true);
  assert.equal(matchesGameName('Battlefield 2042', 'battlefield MMMMM'), false);
  assert.equal(matchesGameName('Battlefield 2042', 'bf 2042'), false);
});

test('plain substring search still works and ignores case and punctuation', () => {
  assert.equal(matchesGameName('Counter-Strike 2', 'strike'), true);
  assert.equal(matchesGameName('Counter-Strike 2', '  COUNTER  '), true);
  assert.equal(matchesGameName('Counter-Strike 2', 'dota'), false);
  assert.equal(matchesGameName('Counter-Strike 2', ''), true);
});

test('a multi-word query only matches when every word is present', () => {
  assert.equal(matchesGameName('Call of Duty: Modern Warfare III', 'modern warfare 3'), true);
  assert.equal(matchesGameName('Call of Duty: Modern Warfare III', 'modern 3'), true);
  assert.equal(matchesGameName('Call of Duty: Modern Warfare III', 'modern 4'), false);
});

test('query variants are de-duplicated', () => {
  assert.deepEqual(queryVariants('fc 25'), ['fc 25', 'fc xxv']);
  assert.deepEqual(queryVariants(''), ['']);
});
