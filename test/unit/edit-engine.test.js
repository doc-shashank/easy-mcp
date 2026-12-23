'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  countLineDiff,
  findClosestRegion,
  applyFileEditBatch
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
  it('finds the closest non-boilerplate region and returns null on zero overlap', () => {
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

  it('uses majority-EOL detection so a stray CRLF does not flip an LF file to CRLF', () => {
    const mostlyLf = 'line 1\r\nline 2\nline 3\nline 4\nline 5\nline 6\n';
    const res = applyFileEditBatch(mostlyLf, [
      { old_text: 'line 4\nline 5', new_text: 'LINE 4\nLINE 5' }
    ], 'mixed.txt');
    assert.equal(res.text.includes('LINE 4\nLINE 5'), true);
    assert.equal(res.text.includes('LINE 4\r\nLINE 5'), false);
  });

  it('fails fast on the first EDIT_NOT_FOUND mismatch in a multi-edit batch', () => {
    const src = 'a\nb\nc\nd\n';
    assertThrowsCode(() => applyFileEditBatch(src, [
      { old_text: 'MISSING_1', new_text: 'x' },
      { old_text: 'b', new_text: 'B' }
    ], 'agg.txt'), 'EDIT_NOT_FOUND', /Edit #1: old_text not found/);
  });
});
