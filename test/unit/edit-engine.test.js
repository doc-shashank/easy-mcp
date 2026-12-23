'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  countLineDiff,
  findClosestRegion,
  applyFileEditBatch,
  formatUnifiedDiffPreview
} = require('../../server/tools/shared/edit-engine');
const { assertThrowsCode } = require('../helpers/assertions');

const makeLines = (n, eol = '\n') => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join(eol) + eol;

describe('countLineDiff', () => {
  it('computes net additions and removals for identical, mixed, pure-add, and pure-delete text', () => {
    assert.deepEqual(countLineDiff('a\nb\nc', 'a\nb\nc'), { addedLines: 0, removedLines: 0 });
    assert.deepEqual(countLineDiff('line1\nline2\nline3', 'line1\nchanged\nline3\nadded'), { addedLines: 2, removedLines: 1 });
    assert.deepEqual(countLineDiff('', 'one\ntwo'), { addedLines: 2, removedLines: 0 });
    assert.deepEqual(countLineDiff('one\ntwo', ''), { addedLines: 0, removedLines: 2 });
  });
});

describe('findClosestRegion', () => {
  it('prefers rare identifier lines over boilerplate and returns null on zero meaningful overlap', () => {
    const lines = [];
    for (let i = 0; i < 40; i++) {
      lines.push('const value = true;', '{', '  return;', '}');
    }
    lines.push('function computeUniqueSpectrogramDelta(bins) {', '  return bins.length;', '}');
    const text = lines.join('\n');

    const hit = findClosestRegion(text, 'function computeUniqueSpectrogramDelta(bins) {\n  return 0;\n}');
    assert.ok(hit);
    assert.match(hit.snippet, /computeUniqueSpectrogramDelta/);

    const miss = findClosestRegion(text, '{\n  totallyMissingIdentifierXYZ();\n}');
    assert.equal(miss, null);
  });
});

describe('formatUnifiedDiffPreview', () => {
  it('emits separate multi-hunk blocks for distant edits instead of dumping unchanged middle lines', () => {
    const orig = Array.from({ length: 60 }, (_, i) => `line_${i + 1}`).join('\n');
    const next = orig.replace('line_4', 'LINE_FOUR').replace('line_55', 'LINE_FIFTY_FIVE');
    const diff = formatUnifiedDiffPreview('demo.txt', orig, next, 6000);
    const hunkHeaders = diff.match(/^@@ /gm) || [];
    assert.equal(hunkHeaders.length, 2, 'Expected 2 separate unified diff hunks');
    assert.match(diff, /-line_4\n\+LINE_FOUR/);
    assert.match(diff, /-line_55\n\+LINE_FIFTY_FIVE/);
    assert.equal(diff.includes('-line_25'), false, 'Unchanged interior lines must not appear as deletions');
  });
});

