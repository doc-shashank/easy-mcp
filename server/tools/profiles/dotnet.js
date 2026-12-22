'use strict';

const fs = require('fs');
const path = require('path');
const { resolveToolPathArg } = require('../shared/fs-helpers');
const { DEFAULT_DETACH_AFTER_MS } = require('../shared/runner');

  async function resolveDotnetBinary(profile) {
    const raw = (profile && profile.csharpConfig && typeof profile.csharpConfig.dotnetPath === 'string')
      ? profile.csharpConfig.dotnetPath.trim()
      : 'dotnet';
    const bin = raw || 'dotnet';
    if (/[\r\n\0]/.test(bin)) {
      throw new Error('Invalid dotnetPath configured in C# / .NET profile');
    }
    if (path.isAbsolute(bin)) {
      let st;
      try {
        st = await fs.promises.stat(bin);
      } catch {
        throw new Error(`dotnet executable not found at "${bin}" — verify dotnetPath in the C# / .NET profile settings.`);
      }
      if (!st.isFile()) {
        throw new Error(`Configured dotnetPath "${bin}" is not a file — verify dotnetPath in the C# / .NET profile settings.`);
      }
    }
    return bin;
  }

function resolveDotnetTargetParts(pathGuard, rawTarget, profile, { forMutation = false, cwd = null } = {}) {
  const picked = (rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim())
    ? String(rawTarget).trim()
    : String(profile?.csharpConfig?.defaultTarget || '').trim();
  if (!picked) return null;
  const resolved = resolveToolPathArg(pathGuard, picked, 'target', { forMutation, cwd });
  return resolved.displayRel === '.' ? null : resolved;
}

function resolveDotnetTarget(pathGuard, rawTarget, profile, { forMutation = false, cwd = null } = {}) {
  const parts = resolveDotnetTargetParts(pathGuard, rawTarget, profile, { forMutation, cwd });
  return parts ? parts.displayRel : null;
}

  function buildDotnetArgv(kind, opts = {}) {
    const bin = opts.dotnetBin || 'dotnet';
    const targetArgs = opts.relTarget ? [opts.relTarget] : [];
    if (kind === 'build') {
      const cfg = opts.configuration || 'Debug';
      const verb = opts.verbosity || 'minimal';
      return [
        bin, 'build', ...targetArgs, '--nologo', '-c', cfg, '-v', verb,
        ...(opts.noRestore ? ['--no-restore'] : [])
      ];
    }
    if (kind === 'test') {
      const cfg = opts.configuration || 'Debug';
      const verb = opts.verbosity || 'minimal';
      return [
        bin, 'test', ...targetArgs, '--nologo', '-c', cfg, '-v', verb,
        ...(opts.noBuild ? ['--no-build'] : []),
        ...(opts.filter ? ['--filter', opts.filter] : []),
        ...(opts.blameHangTimeout ? ['--blame-hang-timeout', opts.blameHangTimeout] : [])
      ];
    }
    if (kind === 'format') {
      const inc = Array.isArray(opts.include) && opts.include.length ? ['--include', ...opts.include] : [];
      return [
        bin, 'format', ...targetArgs,
        ...(opts.verifyNoChanges ? ['--verify-no-changes'] : []),
        ...(opts.severity ? ['--severity', opts.severity] : []),
        ...inc
      ];
    }
    if (kind === 'project') {
      const act = opts.action;
      if (act === 'restore') return [bin, 'restore', ...targetArgs];
      if (act === 'clean') return [bin, 'clean', ...targetArgs, '--nologo'];
      if (act === 'list_packages') return [bin, 'list', ...targetArgs, 'package', ...(opts.outdated ? ['--outdated'] : [])];
      if (act === 'list_references') return [bin, 'list', ...targetArgs, 'reference'];
      if (act === 'sln_list') return [bin, 'sln', ...targetArgs, 'list'];
      if (act === 'info') return [bin, '--info'];
      throw new Error(`Invalid dotnet_project action: ${act}`);
    }
    throw new Error(`Unknown dotnet argv kind: ${kind}`);
  }

async function runDotnetCommand(deps, argv, { toolLabel, dotnetBin, timeoutMs, detachAfterMs, maxOutputChars, force = false, metaExtra = {}, ctx } = {}) {
  return deps.runner.runStructuredCommand(argv, {
    toolLabel,
    binName: dotnetBin,
    profileLabel: 'C# / .NET',
    settingKey: 'dotnetPath',
    timeoutMs,
    detachAfterMs,
    maxOutputChars,
    force,
    metaExtra,
    ctx
  });
}

