'use strict';

const { codedError } = require('../../security');

const tools = [
  {
    name: 'set_project',

    friendlyName: 'Set Project',

    summary: 'Switch the active project folder (available only when jail is off).',

    keepProjectRoot: true,
    clearDedupOnRun: true,
    isPolicyHidden({ skipJail }) {
      return !skipJail;
    },
    checkPreSchemaPolicy({ skipJail }) {
      if (!skipJail) {
        throw codedError('TOOL_DISABLED', 'set_project is disabled while the folder jail is on; switch projects in the Easy MCP dashboard');
      }
    },

    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },

    formatSummary(a, m) {
      return `Switched project: ${m.project || a.path || ''}`;
    },
    category: 'Workflow',
    description: 'Switch the project folder all tools operate on.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Absolute or relative path to the new project folder.' }
      },
      required: ['path']
    },
    async run({ path: p }, _ctx, deps) {
      if (!String(p).trim()) throw new Error('path must be a non-empty string');
      const nextRoot = await deps.setProjectAsync(p);
      return { text: `Project folder: ${nextRoot}`, meta: { project: nextRoot } };
    }
  }
];

module.exports = { tools };
