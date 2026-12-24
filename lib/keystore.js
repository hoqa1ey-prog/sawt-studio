'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const STORE = path.join(DATA_DIR, 'keystore.enc');
const SECRET_FILE = path.join(DATA_DIR, '.secret');

let state = { providers: {} };
let masterKey = null;

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
}

function getMasterKey() {
  if (masterKey) return masterKey;
  const env = process.env.KEY_SECRET;
  if (env && env.length >= 16) {
    masterKey = crypto.createHash('sha256').update(env).digest();
    return masterKey;
  }
  ensureDir();
  if (fs.existsSync(SECRET_FILE)) {
    masterKey = Buffer.from(fs.readFileSync(SECRET_FILE, 'utf8').trim(), 'hex');
    return masterKey;
  }
  masterKey = crypto.randomBytes(32);
  fs.writeFileSync(SECRET_FILE, masterKey.toString('hex'), { mode: 0o600 });
  console.warn('[keystore] KEY_SECRET غير مضبوط - اتولد مفتاح تشفير محلي (بيضيع مع اعادة تشغيل السيرفر).');
  return masterKey;
}

function persist() {
  try {
    ensureDir();
    const key = getMasterKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plain = Buffer.from(JSON.stringify(state), 'utf8');
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
    const payload = {
      v: 1,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: enc.toString('base64')
    };
    fs.writeFileSync(STORE, JSON.stringify(payload), { mode: 0o600 });
    return true;
  } catch (e) {
    console.warn('[keystore] تعذر الحفظ على القرص:', e.message);
    return false;
  }
}

function load() {
  try {
    if (!fs.existsSync(STORE)) return;
    const payload = JSON.parse(fs.readFileSync(STORE, 'utf8'));
    const key = getMasterKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]);
    state = JSON.parse(plain.toString('utf8'));
    if (!state.providers) state.providers = {};
  } catch (e) {
    console.warn('[keystore] تعذر قراءة المخزن:', e.message);
    state = { providers: {} };
  }
}

function mask(secret) {
  const s = String(secret || '');
  if (s.length <= 8) return '••••';
  return s.slice(0, 4) + '••••' + s.slice(-4);
}

function listPublic() {
  const out = {};
  for (const [provider, keys] of Object.entries(state.providers || {})) {
    out[provider] = (keys || []).map((k) => ({
      id: k.id,
      label: k.label,
      hint: mask(k.secret),
      createdAt: k.createdAt,
      cooldownUntil: k.cooldownUntil || null,
      lastError: k.lastError || null
    }));
  }
  return out;
}

function addKey(provider, label, secret) {
  if (!provider || !secret) throw new Error('provider_and_secret_required');
  if (!state.providers[provider]) state.providers[provider] = [];
  const key = {
    id: crypto.randomBytes(6).toString('hex'),
    label: String(label || 'مفتاح').slice(0, 60),
    secret: String(secret).trim(),
    createdAt: new Date().toISOString(),
    cooldownUntil: null,
    lastError: null
  };
  state.providers[provider].push(key);
  persist();
  return { id: key.id, label: key.label, hint: mask(key.secret) };
}

function removeKey(id) {
  let removed = false;
  for (const provider of Object.keys(state.providers || {})) {
    const before = state.providers[provider].length;
    state.providers[provider] = state.providers[provider].filter((k) => k.id !== id);
    if (state.providers[provider].length !== before) removed = true;
  }
  if (removed) persist();
  return removed;
}

function pool(provider) {
  const now = Date.now();
  return (state.providers[provider] || []).filter((k) => !k.cooldownUntil || k.cooldownUntil < now);
}

function cooldown(id, ms, message) {
  for (const provider of Object.keys(state.providers || {})) {
    for (const k of state.providers[provider]) {
      if (k.id === id) {
        k.cooldownUntil = Date.now() + (ms || 3600e3);
        k.lastError = String(message || '').slice(0, 200);
        persist();
        return true;
      }
    }
  }
  return false;
}

function exportBlob() {
  try {
    return fs.existsSync(STORE) ? fs.readFileSync(STORE, 'utf8') : null;
  } catch (e) {
    return null;
  }
}

function importBlob(text) {
  try {
    const payload = JSON.parse(String(text));
    if (!payload || payload.v !== 1 || !payload.data) throw new Error('bad_blob');
    ensureDir();
    fs.writeFileSync(STORE, JSON.stringify(payload), { mode: 0o600 });
    load();
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = { load, listPublic, addKey, removeKey, pool, cooldown, exportBlob, importBlob, mask };
