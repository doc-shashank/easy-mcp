'use strict';

const https = require('https');
const net = require('net');
const dns = require('dns');
const { isPrivateHost, codedError } = require('../../security');
const { safePrefix } = require('../shared/output');

function decodeHtmlEntities(str) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', copy: '©' };
  return String(str).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    const low = code.toLowerCase();
    if (named[low] !== undefined) return named[low];
    if (low.startsWith('#x')) {
      const n = parseInt(low.slice(2), 16);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff && !(n >= 0xD800 && n <= 0xDFFF) ? String.fromCodePoint(n) : m;
    }
    if (low.startsWith('#')) {
      const n = parseInt(low.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff && !(n >= 0xD800 && n <= 0xDFFF) ? String.fromCodePoint(n) : m;
    }
    return m;
  });
}

function htmlToReadableText(html) {
  let s = String(html ?? '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|svg|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|nav|main|aside|blockquote|pre|dt|dd|table)>/gi, '\n');
  s = s.replace(/<(li|h[1-6]|p|div|tr)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeHtmlEntities(s);
  const lines = s.split(/\r?\n/).map(l => l.replace(/[ \t]+/g, ' ').trim());
  const out = [];
  let blankRun = 0;
  for (const l of lines) {
    if (!l) {
      blankRun++;
      if (blankRun <= 2) out.push('');
    } else {
      blankRun = 0;
      out.push(l);
    }
  }
  return out.join('\n').trim();
}

function fetchUrl(url, hops = 0, maxDownloadBytes = 500000, totalTimeoutMs = 30000, deadlineMs = 0, ioDeps = {}) {
  const lookupFn = ioDeps.lookup || dns.promises.lookup;
  const httpsGetFn = ioDeps.httpsGet || https.get;
  const nowFn = ioDeps.now || Date.now;
  return new Promise((resolve, reject) => {
    if (!/^https:\/\//.test(url)) return reject(codedError('INVALID_URL', 'Only https:// URLs are allowed'));
    let parsedUrl;
    try { parsedUrl = new URL(url); } catch { return reject(codedError('INVALID_URL', 'Invalid URL')); }
    if (parsedUrl.username || parsedUrl.password) {
      return reject(codedError('EMBEDDED_CREDENTIALS', 'Blocked: URLs with embedded credentials (username/password) are not allowed'));
    }
    const cleanUrl = parsedUrl.toString();
    const host = parsedUrl.hostname.replace(/^\[|\]$/g, '');
    if (isPrivateHost(host)) return reject(codedError('SSRF_BLOCKED', 'Blocked: private/loopback addresses are not allowed'));
    if (hops > 5) return reject(codedError('REDIRECT_LIMIT', 'Too many redirects (limit 5)'));

    const effectiveDeadline = deadlineMs || (nowFn() + totalTimeoutMs);
    const remainingMs = effectiveDeadline - nowFn();
    if (remainingMs <= 0) return reject(codedError('FETCH_TIMEOUT', 'Request exceeded total timeout'));

    let settled = false;
    let activeReq = null;
    const totalTimer = setTimeout(() => {
      try { activeReq?.destroy(); } catch {}
      finish(codedError('FETCH_TIMEOUT', 'Request exceeded total timeout'));
    }, remainingMs);
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      if (err) reject(err);
      else resolve(value);
    };

    const resolveTarget = net.isIP(host)
      ? Promise.resolve([{ address: host, family: net.isIP(host) }])
      : lookupFn(host, { all: true });

    resolveTarget.then(addrs => {
      if (settled) return;
      if (!addrs || !addrs.length) return finish(codedError('DNS_LOOKUP_FAILED', 'DNS lookup returned no addresses'));
      if (addrs.some(a => isPrivateHost(a.address))) {
        return finish(codedError('SSRF_BLOCKED', 'Blocked: host resolves to a private/loopback address'));
      }
      const validatedAddrs = addrs.map(a => ({ address: a.address, family: a.family }));
      const pinnedLookup = (_hostname, options, cb) => {
        if (typeof options === 'function') return options(null, validatedAddrs[0].address, validatedAddrs[0].family);
        if (options && options.all) return cb(null, validatedAddrs);
        return cb(null, validatedAddrs[0].address, validatedAddrs[0].family);
      };
      const req = httpsGetFn(cleanUrl, {
        headers: { 'User-Agent': 'easy-mcp' },
        timeout: Math.min(20000, Math.max(1, effectiveDeadline - nowFn())),
        lookup: pinnedLookup,
        autoSelectFamily: true
      }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          let nextUrlObj;
          try { nextUrlObj = new URL(res.headers.location, cleanUrl); }
          catch { return finish(codedError('INVALID_URL', 'Invalid redirect URL')); }
          if (nextUrlObj.username || nextUrlObj.password) {
            return finish(codedError('EMBEDDED_CREDENTIALS', 'Blocked: redirect target contains embedded credentials'));
          }
          clearTimeout(totalTimer);
          return fetchUrl(nextUrlObj.toString(), hops + 1, maxDownloadBytes, totalTimeoutMs, effectiveDeadline, ioDeps).then(v => finish(null, v), e => finish(e));
        }
        const statusCode = res.statusCode || 0;
        const contentType = String(res.headers['content-type'] || '').split(';')[0].trim();
        const chunks = [];
        let totalBytes = 0;
        res.on('data', d => {
          const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
          const remaining = maxDownloadBytes - totalBytes;
          if (remaining <= 0) return;
          if (buf.length >= remaining) {
            chunks.push(buf.subarray(0, remaining));
            totalBytes += remaining;
            res.destroy();
            finish(null, { statusCode, contentType, finalUrl: cleanUrl, body: Buffer.concat(chunks, totalBytes).toString('utf8') });
            return;
          }
          chunks.push(buf);
          totalBytes += buf.length;
        });
        res.on('end', () => finish(null, { statusCode, contentType, finalUrl: cleanUrl, body: Buffer.concat(chunks, totalBytes).toString('utf8') }));
        res.on('error', err => finish(err));
      });
      activeReq = req;
      req.on('timeout', () => { req.destroy(); finish(codedError('FETCH_TIMEOUT', 'Request timed out')); });
      req.on('error', err => finish(err));
    }).catch(err => finish(codedError('DNS_LOOKUP_FAILED', `DNS lookup failed: ${err.message}`)));
  });
}

