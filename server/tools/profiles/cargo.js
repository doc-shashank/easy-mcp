'use strict';

const { resolveToolPathArg } = require('../shared/fs-helpers');
const { DEFAULT_DETACH_AFTER_MS } = require('../shared/runner');

  function validateCargoIdent(raw, fieldName) {
    if (raw === undefined || raw === null || raw === '') return '';
    if (typeof raw !== 'string') throw new Error(`${fieldName} must be a string`);
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(trimmed)) {
      throw new Error(`Invalid ${fieldName} "${trimmed}": must start with a letter/digit and contain only letters, digits, ".", "_", or "-"`);
    }
    return trimmed;
  }

  function validateCargoFeatures(features) {
    if (!Array.isArray(features) || !features.length) return [];
    const out = [];
    for (const f of features.slice(0, 25)) {
      if (typeof f !== 'string' || !f.trim() || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(f.trim())) {
        throw new Error(`Invalid Cargo feature name: ${JSON.stringify(f)}`);
      }
      out.push(f.trim());
    }
    return out;
  }

function resolveCargoManifestParts(pathGuard, rawManifest, profile, { forMutation = false, cwd = null } = {}) {
  const picked = (rawManifest !== undefined && rawManifest !== null && String(rawManifest).trim())
    ? String(rawManifest).trim()
    : String(profile?.rustConfig?.defaultManifestPath || '').trim();
  if (!picked) return null;
  const resolved = resolveToolPathArg(pathGuard, picked, 'manifest_path', { forMutation, cwd });
  return resolved.displayRel === '.' ? null : resolved;
}

function resolveCargoManifest(pathGuard, rawManifest, profile, { forMutation = false, cwd = null } = {}) {
  const parts = resolveCargoManifestParts(pathGuard, rawManifest, profile, { forMutation, cwd });
  return parts ? parts.displayRel : null;
}

  function buildCargoArgv(kind, opts = {}) {
    const bin = opts.cargoBin || 'cargo';
    const manifestArgs = opts.relManifest ? ['--manifest-path', opts.relManifest] : [];
    const pkgArgs = opts.package ? ['-p', opts.package] : [];
    const featArgs = [
      ...(opts.noDefaultFeatures ? ['--no-default-features'] : []),
      ...(Array.isArray(opts.features) && opts.features.length ? ['--features', opts.features.join(',')] : [])
    ];
    if (kind === 'check') {
      return [
        bin, 'check', ...manifestArgs, ...pkgArgs,
        ...(opts.release ? ['--release'] : []),
        ...(opts.allTargets ? ['--all-targets'] : []),
        ...featArgs
      ];
    }
    if (kind === 'build') {
      return [
        bin, 'build', ...manifestArgs, ...pkgArgs,
        ...(opts.bin ? ['--bin', opts.bin] : []),
        ...(opts.release ? ['--release'] : []),
        ...featArgs
      ];
    }
    if (kind === 'test') {
      return [
        bin, 'test', ...manifestArgs, ...pkgArgs,
        ...(opts.release ? ['--release'] : []),
        ...(opts.libOnly ? ['--lib'] : []),
        ...(opts.filter ? [opts.filter] : []),
        ...(opts.nocapture ? ['--', '--nocapture'] : [])
      ];
    }
    if (kind === 'lint') {
      const act = opts.action || 'clippy';
      if (act === 'fmt_check') return [bin, 'fmt', ...manifestArgs, ...pkgArgs, '--check'];
      if (act === 'fmt') return [bin, 'fmt', ...manifestArgs, ...pkgArgs];
      if (act === 'clippy') {
        return [
          bin, 'clippy', ...manifestArgs, ...pkgArgs,
          ...(opts.allTargets ? ['--all-targets'] : []),
          ...(opts.denyWarnings ? ['--', '-D', 'warnings'] : [])
        ];
      }
      throw new Error(`Invalid cargo_lint action: ${act}`);
    }
    throw new Error(`Unknown cargo argv kind: ${kind}`);
  }

