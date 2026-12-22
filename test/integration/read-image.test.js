'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createToolRegistry } = require('../../server/tools');
const { createPathGuard } = require('../../server/security');
const { createSnapshotStore } = require('../../server/snapshots');

// Minimal valid 1x1 red PNG
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_BUF = Buffer.from(TINY_PNG_BASE64, 'base64');

// Minimal valid 2x3 GIF89a header + trailer
const TINY_GIF_BUF = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
  0x02, 0x00, 0x03, 0x00,             // width=2, height=3
  0x00, 0x00, 0x00, 0x3B
]);

// Minimal valid 4x5 BMP header (26 bytes)
const TINY_BMP_BUF = Buffer.alloc(26);
TINY_BMP_BUF[0] = 0x42; // B
TINY_BMP_BUF[1] = 0x4D; // M
TINY_BMP_BUF.writeInt32LE(4, 18); // width=4
TINY_BMP_BUF.writeInt32LE(5, 22); // height=5

// Minimal valid JPEG with SOF0 marker (width=16, height=8)
const TINY_JPEG_BUF = Buffer.from([
  0xFF, 0xD8,             // SOI
  0xFF, 0xC0,             // SOF0
  0x00, 0x0B,             // length=11
  0x08,                   // precision=8
  0x00, 0x08,             // height=8
  0x00, 0x10,             // width=16
  0x01, 0x01, 0x11, 0x00, // 1 component
  0xFF, 0xD9              // EOI
]);

// Minimal valid WebP VP8X header (width=32, height=24)
const TINY_WEBP_BUF = Buffer.alloc(30);
TINY_WEBP_BUF.write('RIFF', 0, 'ascii');
TINY_WEBP_BUF.writeUInt32LE(22, 4);
TINY_WEBP_BUF.write('WEBP', 8, 'ascii');
TINY_WEBP_BUF.write('VP8X', 12, 'ascii');
TINY_WEBP_BUF.writeUInt32LE(10, 16);
TINY_WEBP_BUF[24] = 31; // width - 1 = 31 => 32
TINY_WEBP_BUF[27] = 23; // height - 1 = 23 => 24

function makeRegistry(root, completedCalls = []) {
  const pathGuard = createPathGuard({
    getProjectRoot: () => root,
    isSkipJail: () => false,
    isDisableShell: () => true,
    isProtectSecrets: () => true
  });
  const snapshots = createSnapshotStore({ getProjectRoot: () => root, pathGuard, maxEntries: 10 });
  let seq = 0;
  return createToolRegistry({
    pathGuard,
    snapshots,
    getProjectRoot: () => root,
    setProjectAsync: async () => {},
    isReadOnly: () => true, // read_image must work even in Read-Only mode
    isDisableShell: () => true,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({}),
    onCallStarted: () => {},
    onCallCompleted: (tool, ok, ms, details) => completedCalls.push({ tool, ok, ms, details }),
    onJobsChanged: () => {},
    nextCallId: () => `call-${++seq}`
  });
}

