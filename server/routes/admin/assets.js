'use strict';

const fs = require('fs');
const path = require('path');
const { resolveDashboardScriptEntries } = require('../../../dashboard/js/manifest');

const GITHUB_REPO_URL = 'https://github.com/doc-shashank/easy-mcp';
const ROOT_DIR = path.join(__dirname, '..', '..', '..');
const RELEASE_NOTES_PATH = path.join(ROOT_DIR, 'RELEASE_NOTES.md');
const DASHBOARD_DIR = path.join(ROOT_DIR, 'dashboard');

const DASHBOARD_HTML = fs.readFileSync(path.join(DASHBOARD_DIR, 'index.html'), 'utf8');
const DASHBOARD_CSS = fs.readFileSync(path.join(DASHBOARD_DIR, 'style.css'), 'utf8');

const DASHBOARD_JS_FILES = new Map();
const dashboardJsParts = [];
for (const entry of resolveDashboardScriptEntries(ROOT_DIR)) {
  const src = fs.readFileSync(entry.filePath, 'utf8');
  DASHBOARD_JS_FILES.set(entry.urlPath, src);
  dashboardJsParts.push(`/* === ${entry.label} === */\n${src}`);
}
const DASHBOARD_JS = dashboardJsParts.join('\n\n');

function isAdminAssetPath(pathname) {
  return pathname === '/'
    || pathname === '/dashboard'
    || pathname === '/dashboard/style.css'
    || pathname === '/dashboard/app.js'
    || DASHBOARD_JS_FILES.has(pathname);
}

function handleAssetRoute(req, res, url, { version, adminSecret, sendJson }) {
  if (req.method !== 'GET') return false;

  if (url.pathname === '/' || url.pathname === '/dashboard') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "frame-ancestors 'none'"
    });
    res.end(
      DASHBOARD_HTML
        .replace('__EASY_MCP_ADMIN__', adminSecret)
        .replace(/__EASY_MCP_VERSION__/g, version)
    );
    return true;
  }

  if (url.pathname === '/dashboard/style.css') {
    res.writeHead(200, {
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(DASHBOARD_CSS);
    return true;
  }

  if (url.pathname === '/dashboard/app.js') {
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(DASHBOARD_JS);
    return true;
  }

  if (DASHBOARD_JS_FILES.has(url.pathname)) {
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(DASHBOARD_JS_FILES.get(url.pathname));
    return true;
  }

  if (url.pathname === '/api/release-notes') {
    let markdown = '';
    try {
      markdown = fs.readFileSync(RELEASE_NOTES_PATH, 'utf8');
    } catch {
      markdown = `# Easy MCP v${version}\n\nRelease notes are not bundled for this build yet. Check GitHub Releases for details.`;
    }
    sendJson(res, 200, {
      version,
      githubUrl: GITHUB_REPO_URL,
      releaseUrl: `${GITHUB_REPO_URL}/releases/tag/v${version}`,
      markdown
    });
    return true;
  }

  return false;
}

module.exports = {
  isAdminAssetPath,
  handleAssetRoute
};
