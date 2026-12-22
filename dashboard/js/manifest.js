'use strict';

// Single source of truth for ordered classic browser scripts in dashboard/js/.
// Consumed by:
// - server/index.js (startup-cached /dashboard/app.js bundle + /dashboard/js/* allowlist)
// - test/helpers/dom-stub.js (sequential node:vm execution with real filenames)
// - dashboard/app.js (Node CommonJS facade for unit tests)
const DASHBOARD_SCRIPTS = [
  'core/state.js',
  'core/tool-metadata.js',
  'core/summary-tokens.js',
  'core/dom-utils.js',
  'views/calls-formatters.js',
  'views/navigation.js',
  'views/mcp-workspace.js',
  'views/calls-feed.js',
  'views/security.js',
  'views/presets.js',
  'views/drawers.js',
  'views/profiles-cli-drawer.js',
  'views/profiles-editor.js',
  'core/events-boot.js'
];

module.exports = {
  DASHBOARD_SCRIPTS
};