test('read_image returns standard MCP ImageContent with exact base64 bytes and parsed dimensions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-img-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'pixel.png'), TINY_PNG_BUF);
    fs.writeFileSync(path.join(tmpDir, 'sample.jpg'), TINY_JPEG_BUF);
    fs.writeFileSync(path.join(tmpDir, 'anim.gif'), TINY_GIF_BUF);
    fs.writeFileSync(path.join(tmpDir, 'bitmap.bmp'), TINY_BMP_BUF);
    fs.writeFileSync(path.join(tmpDir, 'modern.webp'), TINY_WEBP_BUF);

    const completed = [];
    const registry = makeRegistry(tmpDir, completed);

    // PNG
    const pngRes = await registry.callToolDetailed('read_image', { path: 'pixel.png' });
    assert.equal(pngRes.isError, false);
    assert.ok(Array.isArray(pngRes.content));
    assert.equal(pngRes.content.length, 2);
    assert.deepEqual(pngRes.content[0], {
      type: 'image',
      data: TINY_PNG_BASE64,
      mimeType: 'image/png'
    });
    assert.equal(pngRes.content[1].type, 'text');
    assert.match(pngRes.content[1].text, /image\/png, 1x1/);
    assert.equal(pngRes.meta.width, 1);
    assert.equal(pngRes.meta.height, 1);
    assert.equal(pngRes.meta.bytes, TINY_PNG_BUF.length);
    // Activity log must store compact summary text, not raw base64
    assert.equal(completed[0].details.result, pngRes.text);
    assert.ok(!completed[0].details.result.includes(TINY_PNG_BASE64));

    // JPEG
    const jpgRes = await registry.callToolDetailed('read_image', { path: 'sample.jpg' });
    assert.equal(jpgRes.content[0].mimeType, 'image/jpeg');
    assert.equal(jpgRes.meta.width, 16);
    assert.equal(jpgRes.meta.height, 8);

    // GIF
    const gifRes = await registry.callToolDetailed('read_image', { path: 'anim.gif' });
    assert.equal(gifRes.content[0].mimeType, 'image/gif');
    assert.equal(gifRes.meta.width, 2);
    assert.equal(gifRes.meta.height, 3);

    // BMP
    const bmpRes = await registry.callToolDetailed('read_image', { path: 'bitmap.bmp' });
    assert.equal(bmpRes.content[0].mimeType, 'image/bmp');
    assert.equal(bmpRes.meta.width, 4);
    assert.equal(bmpRes.meta.height, 5);

    // WebP
    const webpRes = await registry.callToolDetailed('read_image', { path: 'modern.webp' });
    assert.equal(webpRes.content[0].mimeType, 'image/webp');
    assert.equal(webpRes.meta.width, 32);
    assert.equal(webpRes.meta.height, 24);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('read_image rejects non-images, empty files, directories, and path traversal', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-img-err-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'notes.txt'), 'not an image at all', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'empty.png'), Buffer.alloc(0));
    fs.mkdirSync(path.join(tmpDir, 'subdir'));

    const registry = makeRegistry(tmpDir);

    await assert.rejects(
      () => registry.callToolDetailed('read_image', { path: 'notes.txt' }),
      /Unsupported or invalid image format/
    );
    await assert.rejects(
      () => registry.callToolDetailed('read_image', { path: 'empty.png' }),
      /Image file is empty/
    );
    await assert.rejects(
      () => registry.callToolDetailed('read_image', { path: 'subdir' }),
      /directory/i
    );
    await assert.rejects(
      () => registry.callToolDetailed('read_image', { path: '../outside.png' }),
      /outside|escapes|project/i
    );
    await assert.rejects(
      () => registry.callToolDetailed('read_image', { path: 'missing.png' }),
      /Not found/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('read_image with as_text_base64 returns compact text payload with BASE64_START..BASE64_END and keeps activity log small', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-img-b64-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'pixel.png'), TINY_PNG_BUF);
    const completed = [];
    const registry = makeRegistry(tmpDir, completed);

    const res = await registry.callToolDetailed('read_image', {
      path: 'pixel.png',
      as_text_base64: true,
      max_width: 480,
      quality: 60
    });
    assert.equal(res.isError, false);
    assert.ok(Array.isArray(res.content) && res.content.length === 1);
    assert.equal(res.content[0].type, 'text');
    const txt = res.content[0].text;
    assert.match(txt, /MIME: image\/(webp|png)/);
    const m = txt.match(/BASE64_START\n([A-Za-z0-9+/=]+)\nBASE64_END/);
    assert.ok(m && m[1].length > 10, 'expected valid base64 block between markers');
    const decoded = Buffer.from(m[1], 'base64');
    assert.ok(decoded.length > 0);
    // Activity log must stay compact and never store the base64 payload
    assert.equal(completed[0].details.result, res.text);
    assert.ok(!completed[0].details.result.includes('BASE64_START'));
    assert.equal(res.meta.cached, false);
    assert.equal(typeof res.meta.encodeMs, 'number');

    // Second identical call should hit the in-memory LRU cache
    const res2 = await registry.callToolDetailed('read_image', {
      path: 'pixel.png',
      as_text_base64: true,
      max_width: 480,
      quality: 60
    });
    assert.equal(res2.meta.cached, true);
    assert.equal(res2.meta.encodeMs, 0);
    assert.match(res2.text, /cached/);

    // Invalid crop values must be rejected cleanly
    await assert.rejects(
      () => registry.callToolDetailed('read_image', { path: 'pixel.png', as_text_base64: true, crop: [1.5, 0, 0.5, 0.5] }),
      /crop/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('read_image with paths stitches 2-4 images into a labeled contact-sheet grid', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-img-grid-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'a.png'), TINY_PNG_BUF);
    fs.writeFileSync(path.join(tmpDir, 'b.png'), TINY_PNG_BUF);
    fs.writeFileSync(path.join(tmpDir, 'c.png'), TINY_PNG_BUF);
    const registry = makeRegistry(tmpDir);

    const gridRes = await registry.callToolDetailed('read_image', {
      paths: ['a.png', 'b.png', 'c.png'],
      as_text_base64: true
    });
    assert.equal(gridRes.isError, false);
    assert.equal(gridRes.meta.grid, true);
    assert.equal(gridRes.meta.paths.length, 3);
    assert.equal(gridRes.meta.mimeType, 'image/webp');
    assert.match(gridRes.content[0].text, /BASE64_START\n[A-Za-z0-9+/=]+\nBASE64_END/);

    // Second identical grid call hits cache
    const gridRes2 = await registry.callToolDetailed('read_image', {
      paths: ['a.png', 'b.png', 'c.png'],
      as_text_base64: true
    });
    assert.equal(gridRes2.meta.cached, true);

    // Mutually exclusive path & paths must reject
    await assert.rejects(
      () => registry.callToolDetailed('read_image', { path: 'a.png', paths: ['a.png', 'b.png'] }),
      /not both/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