describe('applyFileEditBatch', () => {
  it('preserves CRLF when Pass 1 replaces a single line with multiline new_text', () => {
    const out = applyFileEditBatch('line1\r\nline2\r\nline3\r\n', [
      { old_text: 'line2', new_text: 'line2a\nline2b' }
    ], 'crlf.txt');
    assert.equal(out.text, 'line1\r\nline2a\r\nline2b\r\nline3\r\n');
  });

  it('throws coded errors for missing old_text, ambiguous match, and empty old_text', () => {
    assertThrowsCode(() => applyFileEditBatch(makeLines(5), [
      { old_text: 'DOES_NOT_EXIST', new_text: 'x' }
    ], 'miss.txt'), 'EDIT_NOT_FOUND');

    assertThrowsCode(() => applyFileEditBatch(makeLines(5), [
      { old_text: '', new_text: 'x' }
    ], 'empty.txt'), 'VALIDATION_ERROR');
  });

  it('includes 3-line disambiguation snippets on multi-match errors with EDIT_AMBIGUOUS code', () => {
    const src = [
      'function alpha() {',
      '  return target();',
      '}',
      'function beta() {',
      '  return target();',
      '}',
      'function gamma() {',
      '  return target();',
      '}'
    ].join('\n') + '\n';
    assertThrowsCode(
      () => applyFileEditBatch(src, [{ old_text: '  return target();', new_text: '  return 0;' }], 'dup.js'),
      'EDIT_AMBIGUOUS',
      /matched 3 times[\s\S]*Match 1 \(line 2\):[\s\S]*function alpha\(\)[\s\S]*Match 2 \(line 5\):[\s\S]*function beta\(\)[\s\S]*Match 3 \(line 8\):/
    );
  });

  it('shifts symbol-scoped error line numbers directly via lineOffset without corrupting code comments', () => {
    const src = [
      'function first() {',
      '  return 1;',
      '}',
      '',
      'function second() {',
      '  // line 5 comment stays untouched',
      '  return computeValue(x);',
      '}'
    ].join('\n') + '\n';
    assertThrowsCode(
      () => applyFileEditBatch(src, [{ symbol: 'second', old_text: 'function second() {\n  return computeValue(MISSING);', new_text: 'return 2;' }], 'sym.js', { filePath: 'sym.js' }),
      'EDIT_NOT_FOUND',
      /lines 5–8[\s\S]*\/\/ line 5 comment stays untouched/
    );
  });

  it('uses majority-EOL detection so a stray CRLF does not flip an LF file to CRLF', () => {
    const mostlyLf = 'line 1\r\nline 2\nline 3\nline 4\nline 5\nline 6\n';
    const res = applyFileEditBatch(mostlyLf, [
      { old_text: 'line 4\nline 5', new_text: 'LINE 4\nLINE 5' }
    ], 'mixed.txt');
    assert.equal(res.text.includes('LINE 4\nLINE 5'), true);
    assert.equal(res.text.includes('LINE 4\r\nLINE 5'), false);
  });

  it('aggregates up to 5 EDIT_NOT_FOUND mismatches in a multi-edit old_text batch', () => {
    const src = 'a\nb\nc\nd\n';
    assertThrowsCode(() => applyFileEditBatch(src, [
      { old_text: 'MISSING_1', new_text: 'x' },
      { old_text: 'b', new_text: 'B' },
      { old_text: 'MISSING_2', new_text: 'y' },
      { old_text: 'MISSING_3', new_text: 'z' }
    ], 'agg.txt'), 'EDIT_NOT_FOUND', /Multiple edits failed.*Edit #1:.*Edit #3:.*Edit #4:/s);
  });

  it('handles trailing-newline old_text accurately in Pass 3 and refuses to match EOF without newline', () => {
    const wsSrc = 'alpha   \nbeta\ngamma\n';
    const p3Repl = applyFileEditBatch(wsSrc, [{ old_text: 'alpha\n', new_text: 'ALPHA\n' }], 'p3.txt');
    assert.equal(p3Repl.applied[0].mode, 'trailing-ws-trimmed');
    assert.equal(p3Repl.text, 'ALPHA\nbeta\ngamma\n');

    const p3Del = applyFileEditBatch(wsSrc, [{ old_text: 'alpha\n', new_text: '' }], 'p3.txt');
    assert.equal(p3Del.applied[0].mode, 'trailing-ws-trimmed');
    assert.equal(p3Del.text, 'beta\ngamma\n');

    const p3Join = applyFileEditBatch(wsSrc, [{ old_text: 'alpha\n', new_text: 'ALPHA_' }], 'p3.txt');
    assert.equal(p3Join.applied[0].mode, 'trailing-ws-trimmed');
    assert.equal(p3Join.text, 'ALPHA_beta\ngamma\n');

    // EOF line without trailing \n must NOT match old_text ending in \n
    assertThrowsCode(
      () => applyFileEditBatch('first\nlast   ', [{ old_text: 'last\n', new_text: 'LAST\n' }], 'eof.txt'),
      'EDIT_NOT_FOUND'
    );
  });
});
