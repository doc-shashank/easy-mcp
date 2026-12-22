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

describe('applyFileEditBatch', () => {
  it('preserves CRLF when Pass 1 replaces a single line with multiline new_text', () => {
    const out = applyFileEditBatch('line1\r\nline2\r\nline3\r\n', [
      { old_text: 'line2', new_text: 'line2a\nline2b' }
    ], 'crlf.txt');
    assert.equal(out.text, 'line1\r\nline2a\r\nline2b\r\nline3\r\n');
  });

  it('supports Pass 4 uniform indentation delta including mixed tabs and spaces', () => {
    const src = 'function demo() {\n    const a = 1;\n    const b = 2;\n    return a + b;\n}\n';
    const res = applyFileEditBatch(src, [
      { old_text: '  const a = 1;\n  const b = 2;', new_text: '  const a = 10;\n  const b = 20;' }
    ], 'indent.js');
    assert.equal(res.applied[0].mode, 'indent-adjusted');
    assert.match(res.text, /    const a = 10;\n    const b = 20;/);

    const mixedSrc = 'function m() {\n  \tconst x = 1;\n  \tconst y = 2;\n}\n';
    const addPrefix = applyFileEditBatch(mixedSrc, [
      { old_text: '\tconst x = 1;\n\tconst y = 2;', new_text: '\tconst x = 11;\n\tconst y = 22;' }
    ], 'mixed.js');
    assert.equal(addPrefix.applied[0].mode, 'indent-adjusted');
    assert.match(addPrefix.text, /  \tconst x = 11;\n  \tconst y = 22;/);

    const remPrefix = applyFileEditBatch(addPrefix.text, [
      { old_text: '    \tconst x = 11;\n    \tconst y = 22;', new_text: '    \tconst x = 111;\n    \tconst y = 222;' }
    ], 'mixed.js');
    assert.equal(remPrefix.applied[0].mode, 'indent-adjusted');
    assert.match(remPrefix.text, /  \tconst x = 111;\n  \tconst y = 222;/);
  });

  it('auto-shifts line coordinates across pure line-range, mixed old_text, deletions, replace_all, and out-of-order edits', () => {
    // Pure line-range shift (+2)
    const pure = applyFileEditBatch(makeLines(25), [
      { start_line: 4, end_line: 6, new_text: 'r4\nr5\nr6\nr7\nr8', expected_start: 'line 4', expected_end: 'line 6' },
      { start_line: 18, end_line: 18, new_text: 'UPDATED_18', expected_start: 'line 18' }
    ], 'pure.txt');
    assert.equal(pure.text.split('\n')[19], 'UPDATED_18');
    assert.equal(pure.applied[1].lineShift, 2);
    assert.equal(pure.applied[1].finalStartLine, 20);

    // Mixed deletion (-3) + insert_after_line
    const del = applyFileEditBatch(makeLines(20), [
      { old_text: 'line 4\nline 5\nline 6\n', new_text: '' },
      { insert_after_line: 15, new_text: 'INSERTED_AFTER_15', expected_start: 'line 15' }
    ], 'del.txt');
    const delLines = del.text.split('\n');
    assert.equal(delLines[11], 'line 15');
    assert.equal(delLines[12], 'INSERTED_AFTER_15');
    assert.equal(del.applied[1].lineShift, -3);
    assert.equal(del.applied[1].finalStartLine, 13);

    // replace_all above and below target only shifts by occurrences above
    const arr = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    arr[1] = 'MARKER';
    arr[9] = 'MARKER';
    arr[24] = 'MARKER';
    const rep = applyFileEditBatch(arr.join('\n') + '\n', [
      { old_text: 'MARKER', new_text: 'M_A\nM_B', replace_all: true },
      { start_line: 18, end_line: 18, new_text: 'MIDDLE_18', expected_start: 'line 18' }
    ], 'rep.txt');
    assert.equal(rep.applied[1].lineShift, 2);
    assert.equal(rep.applied[1].finalStartLine, 20);
    assert.equal(rep.text.split('\n')[19], 'MIDDLE_18');

    // Out-of-order mixed edits
    const ooo = applyFileEditBatch(makeLines(35), [
      { old_text: 'line 20\nline 21\nline 22', new_text: 'p1\np2\np3\np4\np5\np6\np7\np8' },
      { start_line: 4, end_line: 6, new_text: 'TOP_COLLAPSED', expected_start: 'line 4', expected_end: 'line 6' },
      { start_line: 30, end_line: 30, new_text: 'BOTTOM_30', expected_start: 'line 30' }
    ], 'ooo.txt');
    const oooLines = ooo.text.split('\n');
    assert.equal(oooLines[3], 'TOP_COLLAPSED');
    assert.equal(oooLines[17], 'p1');
    assert.equal(oooLines[32], 'BOTTOM_30');
    assert.equal(ooo.applied[2].lineShift, 3);
    assert.equal(ooo.applied[2].finalStartLine, 33);
  });

  it('supports sequential line_coords mode and top-of-file prepend with expected_start', () => {
    const seq = applyFileEditBatch(makeLines(10), [
      { old_text: 'line 2', new_text: 'line 2a\nline 2b\nline 2c' },
      { start_line: 7, end_line: 7, new_text: 'SEQ_HIT_ORIG_5', expected_start: 'line 5' }
    ], 'seq.txt', { lineCoordsMode: 'sequential' });
    assert.equal(seq.text.split('\n')[6], 'SEQ_HIT_ORIG_5');

    const prep = applyFileEditBatch('HEADER\nbody\n', [
      { start_line: 1, end_line: 0, expected_start: 'HEADER', new_text: 'PREPENDED' }
    ], 'top.txt');
    assert.equal(prep.text, 'PREPENDED\nHEADER\nbody\n');

    const empty = applyFileEditBatch('', [
      { insert_after_line: 0, new_text: 'first' }
    ], 'empty.txt');
    assert.equal(empty.text, 'first\n');
  });

  it('throws coded errors for overlapping edits, missing old_text, anchor mismatch, and invalid combinations', () => {
    assertThrowsCode(() => applyFileEditBatch(makeLines(15), [
      { old_text: 'line 5\nline 6\nline 7', new_text: 'replaced' },
      { start_line: 6, end_line: 8, new_text: 'conflict' }
    ], 'overlap.txt'), 'EDIT_OVERLAP');

    assertThrowsCode(() => applyFileEditBatch(makeLines(5), [
      { old_text: 'DOES_NOT_EXIST', new_text: 'x' }
    ], 'miss.txt'), 'EDIT_NOT_FOUND');

    assertThrowsCode(() => applyFileEditBatch('HEADER\nbody\n', [
      { start_line: 1, end_line: 0, expected_start: 'WRONG', new_text: 'x' }
    ], 'top.txt'), 'EDIT_ANCHOR_MISMATCH');

    assertThrowsCode(() => applyFileEditBatch(makeLines(25), [
      { old_text: 'line 4\nline 5\nline 6', new_text: 'a\nb\nc\nd\ne' },
      { start_line: 18, end_line: 18, new_text: 'X', expected_start: 'WRONG_ANCHOR' }
    ], 'shifted.txt'), 'EDIT_ANCHOR_MISMATCH');

    assertThrowsCode(() => applyFileEditBatch(makeLines(5), [
      { insert_after_line: 1, start_line: 1, new_text: 'x' }
    ], 'combo.txt'), 'VALIDATION_ERROR');
  });

  it('includes 3-line disambiguation snippets on multi-match errors', () => {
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
    assert.throws(
      () => applyFileEditBatch(src, [{ old_text: '  return target();', new_text: '  return 0;' }], 'dup.js'),
      (err) => {
        assert.match(err.message, /matched 3 times/);
        assert.match(err.message, /Match 1 \(line 2\):/);
        assert.match(err.message, /function alpha\(\)/);
        assert.match(err.message, /Match 2 \(line 5\):/);
        assert.match(err.message, /function beta\(\)/);
        assert.match(err.message, /Match 3 \(line 8\):/);
        return true;
      }
    );
  });

  it('matches tab-vs-space indentation via Pass 5 and normalizes new_text to the file indent style', () => {
    const tabSrc = 'function f() {\n\tconst a = 1;\n\tif (a) {\n\t\treturn 2;\n\t}\n}\n';
    const tabRes = applyFileEditBatch(tabSrc, [{
      old_text: '  const a = 1;\n  if (a) {\n    return 2;\n  }',
      new_text: '  const a = 10;\n  if (a) {\n    return 20;\n  }'
    }], 'tabs.js');
    assert.equal(tabRes.applied[0].mode, 'tab-space-normalized');
    assert.equal(tabRes.text, 'function f() {\n\tconst a = 10;\n\tif (a) {\n\t\treturn 20;\n\t}\n}\n');

    const space4Src = 'function g() {\n    const x = 1;\n        return x;\n}\n';
    const spaceRes = applyFileEditBatch(space4Src, [{
      old_text: '\tconst x = 1;\n\t\treturn x;',
      new_text: '\tconst x = 42;\n\t\treturn x + 1;'
    }], 'spaces.js');
    assert.equal(spaceRes.applied[0].mode, 'tab-space-normalized');
    assert.equal(spaceRes.text, 'function g() {\n    const x = 42;\n        return x + 1;\n}\n');
  });

  it('uses majority-EOL detection so a stray CRLF does not flip an LF file to CRLF', () => {
    const mostlyLf = 'line 1\r\nline 2\nline 3\nline 4\nline 5\nline 6\n';
    const res = applyFileEditBatch(mostlyLf, [
      { old_text: 'line 4\nline 5', new_text: 'LINE 4\nLINE 5' }
    ], 'mixed.txt');
    assert.equal(res.text.includes('LINE 4\nLINE 5'), true);
    assert.equal(res.text.includes('LINE 4\r\nLINE 5'), false);

    const lineRangeRes = applyFileEditBatch(mostlyLf, [
      { start_line: 3, end_line: 3, new_text: 'LINE 3' }
    ], 'mixed.txt');
    assert.equal(lineRangeRes.text.includes('\r\n'), false);
    assert.equal(lineRangeRes.text.includes('LINE 3\nline 4\n'), true);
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

  it('handles trailing-newline old_text accurately in Passes 3-5 and refuses to match EOF without newline', () => {
    // Pass 3 (trailing-ws-trimmed) with trailing \n replacement & deletion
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

    // Pass 4 (indent-adjusted) with trailing \n
    const indSrc = 'function f() {\n    const x = 1;\n    return x;\n}\n';
    const p4 = applyFileEditBatch(indSrc, [{ old_text: '  const x = 1;\n  return x;\n', new_text: '  const x = 2;\n  return x;\n' }], 'p4.js');
    assert.equal(p4.applied[0].mode, 'indent-adjusted');
    assert.equal(p4.text, 'function f() {\n    const x = 2;\n    return x;\n}\n');

    // Pass 5 (tab-space-normalized) with trailing \n
    const tabSrc = 'function t() {\n\tconst y = 1;\n\treturn y;\n}\n';
    const p5 = applyFileEditBatch(tabSrc, [{ old_text: '  const y = 1;\n  return y;\n', new_text: '  const y = 9;\n  return y;\n' }], 'p5.js');
    assert.equal(p5.applied[0].mode, 'tab-space-normalized');
    assert.equal(p5.text, 'function t() {\n\tconst y = 9;\n\treturn y;\n}\n');
  });
});
