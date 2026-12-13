'use strict';

function validateSchemaValue(value, schema, fieldPath = 'arguments') {
  if (!schema || typeof schema !== 'object') return;
  const t = schema.type;
  if (t === 'string') {
    if (typeof value !== 'string') throw new Error(`Invalid ${fieldPath}: expected string`);
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      throw new Error(`Invalid ${fieldPath}: must be at least ${schema.minLength} character(s)`);
    }
  } else if (t === 'number' || t === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Invalid ${fieldPath}: expected ${t}`);
    }
    if (t === 'integer' && !Number.isInteger(value)) {
      throw new Error(`Invalid ${fieldPath}: expected integer`);
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      throw new Error(`Invalid ${fieldPath}: must be >= ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      throw new Error(`Invalid ${fieldPath}: must be <= ${schema.maximum}`);
    }
  } else if (t === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`Invalid ${fieldPath}: expected boolean`);
  } else if (t === 'array') {
    if (!Array.isArray(value)) throw new Error(`Invalid ${fieldPath}: expected array`);
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      throw new Error(`Invalid ${fieldPath}: expected at least ${schema.minItems} item(s)`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      throw new Error(`Invalid ${fieldPath}: expected at most ${schema.maxItems} item(s)`);
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        validateSchemaValue(value[i], schema.items, `${fieldPath}[${i}]`);
      }
    }
  } else if (t === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Invalid ${fieldPath}: expected object`);
    }
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
    if (props) {
      for (const k of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, k) && value[k] !== undefined) {
          throw new Error(`Unexpected argument "${k}" in ${fieldPath}`);
        }
      }
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (value[reqKey] === undefined || value[reqKey] === null) {
          throw new Error(`Missing required argument: ${reqKey}`);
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
    throw new Error(`Invalid ${fieldPath}: expected one of ${schema.enum.join(', ')}`);
  }
}

module.exports = {
  validateSchemaValue
};
