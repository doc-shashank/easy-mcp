'use strict';

const fs = require('fs');
const path = require('path');
const { isSensitiveRelPath, NO_ACTIVE_FOLDER_ERROR } = require('../security');
const { readTextFileAsync } = require('./shared/fs-helpers');
const { safePrefix } = require('./shared/output');

function createPromptsAndResources({
  getProjectRoot,
  getExtraRoots = () => [],
  pathGuard,
  isProtectSecrets,
  loadPresets,
  resolveActiveProfile,
  fsHelpers,
  runner,
  getTools
}) {
  const { wrapFsErr } = fsHelpers;
  const { isRegularFileAsync } = runner;

  const PROMPTS = [
    {
      name: 'review-diff',
      title: 'Review Uncommitted Diff',
      description: 'Inspect current git changes for bugs, regressions, security issues, and missing tests.',
      arguments: [
        { name: 'focus', description: 'Optional focus area (e.g. security, performance, error-handling).', required: false }
      ]
    },
    {
      name: 'project-tour',
      title: 'Explain Architecture',
      description: 'Orient in the active workspace and summarize its structure, entry points, and conventions.',
      arguments: []
    },
    {
      name: 'run-and-fix',
      title: 'Run Tests & Fix Failures',
      description: 'Run the project test suite using the active profile\'s test runner (dotnet_test, cargo_test, node_test, python_test, allowlisted CLI execute, run_preset, or execute_command) and fix any failures.',
      arguments: [
        { name: 'preset', description: 'Optional preset name to run (defaults to the first test preset if configured).', required: false }
      ]
    },
    {
      name: 'find-bugs',
      title: 'Audit File or Folder for Bugs',
      description: 'Perform a targeted code review of a specific file or subdirectory.',
      arguments: [
        { name: 'path', description: 'Relative path to the file or directory to audit.', required: true }
      ]
    }
  ];

  function listPrompts() {
    return PROMPTS.map(p => ({ ...p }));
  }

  async function getPrompt(name, promptArgs = {}) {
    const a = (promptArgs && typeof promptArgs === 'object') ? promptArgs : {};
    const projectRoot = getProjectRoot() || '';
    const rootLabel = projectRoot || '(no active folder set)';
    const presets = Object.keys(loadPresets());
    if (name === 'review-diff') {
      const focus = typeof a.focus === 'string' && a.focus.trim() ? ` Pay special attention to: ${a.focus.trim()}.` : '';
      return {
        description: 'Review uncommitted git changes in the active workspace.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Review the current uncommitted changes in "${rootLabel}". Start with a single batch_read call combining git(action: "status"), git(action: "diff"), and git(action: "diff", staged: true). Read surrounding context with read_files(ranges) or read_files(path, symbol) where needed, then list concrete bugs, security issues, edge cases, and missing tests.${focus}`
            }
          }
        ]
      };
    }
    if (name === 'project-tour') {
      const extraRoots = (typeof getExtraRoots === 'function' ? getExtraRoots() : []) || [];
      const extraHint = extraRoots.length > 0
        ? ` Also available are mounted extra folders: ${extraRoots.map(r => `@${r.alias} (${r.readOnly ? 'read-only' : 'read-write'})`).join(', ')} — inspect them with path "@<alias>" if relevant.`
        : '';
      return {
        description: 'Summarize workspace architecture, stack, and key entry points.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Give a concise technical tour of "${rootLabel}". Call project_summary first, then use batch_read with file_outline(paths) and targeted read_files(ranges) / read_files(path, symbol) slices on the main entry points and manifests to explain the architecture, data flow, and how to build/test the project.${extraHint}`
            }
          }
        ]
      };
    }
    if (name === 'run-and-fix') {
      const activeProfile = resolveActiveProfile();
      const chosen = (typeof a.preset === 'string' && a.preset.trim())
        ? a.preset.trim()
        : (presets.find(p => /test/i.test(p)) || '');
      let runnerHint;
      if (activeProfile.kind === 'csharp') {
        runnerHint = 'Run the test suite with dotnet_test (and run dotnet_build if compilation fails).';
      } else if (activeProfile.kind === 'rust') {
        runnerHint = 'Run the test suite with cargo_test (and run cargo_check or cargo_lint if compilation or lints fail).';
      } else if (activeProfile.kind === 'node') {
        runnerHint = 'Run the test suite with node_test (or node_script for package.json test scripts, and node_typecheck for TypeScript checks).';
      } else if (activeProfile.kind === 'python') {
        runnerHint = 'Run the test suite with python_test (and run python_lint or python_typecheck as needed).';
      } else if (activeProfile.kind === 'cli_restricted') {
        runnerHint = chosen
          ? `Call available_paths to inspect the allowlisted CLI tools and run tests via execute (or run the "${chosen}" preset via run_preset(name: "${chosen}")).`
          : 'Call available_paths to inspect the allowlisted CLI tools and run the project test suite via execute (or run_preset if a test preset is configured).';
      } else {
        runnerHint = chosen
          ? `Run the "${chosen}" preset via run_preset(name: "${chosen}").`
          : (presets.length
            ? `Available presets: ${presets.join(', ')}. Use run_preset if one runs tests, otherwise use execute_command if Shell is enabled.`
            : 'Use execute_command to run the test suite (or ask the user to enable Shell / add a test preset if Shell is off).');
      }
      return {
        description: 'Run tests and iteratively fix failures.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `${runnerHint} Inspect any failing tests, read the relevant source files in parallel with batch_read / read_files(ranges) or read_files(path, symbol), and combine minimal fixes (edit_files) with re-running the tests in a single batch call until the test suite passes.`
            }
          }
        ]
      };
    }
    if (name === 'find-bugs') {
      const target = typeof a.path === 'string' ? a.path.trim() : '';
      if (!target) throw new Error('Missing required prompt argument: path');
      return {
        description: `Audit ${target} for bugs and edge cases.`,
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Audit "${target}" in the active workspace for correctness bugs, security issues, race conditions, and unhandled edge cases. Start with batch_read combining file_outline (or list_directory) and targeted read_files(ranges) / read_files(path, symbol) slices on "${target}", and report concrete findings with exact line numbers and proposed fixes.`
            }
          }
        ]
      };
    }
    throw new Error(`Unknown prompt: ${name}`);
  }

  const RESOURCE_DOC_CANDIDATES = [
    'README.md', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod',
    'Makefile', 'CMakeLists.txt', 'pom.xml', 'build.gradle', 'build.gradle.kts',
    'tsconfig.json', 'CHANGELOG.md'
  ];

  function mimeTypeForPath(rel) {
    const ext = path.extname(String(rel || '')).toLowerCase();
    if (ext === '.md' || ext === '.mdx') return 'text/markdown';
    if (ext === '.json') return 'application/json';
    if (ext === '.html' || ext === '.htm') return 'text/html';
    if (ext === '.css') return 'text/css';
    if (ext === '.xml' || ext === '.csproj' || ext === '.fsproj') return 'application/xml';
    if (ext === '.yml' || ext === '.yaml') return 'application/yaml';
    return 'text/plain';
  }

  async function listResources() {
    const projectRoot = getProjectRoot();
    if (!projectRoot || !String(projectRoot).trim()) {
      return [];
    }
    const protectSecrets = isProtectSecrets();
    const items = [
      {
        uri: 'easymcp://workspace/summary',
        name: 'Workspace Summary',
        description: 'Live overview of the active project: path, file counts, manifests, 2-level tree, and git status.',
        mimeType: 'text/plain'
      }
    ];
    for (const rel of RESOURCE_DOC_CANDIDATES) {
      const abs = path.join(projectRoot, rel);
      if (protectSecrets && (isSensitiveRelPath(rel) || pathGuard.isSensitivePath(abs))) continue;
      if (await isRegularFileAsync(abs)) {
        items.push({
          uri: `easymcp://workspace/file/${encodeURIComponent(rel).replace(/%2F/g, '/')}`,
          name: rel,
          description: `Project file ${rel}`,
          mimeType: mimeTypeForPath(rel)
        });
      }
    }
    try {
      const entries = await fs.promises.readdir(projectRoot, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile()) continue;
        if (!/\.(sln|csproj|fsproj)$/i.test(e.name)) continue;
        const abs = path.join(projectRoot, e.name);
        if (protectSecrets && (isSensitiveRelPath(e.name) || pathGuard.isSensitivePath(abs))) continue;
        items.push({
          uri: `easymcp://workspace/file/${encodeURIComponent(e.name)}`,
          name: e.name,
          description: `.NET project/solution file ${e.name}`,
          mimeType: mimeTypeForPath(e.name)
        });
      }
    } catch {}
    return items;
  }

  function listResourceTemplates() {
    return [
      {
        uriTemplate: 'easymcp://workspace/file/{path}',
        name: 'Workspace File',
        description: 'Read any non-sensitive UTF-8 text file inside the active project folder (capped at 60 KB).',
        mimeType: 'text/plain'
      }
    ];
  }

  async function readResource(uri) {
    const projectRoot = getProjectRoot();
    if (!projectRoot || !String(projectRoot).trim()) {
      throw new Error(NO_ACTIVE_FOLDER_ERROR);
    }
    const rawUri = String(uri || '').trim();
    if (rawUri === 'easymcp://workspace/summary') {
      const summaryTool = getTools().find(t => t.name === 'project_summary');
      const res = await summaryTool.run({}, {});
      return {
        contents: [
          { uri: rawUri, mimeType: 'text/plain', text: res.text }
        ]
      };
    }
    const prefix = 'easymcp://workspace/file/';
    if (rawUri.startsWith(prefix)) {
      let relReq;
      try { relReq = decodeURIComponent(rawUri.slice(prefix.length)); }
      catch { throw new Error('Invalid resource URI encoding'); }
      if (!relReq.trim()) throw new Error('Resource file path is empty');
      const abs = pathGuard.resolveInProject(relReq);
      pathGuard.assertNotSensitive(abs);
      const rel = pathGuard.relOf(abs);
      let text;
      try {
        text = await readTextFileAsync(abs, 512 * 1024);
      } catch (err) {
        throw wrapFsErr(err, rel);
      }
      if (text.length > 60000) {
        const resMarker = '\n\n[truncated at 60,000 chars — use read_files with start_line/end_line for full access]';
        text = safePrefix(text, 60000 - resMarker.length) + resMarker;
      }
      return {
        contents: [
          { uri: rawUri, mimeType: mimeTypeForPath(rel), text }
        ]
      };
    }
    throw new Error(`Resource not found: ${rawUri}`);
  }


  return {
    listPrompts,
    getPrompt,
    listResources,
    listResourceTemplates,
    readResource
  };
}

module.exports = {
  createPromptsAndResources
};
