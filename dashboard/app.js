'use strict';

// Node CommonJS facade for dashboard unit tests (require('../../dashboard/app.js')).
// In the browser, server/index.js serves the ordered classic scripts listed in
// dashboard/js/manifest.js (both concatenated at /dashboard/app.js and individually
// under /dashboard/js/*). Evaluating the manifest inside an isolated IIFE via
// vm.runInThisContext keeps host-realm Array/Object prototypes intact for
// node:assert/strict deepEqual checks without polluting globalThis.
if (typeof module !== 'undefined' && module.exports && typeof require === 'function') {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const { DASHBOARD_SCRIPTS } = require('./js/manifest');

  const EXPORT_NAMES = [
    'TOOL_ICON_CAT',
    'TOOL_ICONS',
    'toolIconSvg',
    'spinnerIconSvg',
    'formatCallTime',
    'formatCallTimeHtml',
    'timeAgo',
    'formatDurationShort',
    'formatCallMetaChipHtml',
    'formatCallTableSummaryHtml',
    'formatDetachedJobLabel',
    'formatBatchRowHeadHtml',
    'formatBatchStepSublineHtml',
    'renderBatchCallCellHtml',
    'getCommandFinishShimmer',
    'getJobFinishShimmer',
    'getDisableShellControlState',
    'getReadOnlyControlState',
    'validateCliPromptPatternClient',
    'formatOAuthCountdown',
    'filterToolsList',
    'isToolLockedOff',
    'renderToolList',
    'showToolHoverCard',
    'shouldShowRawJsonArgs',
    'getPreferredDiffMode',
    'setPreferredDiffMode',
    'computeInlineDiffHtml',
    'computeLineDiff',
    'parseUnifiedGitDiff',
    'renderGitDiffResult',
    'renderDiffBlock',
    'parseBatchStepOutputs',
    'mergeLiveBatchSteps',
    'getBatchStepRevertState',
    'renderStructuredArgs',
    'renderToolResult',
    'isToolResultSuppressed',
    'renderTechnicalDetailsFooter',
    'detailMetaGrid',
    'textareaRowMarkup',
    'filterRecentCalls',
    'formatAuditLogMarkdown',
    'parsePresetCommand',
    'isPresetShellBinary',
    'computeDisplayedEndpoint',
    'computeDashboardTitle',
    'sanitizeMountAlias',
    'renderReleaseNotesMarkdown',
    'stableStringify',
    'generateCustomProfileId',
    'maskTokenDisplay'
  ];

  const jsDir = path.join(__dirname, 'js');
  const combined = DASHBOARD_SCRIPTS
    .map(rel => `/* === dashboard/js/${rel} === */\n${fs.readFileSync(path.join(jsDir, rel), 'utf8')}`)
    .join('\n\n');

  const wrapper = `(function(){\n${combined}\nreturn { ${EXPORT_NAMES.join(', ')} };\n})()`;
  module.exports = vm.runInThisContext(wrapper, { filename: __filename });
}