const tools = [
    {
      name: 'cargo_check',
    friendlyName: "Cargo Check",
    summary: "Type-check a Rust crate or workspace via cargo check (Rust / Cargo profile).",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const pkg = m.package || a.package || '';
      const rel = (m.release ?? a.release) ? 'release' : '';
      const bits = [pkg, rel].filter(Boolean).join(' · ');
      return `cargo check${bits ? ` (${bits})` : ''}`;
    },
      category: 'Rust / Cargo',
      profileKinds: ['rust'],
      profileExec: true,
      description: 'Type-check a Rust crate or workspace using cargo check (shell: false, structured flags). Auto-detaches to background_job if it exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          manifest_path: { type: 'string', description: 'Optional relative path to Cargo.toml inside the project folder (defaults to profile defaultManifestPath or workspace root).' },
          package: { type: 'string', description: 'Optional workspace package name (-p <package>).' },
          release: { type: 'boolean', description: 'Check in release profile (--release; defaults to profile defaultRelease).' },
          all_targets: { type: 'boolean', description: 'Check all targets including tests, benches, and examples (--all-targets; defaults to profile allTargets).' },
          features: { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 }, description: 'Optional list of Cargo features to activate (--features).' },
          no_default_features: { type: 'boolean', description: 'Disable default Cargo features (--no-default-features).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      async run({ manifest_path, package: pkg, release, all_targets, features, no_default_features, timeout_ms, detach_after_ms, max_output_chars, force }, ctx, deps) {
        const profile = deps.resolveActiveProfile();
        const cargoBin = await deps.runner.resolveProfileBinary(profile?.rustConfig?.cargoPath, 'cargo', 'Rust / Cargo');
        const manifestParts = resolveCargoManifestParts(deps.pathGuard, manifest_path, profile, { cwd: deps.getProjectRoot() });
        const effRelease = release !== undefined ? !!release : !!profile?.rustConfig?.defaultRelease;
        const effAllTargets = all_targets !== undefined ? !!all_targets : !!profile?.rustConfig?.allTargets;
        const cleanPkg = validateCargoIdent(pkg, 'package');
        const cleanFeats = validateCargoFeatures(features);
        const argv = buildCargoArgv('check', {
          cargoBin, relManifest: manifestParts?.cliArg || null, package: cleanPkg, release: effRelease, allTargets: effAllTargets, features: cleanFeats, noDefaultFeatures: !!no_default_features
        });
        return deps.runner.runStructuredCommand(argv, {
          toolLabel: 'cargo_check', binName: cargoBin, profileLabel: 'Rust / Cargo', settingKey: 'cargoPath',
          timeoutMs: timeout_ms, detachAfterMs: detach_after_ms, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { manifestPath: manifestParts?.displayRel || '', package: cleanPkg, release: effRelease, allTargets: effAllTargets },
          ctx
        });
      }
    },
    {
      name: 'cargo_build',
    friendlyName: "Cargo Build",
    summary: "Compile a Rust crate or binary target via cargo build (Rust / Cargo profile).",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const pkg = m.package || a.package || m.bin || a.bin || '';
      const rel = (m.release ?? a.release) ? 'release' : '';
      const bits = [pkg, rel].filter(Boolean).join(' · ');
      return `cargo build${bits ? ` (${bits})` : ''}`;
    },
      category: 'Rust / Cargo',
      profileKinds: ['rust'],
      profileExec: true,
      description: 'Compile a Rust crate, workspace package, or binary target using cargo build (shell: false, structured flags). Auto-detaches to background_job if it exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          manifest_path: { type: 'string', description: 'Optional relative path to Cargo.toml inside the project folder.' },
          package: { type: 'string', description: 'Optional workspace package name (-p <package>).' },
          bin: { type: 'string', description: 'Optional binary target name (--bin <name>).' },
          release: { type: 'boolean', description: 'Build optimized release artifacts (--release; defaults to profile defaultRelease).' },
          features: { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 }, description: 'Optional list of Cargo features to activate (--features).' },
          no_default_features: { type: 'boolean', description: 'Disable default Cargo features (--no-default-features).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      async run({ manifest_path, package: pkg, bin, release, features, no_default_features, timeout_ms, detach_after_ms, max_output_chars, force }, ctx, deps) {
        const profile = deps.resolveActiveProfile();
        const cargoBin = await deps.runner.resolveProfileBinary(profile?.rustConfig?.cargoPath, 'cargo', 'Rust / Cargo');
        const manifestParts = resolveCargoManifestParts(deps.pathGuard, manifest_path, profile, { cwd: deps.getProjectRoot() });
        const effRelease = release !== undefined ? !!release : !!profile?.rustConfig?.defaultRelease;
        const cleanPkg = validateCargoIdent(pkg, 'package');
        const cleanBin = validateCargoIdent(bin, 'bin');
        const cleanFeats = validateCargoFeatures(features);
        const argv = buildCargoArgv('build', {
          cargoBin, relManifest: manifestParts?.cliArg || null, package: cleanPkg, bin: cleanBin, release: effRelease, features: cleanFeats, noDefaultFeatures: !!no_default_features
        });
        return deps.runner.runStructuredCommand(argv, {
          toolLabel: 'cargo_build', binName: cargoBin, profileLabel: 'Rust / Cargo', settingKey: 'cargoPath',
          timeoutMs: timeout_ms, detachAfterMs: detach_after_ms, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { manifestPath: manifestParts?.displayRel || '', package: cleanPkg, bin: cleanBin, release: effRelease },
          ctx
        });
      }
    },
    {
      name: 'cargo_test',
    friendlyName: "Cargo Test",
    summary: "Run Rust unit and integration tests via cargo test (Rust / Cargo profile).",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const pkg = m.package || a.package || '';
      const filt = m.filter || a.filter || '';
      const bits = [pkg, filt ? `filter: ${String(filt).slice(0, 40)}` : ''].filter(Boolean).join(' · ');
      return `cargo test${bits ? ` (${bits})` : ''}`;
    },
      category: 'Rust / Cargo',
      profileKinds: ['rust'],
      profileExec: true,
      description: 'Run Rust unit and integration tests using cargo test (shell: false). Auto-detaches to background_job if it exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          manifest_path: { type: 'string', description: 'Optional relative path to Cargo.toml inside the project folder.' },
          package: { type: 'string', description: 'Optional workspace package name (-p <package>).' },
          filter: { type: 'string', description: 'Optional test name filter passed to cargo test (single-line, must not start with "-").' },
          release: { type: 'boolean', description: 'Run tests in release mode (--release; defaults to profile defaultRelease).' },
          nocapture: { type: 'boolean', description: 'Show test stdout/stderr directly (-- --nocapture).' },
          lib_only: { type: 'boolean', description: 'Run only library unit tests (--lib).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      async run({ manifest_path, package: pkg, filter, release, nocapture, lib_only, timeout_ms, detach_after_ms, max_output_chars, force }, ctx, deps) {
        const profile = deps.resolveActiveProfile();
        const cargoBin = await deps.runner.resolveProfileBinary(profile?.rustConfig?.cargoPath, 'cargo', 'Rust / Cargo');
        const manifestParts = resolveCargoManifestParts(deps.pathGuard, manifest_path, profile, { cwd: deps.getProjectRoot() });
        const effRelease = release !== undefined ? !!release : !!profile?.rustConfig?.defaultRelease;
        const cleanPkg = validateCargoIdent(pkg, 'package');
        let cleanFilter = '';
        if (filter !== undefined) {
          if (typeof filter !== 'string' || !filter.trim() || /[\r\n\0]/.test(filter) || filter.trim().startsWith('-')) {
            throw new Error('filter must be a single-line non-empty string not starting with "-"');
          }
          cleanFilter = filter.trim();
        }
        const argv = buildCargoArgv('test', {
          cargoBin, relManifest: manifestParts?.cliArg || null, package: cleanPkg, filter: cleanFilter, release: effRelease, nocapture: !!nocapture, libOnly: !!lib_only
        });
        return deps.runner.runStructuredCommand(argv, {
          toolLabel: 'cargo_test', binName: cargoBin, profileLabel: 'Rust / Cargo', settingKey: 'cargoPath',
          timeoutMs: timeout_ms, detachAfterMs: detach_after_ms, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { manifestPath: manifestParts?.displayRel || '', package: cleanPkg, filter: cleanFilter, release: effRelease, nocapture: !!nocapture },
          ctx
        });
      }
    },
    {
      name: 'cargo_lint',
    friendlyName: "Cargo Clippy / Fmt",
    summary: "Run cargo clippy lints or cargo fmt check/format (Rust / Cargo profile).",
    annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},
    formatSummary(a, m, { fileNameOf }) {
      const act = m.action || a.action || 'clippy';
      const pkg = m.package || a.package || '';
      return `cargo ${act}${pkg ? ` (${pkg})` : ''}`;
    },
      category: 'Rust / Cargo',
      profileKinds: ['rust'],
      profileExec: true,
      description: 'Run Rust linting or formatting via cargo clippy, cargo fmt --check, or cargo fmt (shell: false).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['clippy', 'fmt_check', 'fmt'], description: 'Lint/format action: "clippy" (default), "fmt_check", or "fmt".' },
          manifest_path: { type: 'string', description: 'Optional relative path to Cargo.toml inside the project folder.' },
          package: { type: 'string', description: 'Optional workspace package name (-p <package>).' },
          all_targets: { type: 'boolean', description: 'For clippy: lint all targets (--all-targets; defaults to profile allTargets).' },
          deny_warnings: { type: 'boolean', description: 'For clippy: treat warnings as errors (-- -D warnings).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      async run({ action = 'clippy', manifest_path, package: pkg, all_targets, deny_warnings, timeout_ms, max_output_chars, force }, ctx, deps) {
        const profile = deps.resolveActiveProfile();
        const cargoBin = await deps.runner.resolveProfileBinary(profile?.rustConfig?.cargoPath, 'cargo', 'Rust / Cargo');
        const forMutation = action === 'fmt';
        const manifestParts = resolveCargoManifestParts(deps.pathGuard, manifest_path, profile, { forMutation, cwd: deps.getProjectRoot() });
        const cleanPkg = validateCargoIdent(pkg, 'package');
        const effAllTargets = all_targets !== undefined ? !!all_targets : !!profile?.rustConfig?.allTargets;
        const argv = buildCargoArgv('lint', {
          cargoBin, action, relManifest: manifestParts?.cliArg || null, package: cleanPkg, allTargets: effAllTargets, denyWarnings: !!deny_warnings
        });
        return deps.runner.runStructuredCommand(argv, {
          toolLabel: `cargo_lint:${action}`, binName: cargoBin, profileLabel: 'Rust / Cargo', settingKey: 'cargoPath',
          timeoutMs: timeout_ms, detachAfterMs: DEFAULT_DETACH_AFTER_MS, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { action, manifestPath: manifestParts?.displayRel || '', package: cleanPkg, denyWarnings: !!deny_warnings },
          ctx
        });
      }
    },
];

module.exports = {
  tools,
  validateCargoIdent,
  validateCargoFeatures,
  resolveCargoManifest,
  buildCargoArgv
};
