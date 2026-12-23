'use strict';

const path = require('path');

// Shared pure-JS modules consumed by both the server and browser dashboard.
const SHARED_SCRIPTS = [
  'summary-tokens.js',
  'line-diff.js'
];

// Single source of truth for ordered classic browser scripts in dashboard/js/.
// Consumed by:
// - server/routes/admin/ (startup-cached /dashboard/app.js bundle + /dashboard/js/* allowlist)
// - test/helpers/dom-stub.js (sequential node:vm execution with real filenames)
// - dashboard/app.js (Node CommonJS facade for unit tests)
const DASHBOARD_SCRIPTS = [
  'core/state.js',
  'core/tool-metadata.js',
  'core/dom-utils.js',
  'views/calls-formatters.js',
  'views/navigation.js',
  'views/landing-global.js',
  'views/mcp-workspace.js',
  'views/calls-feed.js',
  'views/security.js',
  'views/presets.js',
  'views/drawers.js',
  'views/profiles-cli-drawer.js',
  'views/profiles-editor.js',
  'core/events-boot.js'
];

function resolveDashboardScriptEntries(rootDir = path.resolve(__dirname, '..', '..')) {
  const sharedEntries = SHARED_SCRIPTS.map(rel => ({
    label: `shared/${rel}`,
    urlPath: `/dashboard/shared/${rel}`,
    filePath: path.join(rootDir, 'shared', rel)
  }));
  const dashboardEntries = DASHBOARD_SCRIPTS.map(rel => ({
    label: `dashboard/js/${rel}`,
    urlPath: `/dashboard/js/${rel}`,
    filePath: path.join(rootDir, 'dashboard', 'js', rel)
  }));
  return [...sharedEntries, ...dashboardEntries];
}

module.exports = {
  SHARED_SCRIPTS,
  DASHBOARD_SCRIPTS,
  resolveDashboardScriptEntries
};
