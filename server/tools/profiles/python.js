'use strict';

const { resolveToolPathArg } = require('../shared/fs-helpers');
const { DEFAULT_DETACH_AFTER_MS } = require('../shared/runner');

  function validateSingleLineOpt(val, fieldName) {
    if (val === undefined || val === null || val === '') return '';
    if (typeof val !== 'string' || !val.trim() || /[\r\n\0]/.test(val) || val.length > 200) {
      throw new Error(`${fieldName} must be a single-line non-empty string <= 200 chars`);
    }
    return val.trim();
  }

  function buildPythonArgv(kind, opts = {}) {
    const py = opts.pythonBin || 'python';
    const paths = Array.isArray(opts.paths) ? opts.paths : [];
    if (kind === 'test') {
      return [
        py, '-m', 'pytest',
        ...(opts.verbose ? ['-v'] : []),
        ...(opts.kExpr ? ['-k', opts.kExpr] : []),
        ...(opts.marker ? ['-m', opts.marker] : []),
        ...(opts.maxfail ? [`--maxfail=${Math.max(1, Math.round(Number(opts.maxfail)))}`] : []),
        ...paths
      ];
    }
    if (kind === 'lint') {
      const act = opts.action || 'check';
      if (act === 'format_check') return [py, '-m', 'ruff', 'format', '--check', ...paths];
      if (act === 'format') return [py, '-m', 'ruff', 'format', ...paths];
      if (act === 'check') return [py, '-m', 'ruff', 'check', ...(opts.fix ? ['--fix'] : []), ...paths];
      throw new Error(`Invalid python_lint action: ${act}`);
    }
    if (kind === 'typecheck') {
      const tc = opts.tool === 'mypy' ? 'mypy' : 'pyright';
      return [py, '-m', tc, ...paths];
    }
    throw new Error(`Unknown python argv kind: ${kind}`);
  }