const tools = [
    {
      name: 'dotnet_build',
    friendlyName: ".NET Build",
    summary: "Build a .NET solution or project with structured flags (C# / .NET profile).",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const target = m.target || a.target || '';
      const cfg = m.configuration || a.configuration || '';
      const bits = [target ? fileNameOf(target) : '', cfg].filter(Boolean).join(' · ');
      return `dotnet build${bits ? ` (${bits})` : ''}`;
    },
      category: 'C# / .NET',
      profileKinds: ['csharp'],
      profileExec: true,
      description: 'Build a .NET solution or C# project using dotnet build (shell: false, structured flags). Auto-detaches to background_job if the build exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Optional relative path to a .sln, .slnx, or .csproj inside the project folder (defaults to profile defaultTarget or project root).' },
          configuration: { type: 'string', enum: ['Debug', 'Release'], description: 'Build configuration: "Debug" or "Release" (defaults to profile defaultConfiguration).' },
          no_restore: { type: 'boolean', description: 'Skip implicit NuGet restore (--no-restore).' },
          verbosity: { type: 'string', enum: ['quiet', 'minimal', 'normal', 'detailed'], description: 'MSBuild verbosity level (default "minimal").' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      async run({ target, configuration, no_restore, verbosity, timeout_ms, detach_after_ms, max_output_chars, force }, ctx, deps) {
        const profile = deps.resolveActiveProfile();
        const dotnetBin = await resolveDotnetBinary(profile);
        const targetParts = resolveDotnetTargetParts(deps.pathGuard, target, profile, { cwd: deps.getProjectRoot() });
        const cfg = configuration || profile?.csharpConfig?.defaultConfiguration || 'Debug';
        const verb = verbosity || 'minimal';
        const argv = buildDotnetArgv('build', { dotnetBin, relTarget: targetParts?.cliArg || null, configuration: cfg, noRestore: !!no_restore, verbosity: verb });
        return runDotnetCommand(deps, argv, {
          toolLabel: 'dotnet_build',
          dotnetBin,
          timeoutMs: timeout_ms,
          detachAfterMs: detach_after_ms,
          maxOutputChars: max_output_chars,
          force: !!force,
          metaExtra: { target: targetParts?.displayRel || '', configuration: cfg, noRestore: !!no_restore, verbosity: verb },
          ctx
        });
      }
    },
    {
      name: 'dotnet_test',
    friendlyName: ".NET Test",
    summary: "Run .NET unit tests with optional filter and hang detection (C# / .NET profile).",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const target = m.target || a.target || '';
      const filt = m.filter || a.filter || '';
      const bits = [target ? fileNameOf(target) : '', filt ? `filter: ${String(filt).slice(0, 40)}` : ''].filter(Boolean).join(' · ');
      return `dotnet test${bits ? ` (${bits})` : ''}`;
    },
      category: 'C# / .NET',
      profileKinds: ['csharp'],
      profileExec: true,
      description: 'Run .NET unit tests using dotnet test with optional test filter and hang timeout (shell: false). Auto-detaches to background_job if execution exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Optional relative path to a .sln, .slnx, or .csproj inside the project folder (defaults to profile defaultTarget or project root).' },
          filter: { type: 'string', description: 'Optional dotnet test --filter expression (single-line, no NUL bytes).' },
          configuration: { type: 'string', enum: ['Debug', 'Release'], description: 'Build/test configuration: "Debug" or "Release" (defaults to profile defaultConfiguration).' },
          no_build: { type: 'boolean', description: 'Skip building before running tests (--no-build).' },
          verbosity: { type: 'string', enum: ['quiet', 'minimal', 'normal', 'detailed'], description: 'Test runner verbosity level (default "minimal").' },
          blame_hang_timeout: { type: 'string', description: 'Optional per-test hang timeout such as "30s", "5000ms", or "2m" (--blame-hang-timeout).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      async run({ target, filter, configuration, no_build, verbosity, blame_hang_timeout, timeout_ms, detach_after_ms, max_output_chars, force }, ctx, deps) {
        const profile = deps.resolveActiveProfile();
        const dotnetBin = await resolveDotnetBinary(profile);
        const targetParts = resolveDotnetTargetParts(deps.pathGuard, target, profile, { cwd: deps.getProjectRoot() });
        const cfg = configuration || profile?.csharpConfig?.defaultConfiguration || 'Debug';
        const verb = verbosity || 'minimal';
        if (filter !== undefined) {
          if (typeof filter !== 'string' || !filter.trim() || /[\r\n\0]/.test(filter)) {
            throw new Error('filter must be a single-line non-empty string without NUL bytes');
          }
        }
        if (blame_hang_timeout !== undefined) {
          if (typeof blame_hang_timeout !== 'string' || !/^\d+(ms|s|m)$/.test(blame_hang_timeout.trim())) {
            throw new Error('blame_hang_timeout must match /^\\d+(ms|s|m)$/ (e.g. "30s", "5000ms", "2m")');
          }
        }
        const argv = buildDotnetArgv('test', {
          dotnetBin,
          relTarget: targetParts?.cliArg || null,
          configuration: cfg,
          verbosity: verb,
          noBuild: !!no_build,
          filter: filter ? filter.trim() : '',
          blameHangTimeout: blame_hang_timeout ? blame_hang_timeout.trim() : ''
        });
        return runDotnetCommand(deps, argv, {
          toolLabel: 'dotnet_test',
          dotnetBin,
          timeoutMs: timeout_ms,
          detachAfterMs: detach_after_ms,
          maxOutputChars: max_output_chars,
          force: !!force,
          metaExtra: { target: targetParts?.displayRel || '', configuration: cfg, filter: filter ? filter.trim() : '', noBuild: !!no_build },
          ctx
        });
      }
    },
    {
      name: 'dotnet_format',
    friendlyName: ".NET Format",
    summary: "Format or verify C# code style via dotnet format (C# / .NET profile).",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const target = m.target || a.target || '';
      const verify = (m.verifyNoChanges ?? a.verify_no_changes) ? 'verify' : '';
      const bits = [target ? fileNameOf(target) : '', verify].filter(Boolean).join(' · ');
      return `dotnet format${bits ? ` (${bits})` : ''}`;
    },
      category: 'C# / .NET',
      profileKinds: ['csharp'],
      profileExec: true,
      description: 'Format C# code or verify formatting compliance with dotnet format (shell: false).',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Optional relative path to a .sln, .slnx, or .csproj inside the project folder (defaults to profile defaultTarget or project root).' },
          verify_no_changes: { type: 'boolean', description: 'Check formatting without modifying files (--verify-no-changes).' },
          severity: { type: 'string', enum: ['info', 'warn', 'error'], description: 'Minimum diagnostic severity to fix or report ("info", "warn", or "error").' },
          include: {
            type: 'array',
            maxItems: 25,
            items: { type: 'string', minLength: 1 },
            description: 'Optional list of up to 25 relative file or directory paths to include (--include).'
          },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      async run({ target, verify_no_changes, severity, include, timeout_ms, max_output_chars, force }, ctx, deps) {
        const profile = deps.resolveActiveProfile();
        const dotnetBin = await resolveDotnetBinary(profile);
        const forMutation = !verify_no_changes;
        const cwd = deps.getProjectRoot();
        const targetParts = resolveDotnetTargetParts(deps.pathGuard, target, profile, { forMutation, cwd });
        const validatedIncludes = [];
        if (Array.isArray(include) && include.length) {
          for (const rawInc of include) {
            validatedIncludes.push(resolveToolPathArg(deps.pathGuard, rawInc, 'include', { forMutation, cwd }).cliArg);
          }
        }
        const argv = buildDotnetArgv('format', {
          dotnetBin,
          relTarget: targetParts?.cliArg || null,
          verifyNoChanges: !!verify_no_changes,
          severity: severity || '',
          include: validatedIncludes
        });
        return runDotnetCommand(deps, argv, {
          toolLabel: 'dotnet_format',
          dotnetBin,
          timeoutMs: timeout_ms,
          detachAfterMs: DEFAULT_DETACH_AFTER_MS,
          maxOutputChars: max_output_chars,
          force: !!force,
          metaExtra: { target: targetParts?.displayRel || '', verifyNoChanges: !!verify_no_changes, severity: severity || '', includeCount: validatedIncludes.length },
          ctx
        });
      }
    },
    {
      name: 'dotnet_project',
    friendlyName: ".NET Project",
    summary: "Run dotnet restore, clean, package/reference inspection, sln list, or SDK info.",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const act = m.action || a.action || '';
      const target = m.target || a.target || '';
      return `dotnet ${act || 'project'}${target ? ` (${fileNameOf(target)})` : ''}`;
    },
      category: 'C# / .NET',
      profileKinds: ['csharp'],
      profileExec: true,
      description: 'Inspect or maintain .NET projects: restore, clean, list_packages (with optional outdated), list_references, sln_list, or info.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['restore', 'clean', 'list_packages', 'list_references', 'sln_list', 'info'], description: 'Project action to run: restore, clean, list_packages, list_references, sln_list, or info.' },
          target: { type: 'string', description: 'Optional relative path to a .sln, .slnx, or .csproj inside the project folder (ignored for action="info").' },
          outdated: { type: 'boolean', description: 'Show outdated NuGet packages (valid only for action="list_packages").' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        },
        required: ['action']
      },
      async run({ action, target, outdated, timeout_ms, max_output_chars, force }, ctx, deps) {
        if (outdated && action !== 'list_packages') {
          throw new Error('outdated is only supported when action="list_packages"');
        }
        const profile = deps.resolveActiveProfile();
        const dotnetBin = await resolveDotnetBinary(profile);
        const forMutation = action === 'restore' || action === 'clean';
        const targetParts = action === 'info' ? null : resolveDotnetTargetParts(deps.pathGuard, target, profile, { forMutation, cwd: deps.getProjectRoot() });
        const argv = buildDotnetArgv('project', {
          dotnetBin,
          action,
          relTarget: targetParts?.cliArg || null,
          outdated: !!outdated
        });
        return runDotnetCommand(deps, argv, {
          toolLabel: `dotnet_project:${action}`,
          dotnetBin,
          timeoutMs: timeout_ms,
          detachAfterMs: DEFAULT_DETACH_AFTER_MS,
          maxOutputChars: max_output_chars,
          force: !!force,
          metaExtra: { action, target: targetParts?.displayRel || '', outdated: !!outdated },
          ctx
        });
      }
    },
];

module.exports = {
  tools,
  resolveDotnetBinary,
  resolveDotnetTarget,
  buildDotnetArgv,
  runDotnetCommand
};
