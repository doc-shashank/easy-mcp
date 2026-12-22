'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { decodeHtmlEntities, htmlToReadableText, fetchUrl } = require('../../server/tools/core/web');
const { createTestRegistry } = require('../helpers/workspace');
const { assertRejectsCode, assertWithinBudget, assertNoUnpairedSurrogates } = require('../helpers/assertions');

function makeMockHttpsGet(handler) {
  const calls = [];
  const httpsGet = (url, opts, cb) => {
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    calls.push({ url, opts });

    queueMicrotask(() => {
      const spec = handler(url, opts, req);
      if (!spec) return;
      if (spec.error) {
        req.emit('error', spec.error);
        return;
      }
      if (spec.timeout) {
        req.emit('timeout');
        return;
      }
      const res = new EventEmitter();
      res.statusCode = spec.statusCode ?? 200;
      res.headers = spec.headers || { 'content-type': 'text/html; charset=utf-8' };
      res.resume = () => {};
      res.destroy = () => { res.destroyed = true; };
      cb(res);
      if (Array.isArray(spec.chunks)) {
        for (const ch of spec.chunks) {
          if (res.destroyed) break;
          res.emit('data', Buffer.from(ch));
        }
      } else if (spec.body !== undefined && !res.destroyed) {
        res.emit('data', Buffer.from(spec.body));
      }
      if (!res.destroyed) res.emit('end');
    });

    return req;
  };
  return { httpsGet, calls };
}

describe('HTML entity decoding and readability extraction', () => {
  it('decodes named, decimal, and hex HTML entities safely', () => {
    assert.equal(decodeHtmlEntities('A &amp; B &lt;tag&gt; &quot;q&quot; &#65; &#x42;'), 'A & B <tag> "q" A B');
    assert.equal(decodeHtmlEntities('&unknown; &#99999999;'), '&unknown; &#99999999;');
    // Reject UTF-16 surrogate code points (0xD800..0xDFFF) so no unpaired surrogates are produced
    const surr = decodeHtmlEntities('&#xD800; &#55296; &#xDFFF; &#57343; &#x1F600;');
    assert.equal(surr, '&#xD800; &#55296; &#xDFFF; &#57343; 😀');
    assertNoUnpairedSurrogates(surr, 'decodeHtmlEntities surrogate rejection');
  });

  it('strips scripts, styles, comments, and boilerplate tags while preserving structured lines', () => {
    const html = `
      <!-- hidden comment -->
      <html><head><style>.a{color:red}</style><script>alert(1)</script></head>
      <body><h1>Docs</h1><p>Line &amp; 1<br/>Line 2</p><ul><li>Item A</li><li>Item B</li></ul></body></html>
    `;
    const text = htmlToReadableText(html);
    assert.match(text, /Docs/);
    assert.match(text, /Line & 1\nLine 2/);
    assert.match(text, /Item A/);
    assert.equal(text.includes('alert(1)'), false);
    assert.equal(text.includes('color:red'), false);
    assert.equal(text.includes('hidden comment'), false);
  });
});

