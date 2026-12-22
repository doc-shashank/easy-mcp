'use strict';

const fs = require('fs');
const path = require('path');
const { resolveToolPathArg } = require('../shared/fs-helpers');
const { DEFAULT_DETACH_AFTER_MS } = require('../shared/runner');

function resolveNodeWorkspaceDir(deps, rawDir, profile) {
  const picked = (rawDir !== undefined && rawDir !== null && String(rawDir).trim())
    ? String(rawDir).trim()
    : String(profile?.nodeConfig?.defaultWorkspaceDir || '').trim();
  if (!picked || picked === '.' || picked === './') {
    return { cwdAbs: deps.getProjectRoot(), relDir: '' };
  }
  const resolved = resolveToolPathArg(deps.pathGuard, picked, 'dir', { cwd: deps.getProjectRoot() });
  if (resolved.displayRel === '.') return { cwdAbs: deps.getProjectRoot(), relDir: '' };
  return { cwdAbs: resolved.abs, relDir: resolved.displayRel };
}

async function resolveLocalNodeBin(deps, cwdAbs, binName) {
  const candidates = process.platform === 'win32'
    ? [path.join(cwdAbs, 'node_modules', '.bin', `${binName}.cmd`), path.join(deps.getProjectRoot(), 'node_modules', '.bin', `${binName}.cmd`)]
    : [path.join(cwdAbs, 'node_modules', '.bin', binName), path.join(deps.getProjectRoot(), 'node_modules', '.bin', binName)];
  for (const c of candidates) {
    try {
      const st = await fs.promises.stat(c);
      if (st.isFile()) return c;
    } catch {}
  }
  return '';
}

  function validateExtraCliArgs(rawArgs, fieldName) {
    if (!Array.isArray(rawArgs) || !rawArgs.length) return [];
    const out = [];
    for (const a of rawArgs.slice(0, 20)) {
      if (typeof a !== 'string' || !a.length || /[\r\n\0]/.test(a) || a.length > 512) {
        throw new Error(`Invalid ${fieldName} item: must be a single-line non-empty string <= 512 chars`);
      }
      out.push(a);
    }
    return out;
  }

  function buildNodeArgv(kind, opts = {}) {
    const pm = opts.pm || 'npm';
    const pmBin = opts.pmBin || pm;
    if (kind === 'script') {
      const extra = Array.isArray(opts.extraArgs) && opts.extraArgs.length ? opts.extraArgs : [];
      if (pm === 'yarn') return [pmBin, 'run', opts.script, ...extra];
      return [pmBin, 'run', opts.script, ...(extra.length ? ['--', ...extra] : [])];
    }
    if (kind === 'test') {
      if (opts.runner === 'pm') return [pmBin, 'test'];
      const nodeBin = opts.nodeBin || 'node';
      return [
        nodeBin, '--test',
        ...(opts.testNamePattern ? ['--test-name-pattern', opts.testNamePattern] : []),
        ...(Array.isArray(opts.paths) ? opts.paths : [])
      ];
    }
    if (kind === 'typecheck') {
      const tscFlags = ['--noEmit', ...(opts.relProject ? ['-p', opts.relProject] : [])];
      if (opts.localTsc) return [opts.localTsc, ...tscFlags];
      if (pm === 'pnpm' || pm === 'yarn') return [pmBin, 'exec', 'tsc', ...tscFlags];
      if (pm === 'bun') return [pmBin, 'x', 'tsc', ...tscFlags];
      return [pmBin, 'exec', '--', 'tsc', ...tscFlags];
    }
    throw new Error(`Unknown node argv kind: ${kind}`);
  }

