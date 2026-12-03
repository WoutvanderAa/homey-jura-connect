'use strict';

/**
 * Translation helpers. The app and the drivers read their texts through
 * homey.__ (locales/<lang>.json); the pair views through Homey.__. The real
 * __ returns the key itself, or null, for a key it does not know (the 0.15.7
 * bug), so a result is only used when it is a non-empty string that is not
 * the key. Every call carries its English text, so English never depends on
 * a lookup working.
 */

const en = require('../locales/en.json');

const TOKEN_RE = /__([A-Za-z0-9_]+?)__/g;

/** The text for a dotted key in a (nested) locale object, or undefined. */
function lookup(table, key) {
  let node = table;
  const parts = String(key).split('.');
  for (let i = 0; i < parts.length; i++) {
    if (node === null || typeof node !== 'object') return undefined;
    node = node[parts[i]];
  }
  return typeof node === 'string' ? node : undefined;
}

/**
 * Fills `__name__` placeholders. A function replacer is used so a `$` in a
 * token value (for example a machine reply) stays literal. A placeholder
 * without a token stays as it is.
 */
function fill(text, tokens) {
  if (!tokens || typeof tokens !== 'object') return text;
  return text.replace(TOKEN_RE, (whole, name) => (
    Object.prototype.hasOwnProperty.call(tokens, name) ? String(tokens[name]) : whole
  ));
}

/** A readable form of a key, the last resort: "pair.scan_again" gives "Scan again". */
function readableKey(key) {
  const last = String(key).split('.').pop().replace(/_/g, ' ').trim();
  return last.charAt(0).toUpperCase() + last.slice(1);
}

/** The user's language, 'en' when homey has no usable i18n. */
function getLanguage(homey) {
  try {
    if (homey && homey.i18n && typeof homey.i18n.getLanguage === 'function') {
      const language = homey.i18n.getLanguage();
      if (typeof language === 'string' && language) return language;
    }
  } catch (e) {
    // fall through to English
  }
  return 'en';
}

/**
 * @param {object} homey this.homey (may be undefined or a stand-in without __)
 * @param {string} key e.g. 'pair.scan_again'
 * @param {object} [tokens] values for `__name__` placeholders
 * @param {string} [english] the English text, used when the lookup gives nothing
 * @returns {string} never undefined
 */
function translate(homey, key, tokens, english) {
  if (homey && typeof homey.__ === 'function') {
    let result;
    try {
      result = homey.__(key, tokens);
    } catch (e) {
      result = undefined;
    }
    if (typeof result === 'string' && result !== '' && result !== key) return result;
  }
  const fallback = typeof english === 'string' ? english : lookup(en, key);
  if (typeof fallback === 'string') return fill(fallback, tokens);
  return readableKey(key);
}

/**
 * An error with `err.i18n = { key, tokens }` comes back with the translated
 * message and the same code and other own properties. Other errors, and
 * anything that is not an error, come back unchanged.
 */
function localizeError(homey, err) {
  if (!err || typeof err !== 'object' || !err.i18n || typeof err.i18n.key !== 'string') return err;
  const out = new Error(translate(homey, err.i18n.key, err.i18n.tokens, err.message));
  Object.keys(err).forEach((name) => {
    out[name] = err[name];
  });
  if (err.name && err.name !== 'Error') out.name = err.name;
  return out;
}

module.exports = { translate, localizeError, getLanguage, fill };
