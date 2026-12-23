'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { validateSchemaValue } = require('../../server/tools');
const { assertThrowsCode } = require('../helpers/assertions');

describe('validateSchemaValue', () => {
  const schema = {
    type: 'object',
    properties: {
      path: { type: 'string', minLength: 1 },
      count: { type: 'integer', minimum: 1, maximum: 10 },
      ratio: { type: 'number', minimum: 0 },
      flag: { type: 'boolean' },
      mode: { type: 'string', enum: ['original', 'sequential'] },
      tags: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', minLength: 1 } }
    },
    required: ['path']
  };

  it('accepts valid payloads matching all types and constraints', () => {
    assert.doesNotThrow(() => validateSchemaValue({
      path: 'ok.txt',
      count: 2,
      ratio: 0.5,
      flag: true,
      mode: 'original',
      tags: ['a', 'b']
    }, schema, 'arguments'));
  });

  it('rejects type coercion, non-integers, and out-of-range numbers with VALIDATION_ERROR', () => {
    assertThrowsCode(() => validateSchemaValue({ path: ['package.json'] }, schema), 'VALIDATION_ERROR', { field: 'path' });
    assertThrowsCode(() => validateSchemaValue({ path: '' }, schema), 'VALIDATION_ERROR', { field: 'path' });
    assertThrowsCode(() => validateSchemaValue({ path: 'ok', count: 1.5 }, schema), 'VALIDATION_ERROR', { field: 'count' });
    assertThrowsCode(() => validateSchemaValue({ path: 'ok', count: 0 }, schema), 'VALIDATION_ERROR', { field: 'count' });
    assertThrowsCode(() => validateSchemaValue({ path: 'ok', count: 11 }, schema), 'VALIDATION_ERROR', { field: 'count' });
    assertThrowsCode(() => validateSchemaValue({ path: 'ok', ratio: NaN }, schema), 'VALIDATION_ERROR', { field: 'ratio' });
    assertThrowsCode(() => validateSchemaValue({ path: 'ok', flag: 'true' }, schema), 'VALIDATION_ERROR', { field: 'flag' });
  });

  it('rejects missing required fields, unexpected keys, invalid enums, and invalid array items', () => {
    assertThrowsCode(() => validateSchemaValue({}, schema), 'VALIDATION_ERROR', { field: 'path' });
    assertThrowsCode(() => validateSchemaValue({ path: 'ok', extra: 1 }, schema), 'VALIDATION_ERROR', { field: 'extra' });
    assert.throws(() => validateSchemaValue({ path: 'ok', extra: 1 }, schema), /allowed: path, count, ratio, flag, mode, tags/);
    assertThrowsCode(() => validateSchemaValue({ path: 'ok', mode: 'bogus' }, schema), 'VALIDATION_ERROR', { field: 'mode' });
    assertThrowsCode(() => validateSchemaValue({ path: 'ok', mode: 123 }, schema), 'VALIDATION_ERROR', { field: 'mode' });
    assertThrowsCode(() => validateSchemaValue({ path: 'ok', tags: [] }, schema), 'VALIDATION_ERROR', { field: 'tags' });
    assertThrowsCode(() => validateSchemaValue({ path: 'ok', tags: ['a', 'b', 'c', 'd'] }, schema), 'VALIDATION_ERROR', { field: 'tags' });
    assertThrowsCode(() => validateSchemaValue({ path: 'ok', tags: ['a', 42] }, schema), 'VALIDATION_ERROR', { field: 'tags[1]' });
    assertThrowsCode(() => validateSchemaValue(null, schema), 'VALIDATION_ERROR');
  });
});
