'use strict';

const EXEC_NO_DETACH_PROPS = {
  timeout_ms: {
    type: 'number',
    minimum: 1000,
    maximum: 600000,
    description: 'Hard timeout in milliseconds (1000–600000, default 120000).'
  },
  max_output_chars: {
    type: 'integer',
    minimum: 2000,
    maximum: 60000,
    description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).'
  },
  force: {
    type: 'boolean',
    description: 'Bypass duplicate-command coalescing and force a fresh run.'
  }
};

const EXEC_TIMEOUT_PROPS = {
  timeout_ms: EXEC_NO_DETACH_PROPS.timeout_ms,
  detach_after_ms: {
    type: 'number',
    minimum: 100,
    maximum: 25000,
    description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 20000; cannot be disabled).'
  },
  max_output_chars: EXEC_NO_DETACH_PROPS.max_output_chars,
  force: EXEC_NO_DETACH_PROPS.force
};

module.exports = {
  EXEC_TIMEOUT_PROPS,
  EXEC_NO_DETACH_PROPS
};