const tools = [
    {
      name: 'fetch_url',

      friendlyName: "Fetch URL",

      summary: "Fetch a public HTTPS URL and extract readable text or raw content.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":true},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const raw = String(m.url || a.url || '');
      let disp = raw;
      try { const u = new URL(raw); disp = u.host + (u.pathname === '/' ? '' : u.pathname); } catch {}
      return `Browsed ${disp.slice(0, 90)}`;

      },
      category: 'Web',
      description: 'Fetch an https URL (documentation, API reference) and return readable text (HTML boilerplate stripped automatically unless raw:true). Default max_chars is 25,000 (up to 100,000).',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', minLength: 1, description: 'Public https:// URL to fetch (private/loopback hosts blocked).' },
          max_chars: { type: 'number', description: 'Optional max characters to return (integer 500–100000, default 25000).' },
          raw: { type: 'boolean', description: 'Return raw response body instead of stripping HTML boilerplate.' }
        },
        required: ['url']
      },
      async run({ url, max_chars, raw }, _ctx, deps) {
        if (!String(url).trim()) throw new Error('url must be a non-empty string');
        if (max_chars !== undefined && (!Number.isInteger(max_chars) || max_chars < 500 || max_chars > 100000)) {
          throw new Error('max_chars must be an integer between 500 and 100000');
        }
        const cap = max_chars !== undefined ? max_chars : 25000;
        const fetchFn = (deps && typeof deps.fetchUrl === 'function') ? deps.fetchUrl : fetchUrl;
        const res = await fetchFn(url, 0, 500000);
        const isHtml = /text\/html|application\/xhtml/i.test(res.contentType || '');
        let text = (!raw && isHtml) ? htmlToReadableText(res.body) : res.body;
        const header = `URL: ${res.finalUrl} (HTTP ${res.statusCode}, ${res.contentType || 'unknown'}${isHtml && !raw ? ', extracted text' : ''})`;
        const totalChars = text.length;
        const bodyBudget = Math.max(0, cap - header.length - 2);
        let note = '';
        if (totalChars > bodyBudget) {
          note = `\n\n[output truncated at ${cap.toLocaleString('en-US')} of ${totalChars.toLocaleString('en-US')} chars — pass max_chars up to 100000${isHtml && !raw ? ' or raw:true' : ''} if needed]`;
          const avail = Math.max(0, bodyBudget - note.length);
          text = safePrefix(text, avail);
          if (header.length + 2 + text.length + note.length > cap) {
            note = safePrefix(note, Math.max(0, cap - header.length - 2 - text.length));
          }
        }
        const isHttpErr = res.statusCode >= 400;
        return {
          text: `${header}\n\n${text}${note}`,
          meta: { url: res.finalUrl, statusCode: res.statusCode, contentType: res.contentType },
          isError: isHttpErr,
          error: isHttpErr ? `HTTP ${res.statusCode}: ${res.finalUrl}` : ''
        };
      }
    },
];

module.exports = {
  tools,
  decodeHtmlEntities,
  htmlToReadableText,
  fetchUrl
};
