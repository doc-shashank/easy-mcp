'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writePrivateFileAtomic } = require('../storage/atomic-file');

const VALID_TOKEN_RE = /^[A-Za-z0-9._~-]{12,256}$/;
const MAX_SAVED_KEYS = 50;

function createKeyStore({
  easyMcpHome,
  explicitOverride = false,
  initialToken = '',
  registerRedactSecret = () => {}
}) {
  const keysFile = path.join(easyMcpHome, 'keys.json');
  const tokenFile = path.join(easyMcpHome, 'token');

  let token = String(initialToken || '');
  let keyStore = { activeKeyId: null, keys: [] };
  let tokenSource = 'saved'; // 'saved' | 'cli'
  let activeKeyId = null;

  function getPersistentActiveKey() {
    return keyStore.keys.find(k => k.id === keyStore.activeKeyId) || keyStore.keys[0] || null;
  }

  function saveKeyStore() {
    try {
      writePrivateFileAtomic(keysFile, JSON.stringify(keyStore, null, 2) + '\n');
      const active = getPersistentActiveKey();
      if (active && active.token) writePrivateFileAtomic(tokenFile, active.token + '\n');
    } catch {}
  }

  function applyRuntimeToken(nextToken, source, keyId) {
    token = nextToken;
    tokenSource = source;
    activeKeyId = keyId || null;
    registerRedactSecret(nextToken);
  }

  function loadKeyStore(fallbackToken) {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(keysFile, 'utf8')); } catch {}
    const cleaned = [];
    const seenTokens = new Set();
    if (raw && Array.isArray(raw.keys)) {
      for (const item of raw.keys) {
        if (!item || typeof item !== 'object') continue;
        const tok = String(item.token || '').trim();
        if (!VALID_TOKEN_RE.test(tok) || seenTokens.has(tok)) continue;
        seenTokens.add(tok);
        const id = (typeof item.id === 'string' && item.id.trim()) ? item.id.trim() : ('key_' + crypto.randomBytes(6).toString('hex'));
        const name = String(item.name || 'Saved Key').trim().slice(0, 60) || 'Saved Key';
        const createdAt = (typeof item.createdAt === 'string' && item.createdAt) ? item.createdAt : new Date().toISOString();
        cleaned.push({ id, name, token: tok, createdAt });
        if (cleaned.length >= MAX_SAVED_KEYS) break;
      }
    }
    if (!cleaned.length) {
      let initial = VALID_TOKEN_RE.test(String(fallbackToken || '').trim()) ? String(fallbackToken).trim() : '';
      if (!initial) {
        try {
          const fromDisk = fs.readFileSync(tokenFile, 'utf8').trim();
          if (VALID_TOKEN_RE.test(fromDisk)) initial = fromDisk;
        } catch {}
      }
      if (!initial) initial = crypto.randomBytes(24).toString('hex');
      cleaned.push({ id: 'key_default', name: 'Default Token', token: initial, createdAt: new Date().toISOString() });
      keyStore = { activeKeyId: 'key_default', keys: cleaned };
      saveKeyStore();
    } else {
      const requestedActive = raw && typeof raw.activeKeyId === 'string' && cleaned.some(k => k.id === raw.activeKeyId)
        ? raw.activeKeyId
        : cleaned[0].id;
      keyStore = { activeKeyId: requestedActive, keys: cleaned };
    }
    for (const k of keyStore.keys) registerRedactSecret(k.token);
  }

  loadKeyStore(!explicitOverride ? token : '');
  if (explicitOverride && token) {
    applyRuntimeToken(token, 'cli', null);
  } else {
    const k = getPersistentActiveKey();
    if (k) applyRuntimeToken(k.token, 'saved', k.id);
  }

  function rotateMasterToken({ revokeOAuthAndSessions = true, onRevoke = null, onRotated = null } = {}) {
    const fresh = crypto.randomBytes(24).toString('hex');
    const current = getPersistentActiveKey();
    if (current) {
      current.token = fresh;
      current.createdAt = new Date().toISOString();
      keyStore.activeKeyId = current.id;
      saveKeyStore();
      applyRuntimeToken(fresh, 'saved', current.id);
    } else {
      const entry = {
        id: 'key_' + crypto.randomBytes(6).toString('hex'),
        name: 'Default Token',
        token: fresh,
        createdAt: new Date().toISOString()
      };
      keyStore.keys.push(entry);
      keyStore.activeKeyId = entry.id;
      saveKeyStore();
      applyRuntimeToken(fresh, 'saved', entry.id);
    }
    let closedSessions = 0;
    let revokedClients = 0;
    let revokedTokens = 0;
    if (revokeOAuthAndSessions && typeof onRevoke === 'function') {
      const res = onRevoke() || {};
      closedSessions = res.closedSessions || 0;
      revokedClients = res.revokedClients || 0;
      revokedTokens = res.revokedTokens || 0;
    }
    if (typeof onRotated === 'function') onRotated({ closedSessions, revokedClients, revokedTokens });
    console.log(`Security: master token rotated (closed ${closedSessions} session(s), revoked ${revokedClients} OAuth client(s) / ${revokedTokens} token(s))`);
    return { closedSessions, revokedClients, revokedTokens };
  }

  function getTokenMeta() {
    const activeKeyObj = activeKeyId ? keyStore.keys.find(k => k.id === activeKeyId) : null;
    return {
      tokenSource,
      activeKeyId,
      activeKeyName: activeKeyObj ? activeKeyObj.name : null,
      persistentKeyId: keyStore.activeKeyId
    };
  }

  return {
    getToken: () => token,
    isExplicitOverride: () => !!explicitOverride,
    getTokenMeta,
    rotateMasterToken
  };
}

module.exports = {
  VALID_TOKEN_RE,
  MAX_SAVED_KEYS,
  createKeyStore
};