const tools = [
    {
      name: 'python_test',
    friendlyName: "Python Pytest",
    summary: "Run Python tests via python -m pytest with optional path, -k, or -m filters.",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const k = m.kExpr || a.k_expr || '';
      const paths = Array.isArray(m.paths) && m.paths.length ? m.paths.map(fileNameOf).slice(0, 2).join(', ') : '';
      const bits = [paths, k ? `-k ${String(k).slice(0, 35)}` : ''].filter(Boolean).join(' · ');
      return `pytest${bits ? ` (${bits})` : ''}`;
    },
      category: 'Python',
      profileKinds: ['python'],
      profileExec: true,
      description: 'Run Python tests via `<python> -m pytest` with optional paths, -k expression, marker, and maxfail (shell: false). Auto-detaches to background_job if it exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          paths: { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 }, description: 'Optional relative test files or directories (defaults to profile defaultTestPath if set).' },
          k_expr: { type: 'string', description: 'Optional pytest -k substring/expression filter (single-line).' },
          marker: { type: 'string', description: 'Optional pytest -m marker expression (single-line).' },
          maxfail: { type: 'integer', minimum: 1, maximum: 1000, description: 'Stop after N failures (--maxfail=N).' },
          verbose: { type: 'boolean', description: 'Enable verbose pytest output (-v).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      async run({ paths, k_expr, marker, maxfail, verbose, timeout_ms, detach_after_ms, max_output_chars, force }, ctx, deps) {
        const profile = deps.resolveActiveProfile();
        const pythonBin = await deps.runner.resolveProfileBinary(profile?.pythonConfig?.pythonPath, 'python', 'Python');
        const cwd = deps.getProjectRoot();
        const cliPaths = [];
        const displayPaths = [];
        if (Array.isArray(paths) && paths.length) {
          for (const p of paths) {
            const r = resolveToolPathArg(deps.pathGuard, p, 'paths', { cwd });
            cliPaths.push(r.cliArg);
            displayPaths.push(r.displayRel);
          }
        } else if (profile?.pythonConfig?.defaultTestPath) {
          const r = resolveToolPathArg(deps.pathGuard, profile.pythonConfig.defaultTestPath, 'defaultTestPath', { cwd });
          cliPaths.push(r.cliArg);
          displayPaths.push(r.displayRel);
        }
        const cleanK = validateSingleLineOpt(k_expr, 'k_expr');
        const cleanM = validateSingleLineOpt(marker, 'marker');
        const argv = buildPythonArgv('test', {
          pythonBin, paths: cliPaths, kExpr: cleanK, marker: cleanM, maxfail, verbose: !!verbose
        });
        return deps.runner.runStructuredCommand(argv, {
          toolLabel: 'python_test', binName: pythonBin, profileLabel: 'Python', settingKey: 'pythonPath',
          timeoutMs: timeout_ms, detachAfterMs: detach_after_ms, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { paths: displayPaths, kExpr: cleanK, marker: cleanM, verbose: !!verbose },
          ctx
        });
      }
    },
    {
      name: 'python_lint',
    friendlyName: "Python Ruff Lint / Fmt",
    summary: "Run ruff check or ruff format check/apply via python -m ruff (Python profile).",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const act = m.action || a.action || 'check';
      const fix = (m.fix ?? a.fix) ? ' --fix' : '';
      return `ruff ${act}${fix}`;
    },
      category: 'Python',
      profileKinds: ['python'],
      profileExec: true,
      description: 'Run Ruff linter or formatter via `<python> -m ruff` (check, format_check, or format; shell: false).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['check', 'format_check', 'format'], description: 'Ruff action: "check" (default), "format_check", or "format".' },
          paths: { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 }, description: 'Optional relative files or directories inside the project folder.' },
          fix: { type: 'boolean', description: 'For action="check": auto-fix safe lint violations (--fix).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      async run({ action = 'check', paths, fix, timeout_ms, max_output_chars, force }, ctx, deps) {
        if (fix && action !== 'check') {
          throw new Error('fix is only supported when action="check"');
        }
        const profile = deps.resolveActiveProfile();
        const pythonBin = await deps.runner.resolveProfileBinary(profile?.pythonConfig?.pythonPath, 'python', 'Python');
        const forMutation = action === 'format' || !!fix;
        const cwd = deps.getProjectRoot();
        const cliPaths = [];
        const displayPaths = [];
        if (Array.isArray(paths) && paths.length) {
          for (const p of paths) {
            const r = resolveToolPathArg(deps.pathGuard, p, 'paths', { forMutation, cwd });
            cliPaths.push(r.cliArg);
            displayPaths.push(r.displayRel);
          }
        }
        const argv = buildPythonArgv('lint', {
          pythonBin, action, paths: cliPaths, fix: !!fix
        });
        return deps.runner.runStructuredCommand(argv, {
          toolLabel: `python_lint:${action}`, binName: pythonBin, profileLabel: 'Python', settingKey: 'pythonPath',
          timeoutMs: timeout_ms, detachAfterMs: DEFAULT_DETACH_AFTER_MS, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { action, paths: displayPaths, fix: !!fix },
          ctx
        });
      }
    },
    {
      name: 'python_typecheck',
    friendlyName: "Python Typecheck",
    summary: "Run static type-checking via pyright or mypy (Python profile).",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const tc = m.tool || a.tool || 'pyright';
      return `python ${tc}`;
    },
      category: 'Python',
      profileKinds: ['python'],
      profileExec: true,
      description: 'Run Python static type-checking via `<python> -m pyright` or `<python> -m mypy` (shell: false).',
      inputSchema: {
        type: 'object',
        properties: {
          tool: { type: 'string', enum: ['pyright', 'mypy'], description: 'Typechecker module to invoke (defaults to profile pythonConfig.typechecker).' },
          paths: { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 }, description: 'Optional relative files or directories inside the project folder.' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      async run({ tool, paths, timeout_ms, max_output_chars, force }, ctx, deps) {
        const profile = deps.resolveActiveProfile();
        const pythonBin = await deps.runner.resolveProfileBinary(profile?.pythonConfig?.pythonPath, 'python', 'Python');
        const tc = tool || profile?.pythonConfig?.typechecker || 'pyright';
        const cwd = deps.getProjectRoot();
        const cliPaths = [];
        const displayPaths = [];
        if (Array.isArray(paths) && paths.length) {
          for (const p of paths) {
            const r = resolveToolPathArg(deps.pathGuard, p, 'paths', { cwd });
            cliPaths.push(r.cliArg);
            displayPaths.push(r.displayRel);
          }
        }
        const argv = buildPythonArgv('typecheck', { pythonBin, tool: tc, paths: cliPaths });
        return deps.runner.runStructuredCommand(argv, {
          toolLabel: `python_typecheck:${tc}`, binName: pythonBin, profileLabel: 'Python', settingKey: 'pythonPath',
          timeoutMs: timeout_ms, detachAfterMs: DEFAULT_DETACH_AFTER_MS, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { tool: tc, paths: displayPaths },
          ctx
        });
      }
    },
];

module.exports = {
  tools,
  validateSingleLineOpt,
  buildPythonArgv
};
