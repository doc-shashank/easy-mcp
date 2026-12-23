'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');

const toolsMod = require('../../server/tools');
const { execSearchProcess } = require('../../server/tools/core/search');
const { RESULT_PREVIEW_TOOLS } = require('../../server/workspaces');
const ui = require('../../dashboard/app.js');
const { createTestRegistry } = require('../helpers/workspace');

describe('tool registry metadata invariants', () => {
  it('every registered tool has unique name, valid category, complete schema descriptions, annotations, summary, and dashboard icon', (t) => {
    const { registry } = createTestRegistry(t, { disableShell: false });
    assert.ok(registry.TOOLS.length >= 30, 'Expected full consolidated tool catalog');

    const seen = new Set();
    for (const tool of registry.TOOLS) {
      assert.ok(tool.name && typeof tool.name === 'string', 'tool must have name');
      assert.equal(seen.has(tool.name), false, `duplicate tool name: ${tool.name}`);
      seen.add(tool.name);

      assert.ok(tool.friendlyName && typeof tool.friendlyName === 'string', `${tool.name} missing friendlyName`);
      assert.ok(tool.summary && typeof tool.summary === 'string', `${tool.name} missing summary`);
      assert.ok(toolsMod.TOOL_CATEGORIES.includes(tool.category), `${tool.name} has invalid category: ${tool.category}`);
      assert.ok(tool.inputSchema && typeof tool.inputSchema === 'object', `${tool.name} missing inputSchema`);
      assert.ok(tool.annotations && typeof tool.annotations === 'object', `${tool.name} missing annotations`);
      assert.equal(typeof tool.run, 'function', `${tool.name} missing run`);

      // Derived lookup tables stay in sync
      assert.equal(toolsMod.FRIENDLY_TOOL_NAMES[tool.name], tool.friendlyName);
      assert.equal(toolsMod.TOOL_SUMMARIES[tool.name], tool.summary);

      // Summary formatter (either summary-tokens.js structured builder or tool.formatSummary) never returns empty
      const tokens = toolsMod.formatCallSummaryTokens(tool.name, {}, {});
      const hasStructuredTokens = Array.isArray(tokens) && tokens.some(tok => tok && tok.t !== 'plain');
      assert.ok(
        hasStructuredTokens || typeof tool.formatSummary === 'function',
        `${tool.name} missing summary formatter (neither structured summary-tokens builder nor formatSummary)`
      );
      const formatted = toolsMod.formatCallSummary(tool.name, {}, {});
      assert.ok(typeof formatted === 'string' && formatted.length > 0, `${tool.name} formatCallSummary returned empty`);

      // Every parameter has a non-empty description
      const props = tool.inputSchema.properties;
      if (props && typeof props === 'object') {
        for (const [k, spec] of Object.entries(props)) {
          assert.ok(spec && typeof spec.description === 'string' && spec.description.trim().length > 0, `Missing description for ${tool.name}.${k}`);
        }
      }

      // No leaked internal deps.* strings in descriptions or schema
      assert.equal(/\bdeps\./.test(tool.description || ''), false, `${tool.name} description leaked deps.*`);
      assert.equal(/\bdeps\./.test(JSON.stringify(tool.inputSchema || {})), false, `${tool.name} inputSchema leaked deps.*`);

      // Dashboard icon & category parity
      assert.ok(ui.TOOL_ICONS[tool.name], `Missing dashboard TOOL_ICONS entry for ${tool.name}`);
      assert.ok(ui.TOOL_ICON_CAT[tool.name], `Missing dashboard TOOL_ICON_CAT entry for ${tool.name}`);
      assert.match(ui.toolIconSvg(tool.name), /<svg\b[^>]*>[\s\S]*<\/svg>/);
    }

    // Every exposed toolList() entry carries a non-empty title
    for (const entry of registry.toolList()) {
      assert.ok(typeof entry.title === 'string' && entry.title.trim().length > 0, `Missing title in toolList() for ${entry.name}`);
    }
  });

  it('derives read-only, shell, profile-exec, and result-preview tool sets accurately', (t) => {
    const { registry } = createTestRegistry(t, { disableShell: false });
    const byName = Object.fromEntries(registry.toolList().map(x => [x.name, x]));

    // Derived sets
    assert.equal(toolsMod.READ_ONLY_TOOLS.has('read_files'), true);
    assert.equal(toolsMod.READ_ONLY_TOOLS.has('batch_read'), true);
    assert.equal(toolsMod.READ_ONLY_TOOLS.has('batch_search'), true);
    assert.equal(toolsMod.READ_ONLY_TOOLS.has('write_files'), false);
    assert.equal(toolsMod.SHELL_EXEC_TOOLS.has('execute_command'), true);
    assert.equal(toolsMod.SHELL_EXEC_TOOLS.has('run_preset'), true);
    assert.equal(toolsMod.SHELL_READ_TOOLS.has('background_job'), true);
    assert.equal(toolsMod.PROFILE_EXEC_TOOLS.has('dotnet_build'), true);
    assert.equal(toolsMod.PROFILE_EXEC_TOOLS.has('execute'), true);

    // Key MCP annotation invariants
    assert.equal(byName.batch.annotations.readOnlyHint, false);
    assert.equal(byName.batch.annotations.destructiveHint, true);
    assert.equal(byName.batch_read.annotations.readOnlyHint, true);
    assert.equal(byName.batch_read.annotations.destructiveHint, false);
    assert.equal(byName.batch_read.annotations.idempotentHint, true);
    assert.equal(byName.batch_search.annotations.readOnlyHint, true);
    assert.equal(byName.batch_search.annotations.destructiveHint, false);
    assert.equal(byName.batch_search.annotations.idempotentHint, true);
    assert.match(byName.batch_search.description, /instead of batch_read/i);
    assert.equal(RESULT_PREVIEW_TOOLS.has('batch_read'), true);
    assert.equal(RESULT_PREVIEW_TOOLS.has('batch_search'), true);
    assert.equal(byName.edit_files.annotations.destructiveHint, false);
    assert.equal(byName.delete_file.annotations.destructiveHint, true);
    assert.equal(byName.execute_command.annotations.destructiveHint, true);

    // All structured profile command tools are directly present in exported RESULT_PREVIEW_TOOLS
    for (const tName of [
      'dotnet_build', 'dotnet_test', 'dotnet_format', 'dotnet_project',
      'cargo_check', 'cargo_build', 'cargo_test', 'cargo_lint',
      'node_script', 'node_test', 'node_typecheck',
      'python_test', 'python_lint', 'python_typecheck',
      'execute', 'available_paths'
    ]) {
      assert.equal(RESULT_PREVIEW_TOOLS.has(tName), true, `RESULT_PREVIEW_TOOLS missing ${tName}`);
    }
  });

  it('readResource("easymcp://workspace/summary") and oversized snapshot paths succeed without runtime errors', async (t) => {
    const { registry } = createTestRegistry(t, {
      files: {
        'hello.txt': 'hello\n',
        'big.txt': 'line one\nline two\nline three\nline four\n'
      },
      snapshots: {
        MAX_SINGLE_SNAPSHOT_BYTES: 16,
        recordCallSnapshot() {}
      }
    });

    const summary = await registry.readResource('easymcp://workspace/summary');
    assert.equal(summary.contents.length, 1);
    assert.ok(summary.contents[0].text.length > 0);

    const editRes = await registry.callToolDetailed('edit_files', {
      path: 'big.txt',
      edits: [{ old_text: 'line two', new_text: 'line TWO' }]
    });
    assert.equal(editRes.isError, false);

    const writeRes = await registry.callToolDetailed('write_files', {
      files: [{ path: 'big.txt', content: 'overwritten content well over 16 bytes\n' }]
    });
    assert.equal(writeRes.isError, false);
  });

  it('execSearchProcess terminates cleanly on timeout without throwing', async () => {
    const res = await execSearchProcess(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 5000)'],
      os.tmpdir(),
      process.env,
      100
    );
    assert.equal(res.timedOut, true);
  });
});
