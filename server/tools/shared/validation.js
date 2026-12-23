'use strict';

const { codedError } = require('../../security');

function validationError(message, field) {
  return codedError('VALIDATION_ERROR', message, field ? { field } : null);
}

function validateSchemaValue(value, schema, fieldPath = 'arguments') {
  if (!schema || typeof schema !== 'object') return;
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let lastErr = null;
    let matched = false;
    for (const sub of schema.oneOf) {
      try {
        validateSchemaValue(value, sub, fieldPath);
        matched = true;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!matched) throw lastErr || validationError(`Invalid ${fieldPath}`, fieldPath);
    return;
  }
  const t = schema.type;
  if (t === 'string') {
    if (typeof value !== 'string') throw validationError(`Invalid ${fieldPath}: expected string`, fieldPath);
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      throw validationError(`Invalid ${fieldPath}: must be at least ${schema.minLength} character(s)`, fieldPath);
    }
  } else if (t === 'number' || t === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw validationError(`Invalid ${fieldPath}: expected ${t}`, fieldPath);
    }
    if (t === 'integer' && !Number.isInteger(value)) {
      throw validationError(`Invalid ${fieldPath}: expected integer`, fieldPath);
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      throw validationError(`Invalid ${fieldPath}: must be >= ${schema.minimum}`, fieldPath);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      throw validationError(`Invalid ${fieldPath}: must be <= ${schema.maximum}`, fieldPath);
    }
  } else if (t === 'boolean') {
    if (typeof value !== 'boolean') throw validationError(`Invalid ${fieldPath}: expected boolean`, fieldPath);
  } else if (t === 'array') {
    if (!Array.isArray(value)) throw validationError(`Invalid ${fieldPath}: expected array`, fieldPath);
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      throw validationError(`Invalid ${fieldPath}: expected at least ${schema.minItems} item(s)`, fieldPath);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      throw validationError(`Invalid ${fieldPath}: expected at most ${schema.maxItems} item(s)`, fieldPath);
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        validateSchemaValue(value[i], schema.items, `${fieldPath}[${i}]`);
      }
    }
  } else if (t === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw validationError(`Invalid ${fieldPath}: expected object`, fieldPath);
    }
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
    if (props) {
      const allowedKeys = Object.keys(props);
      for (const k of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, k) && value[k] !== undefined) {
          const hint = allowedKeys.length ? ` (allowed: ${allowedKeys.join(', ')})` : '';
          throw validationError(`Unexpected argument "${k}" in ${fieldPath}${hint}`, k);
        }
      }
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (value[reqKey] === undefined || value[reqKey] === null) {
          throw validationError(`Missing required argument: ${reqKey}`, reqKey);
        }
      }
    }
    if (props) {
      for (const [k, propSchema] of Object.entries(props)) {
        if (value[k] !== undefined) {
          validateSchemaValue(value[k], propSchema, fieldPath === 'arguments' ? k : `${fieldPath}.${k}`);
        }
      }
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    throw validationError(`Invalid ${fieldPath}: expected one of ${schema.enum.join(', ')}`, fieldPath);
  }
}

module.exports = {
  validateSchemaValue
};