describe('fetchUrl SSRF protection, DNS pinning, redirects, and caps', () => {
  it('rejects non-HTTPS URLs, malformed URLs, embedded credentials, and literal private/loopback hosts', async () => {
    await assertRejectsCode(() => fetchUrl('http://example.com/'), 'INVALID_URL');
    await assertRejectsCode(() => fetchUrl('https://alice:secret@example.com/'), 'EMBEDDED_CREDENTIALS');
    await assertRejectsCode(() => fetchUrl('https://127.0.0.1/secret'), 'SSRF_BLOCKED');
    await assertRejectsCode(() => fetchUrl('https://localhost/admin'), 'SSRF_BLOCKED');
    await assertRejectsCode(() => fetchUrl('https://169.254.169.254/latest/meta-data'), 'SSRF_BLOCKED');
    await assertRejectsCode(() => fetchUrl('https://[::1]/admin'), 'SSRF_BLOCKED');
    await assertRejectsCode(() => fetchUrl('https://[::ffff:127.0.0.1]/admin'), 'SSRF_BLOCKED');
  });

  it('blocks DNS resolution to private IPs even when mixed with a public IP (DNS rebinding guard)', async () => {
    const { httpsGet, calls } = makeMockHttpsGet(() => ({ body: 'should-never-connect' }));
    await assertRejectsCode(
      () => fetchUrl('https://rebind.example.com/', 0, 500000, 5000, 0, {
        lookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.5', family: 4 }
        ],
        httpsGet
      }),
      'SSRF_BLOCKED'
    );
    assert.equal(calls.length, 0, 'Must never initiate TCP/TLS connection when DNS returns any private IP');
  });

  it('pins the validated DNS addresses into https.get lookup option', async () => {
    const { httpsGet, calls } = makeMockHttpsGet(() => ({
      statusCode: 200,
      headers: { 'content-type': 'text/plain' },
      body: 'hello public'
    }));
    const res = await fetchUrl('https://public.example.com/doc', 0, 500000, 5000, 0, {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      httpsGet
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, 'hello public');
    assert.equal(calls.length, 1);

    // Invoke pinnedLookup directly to verify it returns the validated IP without re-querying DNS
    const pinned = await new Promise((resolve, reject) => {
      calls[0].opts.lookup('public.example.com', { all: true }, (err, addrs) => err ? reject(err) : resolve(addrs));
    });
    assert.deepEqual(pinned, [{ address: '93.184.216.34', family: 4 }]);
  });

  it('blocks redirects to private hosts, redirects with embedded credentials, and >5 redirect hops', async () => {
    const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }];

    const redirPrivate = makeMockHttpsGet(() => ({
      statusCode: 302,
      headers: { location: 'https://169.254.169.254/latest/meta-data' }
    }));
    await assertRejectsCode(
      () => fetchUrl('https://public.example.com/start', 0, 500000, 5000, 0, { lookup: pubLookup, httpsGet: redirPrivate.httpsGet }),
      'SSRF_BLOCKED'
    );

    const redirCreds = makeMockHttpsGet(() => ({
      statusCode: 301,
      headers: { location: 'https://user:pass@other.example.com/secret' }
    }));
    await assertRejectsCode(
      () => fetchUrl('https://public.example.com/start', 0, 500000, 5000, 0, { lookup: pubLookup, httpsGet: redirCreds.httpsGet }),
      'EMBEDDED_CREDENTIALS'
    );

    const redirLoop = makeMockHttpsGet((url) => ({
      statusCode: 302,
      headers: { location: url + 'x' }
    }));
    await assertRejectsCode(
      () => fetchUrl('https://public.example.com/loop', 0, 500000, 5000, 0, { lookup: pubLookup, httpsGet: redirLoop.httpsGet }),
      'REDIRECT_LIMIT'
    );
    assert.equal(redirLoop.calls.length, 6, 'Should stop after 5 redirects (6 total attempts)');
  });

  it('caps downloaded bytes at maxDownloadBytes and enforces request timeouts', async () => {
    const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const huge = makeMockHttpsGet(() => ({
      statusCode: 200,
      headers: { 'content-type': 'text/plain' },
      chunks: ['A'.repeat(300), 'B'.repeat(300), 'C'.repeat(300)]
    }));
    const res = await fetchUrl('https://public.example.com/big', 0, 400, 5000, 0, {
      lookup: pubLookup,
      httpsGet: huge.httpsGet
    });
    assert.equal(res.body.length, 400);
    assert.equal(res.body, 'A'.repeat(300) + 'B'.repeat(100));

    const timedOut = makeMockHttpsGet(() => ({ timeout: true }));
    await assertRejectsCode(
      () => fetchUrl('https://public.example.com/slow', 0, 500000, 5000, 0, { lookup: pubLookup, httpsGet: timedOut.httpsGet }),
      'FETCH_TIMEOUT'
    );
  });

  it('fetch_url tool enforces max_chars validation, HTML vs raw extraction, strict truncation budget, and 4xx/5xx isError', async (t) => {
    const htmlBody = `<html><body><h1>Title</h1><p>${'😀'.repeat(1200)}</p><script>bad()</script></body></html>`;
    let nextResp = {
      statusCode: 200,
      contentType: 'text/html',
      finalUrl: 'https://docs.example.com/page',
      body: htmlBody
    };
    const { registry } = createTestRegistry(t, {
      fetchUrl: async () => nextResp
    });

    // max_chars bounds validation
    await assert.rejects(() => registry.callTool('fetch_url', { url: 'https://docs.example.com/page', max_chars: 100 }), /between 500 and 100000/);
    await assert.rejects(() => registry.callTool('fetch_url', { url: 'https://docs.example.com/page', max_chars: 1000.5 }), /integer/);

    // HTML extraction + strict truncation budget + surrogate safety
    const extracted = await registry.callToolDetailed('fetch_url', {
      url: 'https://docs.example.com/page',
      max_chars: 600
    });
    assert.equal(extracted.isError, false);
    assertWithinBudget(extracted.text, 600, 'fetch_url extracted');
    assertNoUnpairedSurrogates(extracted.text, 'fetch_url extracted');
    assert.match(extracted.text, /extracted text/);
    assert.match(extracted.text, /\[output truncated at 600/);
    assert.equal(extracted.text.includes('bad()'), false);

    // raw: true preserves raw HTML tags within budget
    const rawRes = await registry.callToolDetailed('fetch_url', {
      url: 'https://docs.example.com/page',
      max_chars: 600,
      raw: true
    });
    assert.equal(rawRes.isError, false);
    assertWithinBudget(rawRes.text, 600, 'fetch_url raw');
    assert.match(rawRes.text, /<html><body>/);

    // HTTP >= 400 sets isError: true
    nextResp = {
      statusCode: 404,
      contentType: 'text/plain',
      finalUrl: 'https://docs.example.com/missing',
      body: 'Not Found'
    };
    const errRes = await registry.callToolDetailed('fetch_url', { url: 'https://docs.example.com/missing' });
    assert.equal(errRes.isError, true);
    assert.match(errRes.error, /HTTP 404/);
    assert.match(errRes.text, /Not Found/);
  });
});