const tools = [
    {
      name: 'node_script',
    friendlyName: "Node Package Script",
    summary: "Run an allowlisted script defined in package.json via the configured package manager.",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const script = m.script || a.script || '';
      const pm = m.packageManager || 'npm';
      if (m.listOnly || a.list_only) return 'Listed package.json scripts';
      return `${pm} run ${script || '(script)'}`;
    },
      category: 'Node.js / TS',
      profileKinds: ['node'],
      profileExec: true,
      description: 'Run an allowlisted script strictly defined in package.json (or list available scripts with list_only: true) using the configured package manager (npm/pnpm/yarn/bun, shell: false).',
      inputSchema: {
        type: 'object',
        properties: {
          script: { type: 'string', description: 'Exact script key from package.json "scripts" to run (required unless list_only is true).' },
          list_only: { type: 'boolean', description: 'Return the list of available package.json scripts without running anything.' },
          dir: { type: 'string', description: 'Optional relative workspace subdirectory containing package.json (defaults to profile defaultWorkspaceDir or project root).' },
          args: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1 }, description: 'Optional extra CLI arguments passed to the script (up to 20 single-line strings).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      async run({ script, list_only, dir, args, timeout_ms, detach_after_ms, max_output_chars, force }, ctx, deps) {
        const profile = deps.resolveActiveProfile();
        const { cwdAbs, relDir } = resolveNodeWorkspaceDir(deps, dir, profile);
        const pkgPath = path.join(cwdAbs, 'package.json');
        let pkg;
        try {
          pkg = JSON.parse(await fs.promises.readFile(pkgPath, 'utf8'));
        } catch (err) {
          throw new Error(`Could not read package.json in "${relDir || '.'}": ${err.message}`);
        }
        const scriptsObj = (pkg && pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)) ? pkg.scripts : {};
        const scriptNames = Object.keys(scriptsObj);
        const pm = profile?.nodeConfig?.packageManager || 'npm';
        if (list_only) {
          const lines = scriptNames.length
            ? scriptNames.map(k => `- ${k}: ${String(scriptsObj[k])}`).join('\n')
            : '(no scripts defined in package.json)';
          return {
            text: `package.json scripts (${relDir || '.'}, packageManager: ${pm}):\n${lines}`,
            meta: { listOnly: true, packageManager: pm, dir: relDir, count: scriptNames.length }
          };
        }
        if (typeof deps.pathGuard.assertWritable === 'function') deps.pathGuard.assertWritable(cwdAbs);
        const cleanScript = typeof script === 'string' ? script.trim() : '';
        if (!cleanScript || /[\r\n\0]/.test(cleanScript)) {
          throw new Error(`script is required (available: ${scriptNames.join(', ') || 'none'})`);
        }
        if (!Object.prototype.hasOwnProperty.call(scriptsObj, cleanScript)) {
          throw new Error(`Script "${cleanScript}" is not defined in package.json (available: ${scriptNames.join(', ') || 'none'})`);
        }
        const extraArgs = validateExtraCliArgs(args, 'args');
        const pmBin = await deps.runner.resolveProfileBinary(profile?.nodeConfig?.pmPath || pm, pm, 'Node.js / TS');
        const argv = buildNodeArgv('script', { pm, pmBin, script: cleanScript, extraArgs });
        return deps.runner.runStructuredCommand(argv, {
          toolLabel: `node_script:${cleanScript}`, binName: pmBin, profileLabel: 'Node.js / TS', settingKey: 'pmPath',
          cwd: cwdAbs, timeoutMs: timeout_ms, detachAfterMs: detach_after_ms, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { script: cleanScript, packageManager: pm, dir: relDir },
          ctx
        });
      }
    },
    {
      name: 'node_test',
    friendlyName: "Node Test",
    summary: "Run Node.js built-in tests (node --test) or the package manager test script.",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const runner = m.runner || a.runner || 'node';
      const pat = m.testNamePattern || a.test_name_pattern || '';
      const bits = [runner === 'pm' ? `${m.packageManager || 'npm'} test` : 'node --test', pat ? `filter: ${String(pat).slice(0, 35)}` : ''].filter(Boolean).join(' · ');
      return bits;
    },
      category: 'Node.js / TS',
      profileKinds: ['node'],
      profileExec: true,
      description: 'Run tests using Node\'s built-in test runner (node --test) or the configured package manager\'s test script (shell: false). Auto-detaches to background_job if it exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          runner: { type: 'string', enum: ['node', 'pm'], description: 'Test runner: "node" for `node --test` (default) or "pm" for `<packageManager> test`.' },
          paths: { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 }, description: 'Optional relative test file or directory paths inside the workspace (for runner="node").' },
          test_name_pattern: { type: 'string', description: 'Optional regex passed to `--test-name-pattern` (for runner="node").' },
          dir: { type: 'string', description: 'Optional relative workspace subdirectory (defaults to profile defaultWorkspaceDir or project root).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      async run({ runner = 'node', paths, test_name_pattern, dir, timeout_ms, detach_after_ms, max_output_chars, force }, ctx, deps) {
        const profile = deps.resolveActiveProfile();
        const { cwdAbs, relDir } = resolveNodeWorkspaceDir(deps, dir, profile);
        const pm = profile?.nodeConfig?.packageManager || 'npm';
        const validatedPaths = [];
        if (Array.isArray(paths) && paths.length) {
          for (const p of paths) {
            validatedPaths.push(resolveToolPathArg(deps.pathGuard, p, 'paths', { baseDir: cwdAbs, cwd: cwdAbs }).cliArg);
          }
        }
        let cleanPat = '';
        if (test_name_pattern !== undefined) {
          if (typeof test_name_pattern !== 'string' || !test_name_pattern.trim() || /[\r\n\0]/.test(test_name_pattern)) {
            throw new Error('test_name_pattern must be a single-line non-empty string');
          }
          cleanPat = test_name_pattern.trim();
        }
        const bin = runner === 'pm'
          ? await deps.runner.resolveProfileBinary(profile?.nodeConfig?.pmPath || pm, pm, 'Node.js / TS')
          : await deps.runner.resolveProfileBinary(profile?.nodeConfig?.nodePath, 'node', 'Node.js / TS');
        const argv = buildNodeArgv('test', {
          runner, nodeBin: bin, pmBin: bin, pm, paths: validatedPaths, testNamePattern: cleanPat
        });
        return deps.runner.runStructuredCommand(argv, {
          toolLabel: 'node_test', binName: bin, profileLabel: 'Node.js / TS', settingKey: runner === 'pm' ? 'pmPath' : 'nodePath',
          cwd: cwdAbs, timeoutMs: timeout_ms, detachAfterMs: detach_after_ms, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { runner, packageManager: pm, dir: relDir, testNamePattern: cleanPat, pathCount: validatedPaths.length },
          ctx
        });
      }
    },
    {
      name: 'node_typecheck',
    friendlyName: "TypeScript Typecheck",
    summary: "Run TypeScript type-checking via tsc --noEmit (Node.js / TS profile).",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const proj = m.project || a.project || '';
      return `tsc --noEmit${proj ? ` (${fileNameOf(proj)})` : ''}`;
    },
      category: 'Node.js / TS',
      profileKinds: ['node'],
      profileExec: true,
      description: 'Run TypeScript type-checking via `tsc --noEmit` using the workspace local TypeScript binary or configured package manager (shell: false).',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Optional relative path to tsconfig.json inside the project folder (-p <tsconfig>).' },
          dir: { type: 'string', description: 'Optional relative workspace subdirectory (defaults to profile defaultWorkspaceDir or project root).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      async run({ project, dir, timeout_ms, max_output_chars, force }, ctx, deps) {
        const profile = deps.resolveActiveProfile();
        const { cwdAbs, relDir } = resolveNodeWorkspaceDir(deps, dir, profile);
        const projParts = project ? resolveToolPathArg(deps.pathGuard, project, 'project', { baseDir: cwdAbs, cwd: cwdAbs }) : null;
        const pm = profile?.nodeConfig?.packageManager || 'npm';
        const localTsc = await resolveLocalNodeBin(deps, cwdAbs, 'tsc');
        const pmBin = localTsc ? '' : await deps.runner.resolveProfileBinary(profile?.nodeConfig?.pmPath || pm, pm, 'Node.js / TS');
        const argv = buildNodeArgv('typecheck', { localTsc, pm, pmBin, relProject: projParts?.cliArg || '' });
        return deps.runner.runStructuredCommand(argv, {
          toolLabel: 'node_typecheck', binName: localTsc || pmBin, profileLabel: 'Node.js / TS', settingKey: 'pmPath',
          cwd: cwdAbs, timeoutMs: timeout_ms, detachAfterMs: DEFAULT_DETACH_AFTER_MS, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { project: projParts?.displayRel || '', dir: relDir, packageManager: pm },
          ctx
        });
      }
    },
];

module.exports = {
  tools,
  resolveNodeWorkspaceDir,
  resolveLocalNodeBin,
  validateExtraCliArgs,
  buildNodeArgv
};
