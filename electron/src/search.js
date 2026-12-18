'use strict';

// Catalog search: matches on the game name, and treats Roman numerals and
// Arabic digits as the same number so "FC 25" finds "EA SPORTS FC 25" and
// "GTA V" finds "Grand Theft Auto 5".

const ROMAN_UNITS = [
  [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'],
  [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'],
  [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']
];

const ROMAN_PATTERN = /^[IVXLCDM]+$/;
const NUMBER_PATTERN = /^\d{1,4}$/;

function numberToRoman(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 3999) return '';

  let remaining = number;
  let roman = '';
  for (const [unit, symbol] of ROMAN_UNITS) {
    while (remaining >= unit) {
      roman += symbol;
      remaining -= unit;
    }
  }
  return roman;
}

function romanToNumber(value) {
  const text = String(value ?? '').toUpperCase();
  if (!ROMAN_PATTERN.test(text)) return 0;

  let index = 0;
  let total = 0;
  for (const [unit, symbol] of ROMAN_UNITS) {
    while (text.startsWith(symbol, index)) {
      total += unit;
      index += symbol.length;
    }
  }
  // Reject non-canonical forms such as IIII or VV.
  if (index !== text.length) return 0;
  return total > 0 && numberToRoman(total) === text ? total : 0;
}

function normalizeText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function tokenVariants(token) {
  const variants = [token];
  if (NUMBER_PATTERN.test(token)) {
    const roman = numberToRoman(Number(token));
    if (roman) variants.push(roman.toLowerCase());
    return variants;
  }

  const number = romanToNumber(token);
  if (number) variants.push(String(number));
  return variants;
}

// Every spelling of the query worth trying: the original, plus one variant
// per number token so a single swapped token is enough to match.
function queryVariants(query) {
  const tokens = normalizeText(query).split(' ').filter(Boolean);
  if (!tokens.length) return [''];

  const variants = new Set([tokens.join(' ')]);
  for (let index = 0; index < tokens.length; index++) {
    for (const variant of tokenVariants(tokens[index])) {
      if (variant === tokens[index]) continue;
      const copy = tokens.slice();
      copy[index] = variant;
      variants.add(copy.join(' '));
    }
  }
  return [...variants];
}

function matchesGameName(name, query) {
  const haystack = normalizeText(name);
  const needle = normalizeText(query);
  if (!needle) return true;

  const haystackCompact = haystack.replace(/ /g, '');
  const nameTokens = haystack.split(' ').filter(Boolean);

  return queryVariants(needle).some(variant => {
    if (haystack.includes(variant)) return true;
    // "fc25" should still find "EA SPORTS FC 25".
    if (haystackCompact.includes(variant.replace(/ /g, ''))) return true;
    // Every word of the query has to appear in the name, in any order.
    return variant.split(' ').filter(Boolean).every(token => nameTokens.some(nameToken => nameToken.includes(token)));
  });
}

module.exports = {
  matchesGameName,
  normalizeText,
  numberToRoman,
  romanToNumber,
  tokenVariants,
  queryVariants
};
