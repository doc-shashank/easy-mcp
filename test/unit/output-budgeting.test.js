'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  sliceCommandOutput,
  clampDetachAfterMs,
  MIN_DETACH_AFTER_MS,
  MAX_DETACH_AFTER_MS,
  DEFAULT_DETACH_AFTER_MS
} = require('../../server/tools');
const { redactProjectRoot } = require('../../server/tools/shared/output');
const { createTempDir } = require('../helpers/workspace');
const { assertNoUnpairedSurrogates, assertWithinBudget, assertNoHostPathLeak } = require('../helpers/assertions');

describe('output budgeting and redaction helpers', () => {
  it('sliceCommandOutput strictly obeys caps with diagnostics and never splits UTF-16 surrogates', () => {
    const diagBody = Array.from({ length: 120 }, (_, i) => `src/app.ts(${i}): error TS2345: Argument mismatch ${'😀'.repeat(20)}`).join('\n');
    const full = 'START\n' + diagBody + '\nEND';

    for (const cap of [2000, 4000, 5000, 16000]) {
      const out = sliceCommandOutput(full, cap);
      assertWithinBudget(out, cap, `sliceCommandOutput(cap=${cap})`);
      assert.match(out, /error TS2345/);
      assertNoUnpairedSurrogates(out, `sliceCommandOutput(cap=${cap})`);
    }
  });

  it('sliceCommandOutput extracts middle compiler/test error lines from large build logs', () => {
    const head = Array.from({ length: 120 }, (_, i) => `Build step ${i}: compiling normal file_${i}.cs...`).join('\n');
    const mid = '\nsrc/Parser.cs(42,10): error CS1002: ; expected\nsrc/App.ts(10,5): error TS2322: Type string is not assignable.\n';
    const tail = Array.from({ length: 300 }, (_, i) => `Tail summary line ${i}: copying output artifact_${i}.dll...`).join('\n');
    const out = sliceCommandOutput(head + mid + tail, 16000);
    assertWithinBudget(out, 16000);
    assert.match(out, /error CS1002/);
    assert.match(out, /error TS2322/);
  });

  it('clampDetachAfterMs enforces default, minimum, and maximum bounds', () => {
    assert.equal(DEFAULT_DETACH_AFTER_MS, 20000);
    assert.equal(clampDetachAfterMs(undefined), DEFAULT_DETACH_AFTER_MS);
    assert.equal(clampDetachAfterMs(0), DEFAULT_DETACH_AFTER_MS);
    assert.equal(clampDetachAfterMs(-5), DEFAULT_DETACH_AFTER_MS);
    assert.equal(clampDetachAfterMs(50), MIN_DETACH_AFTER_MS);
    assert.equal(clampDetachAfterMs(600000), MAX_DETACH_AFTER_MS);
    assert.equal(clampDetachAfterMs(5000), 5000);
  });

  it('redactProjectRoot redacts both primary and mounted extra root host paths to @alias', (t) => {
    const base = createTempDir(t, 'emcp-redact-');
    const primary = path.join(base, 'primary');
    const extra = path.join(base, 'extra');
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(extra, { recursive: true });
    const extraCanon = fs.realpathSync(extra);

    const leaked = `Failed reading ${path.join(extraCanon, 'sub', 'file.txt')} and ${extra}`;
    const redacted = redactProjectRoot(leaked, primary, primary, [
      { alias: 'live', path: extra, canonicalPath: extraCanon }
    ]);
    assertNoHostPathLeak(redacted, [extra, extraCanon]);
    assert.match(redacted, /@live\/sub[\\/]file\.txt/);
    assert.match(redacted, /and @live$/);
  });

  it('sliceCommandOutput clips >400-char diagnostic lines without splitting UTF-16 surrogate pairs', () => {
    const head = Array.from({ length: 120 }, (_, i) => `head line ${i} ${'a'.repeat(40)}`).join('\n');
    // Place an emoji straddling index 399..400 in the diagnostic line
    const diagPrefix = 'src/a.ts(1): error TS2345: ';
    const padLen = 399 - diagPrefix.length;
    const midDiag = `\n${diagPrefix}${'x'.repeat(padLen)}😀trailing\n`;
    const tail = Array.from({ length: 200 }, (_, i) => `tail line ${i} ${'b'.repeat(40)}`).join('\n');
    const out = sliceCommandOutput(head + midDiag + tail, 8000);
    assertWithinBudget(out, 8000);
    assert.match(out, /error TS2345/);
    assertNoUnpairedSurrogates(out, 'sliceCommandOutput 400-char diagnostic line');
  });
});
