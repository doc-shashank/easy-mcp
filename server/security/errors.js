'use strict';

const crypto = require('crypto');

function codedError(code, message, extra = null) {
  const err = new Error(message);
  err.code = code;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

class HttpError extends Error {
  constructor(statusCode, message, code = '') {
    super(message);
    this.statusCode = statusCode;
    if (code) this.code = code;
  }
}

class ScopeError extends HttpError {
  constructor(requiredScope, message) {
    super(403, message, 'INSUFFICIENT_SCOPE');
    this.name = 'ScopeError';
    this.requiredScope = requiredScope || 'mcp';
  }
}

function sha256hex(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

module.exports = {
  codedError,
  HttpError,
  ScopeError,
  sha256hex,
  sha256Buf,
  safeEqual
};
