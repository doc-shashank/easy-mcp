'use strict';

const fs = require('fs');
const { ScopeError, codedError } = require('../../security');
const { scopeAllowsShell } = require('../../auth/scopes');
const { normalizePresetSpec } = require('../../presets');
const { stripAnsi, sliceCommandOutput, formatWrappedCommandOutput } = require('../shared/output');
const { MIN_DETACH_AFTER_MS, MAX_DETACH_AFTER_MS, DEFAULT_DETACH_AFTER_MS, clampDetachAfterMs, formatDurationMs } = require('../shared/runner');

async function resolveShellCwdAsync(deps, rawCwd) {
  if (rawCwd === undefined || rawCwd === null || !String(rawCwd).trim()) {
    return { cwdAbs: deps.getProjectRoot(), cwdRel: '.' };
  }
  const trimmed = String(rawCwd).trim();
  const cwdAbs = deps.pathGuard.resolveInProject(trimmed);
  deps.pathGuard.assertNotSensitive(cwdAbs);
  let st;
  try {
    st = await fs.promises.stat(cwdAbs);
  } catch (err) {
    throw deps.fs.wrapFsErr(err, trimmed);
  }
  if (!st.isDirectory()) {
    throw codedError('VALIDATION_ERROR', `cwd is not a directory: ${trimmed}`);
  }
  return { cwdAbs, cwdRel: deps.pathGuard.relOf(cwdAbs) };
}

const tools = [
    {
      name: 'execute_command',

      friendlyName: "Execute Command",

      summary: "Run a shell command inside the project folder (requires Shell ON).",

      suggestProfileExecAlternatives: true,

      annotations: {"readOnlyHint":false,"destructiveHint":true,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const cmd = String(m.command ?? a.command ?? '').slice(0, 80);
      return cmd ? `Ran Command: ${cmd}` : 'Ran Command';

      },
      category: 'Shell',
      description: 'Run a shell command in the project folder (pass shell: "powershell" on Windows for pipes/regexes/quoting; note that it falls back to Windows PowerShell 5.1 when pwsh is unavailable, where "&&" is invalid — use ";" or shell: "cmd"). Mandatory auto-detach: commands running past detach_after_ms (default 20s, max 25s, cannot be disabled) detach to background_job — poll background_job(action: "status", id) instead of re-running. For dev servers/watchers, call background_job(action: "start") directly. Identical duplicate calls coalesce automatically (pass force: true to bypass).',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', minLength: 1, description: 'Shell command string to execute in the project root (or cwd if specified).' },
          cwd: { type: 'string', description: 'Optional working directory relative to the project root or a mounted @alias root (jail-checked).' },
          timeout_ms: { type: 'number', description: 'Optional hard timeout in milliseconds (1–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 20000; cannot be disabled).' },
          shell: { type: 'string', enum: ['auto', 'powershell', 'cmd', 'sh', 'bash'], description: 'Optional shell override ("auto", "powershell", "cmd", "sh", "bash"). Use "powershell" on Windows for quoted regexes/pipes (uses Windows PowerShell 5.1 if pwsh is absent — chain statements with ";" instead of "&&", or use "cmd").' },
          max_output_chars: { type: 'number', description: 'Optional max output chars before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        },
        required: ['command']
      },
      shell: true,
      async run({ command, cwd, timeout_ms, detach_after_ms, shell, max_output_chars, force }, ctx, deps) {
        if (!String(command).trim()) throw new Error('command must be a non-empty string');
        if (timeout_ms !== undefined && (!Number.isFinite(timeout_ms) || timeout_ms < 1 || timeout_ms > 600000)) {
          throw new Error('timeout_ms must be a number between 1 and 600000');
        }
        if (detach_after_ms !== undefined && (!Number.isFinite(detach_after_ms) || detach_after_ms < MIN_DETACH_AFTER_MS || detach_after_ms > MAX_DETACH_AFTER_MS)) {
          throw new Error(`detach_after_ms must be a number between ${MIN_DETACH_AFTER_MS} and ${MAX_DETACH_AFTER_MS} (cannot be disabled)`);
        }
        if (max_output_chars !== undefined && (!Number.isInteger(max_output_chars) || max_output_chars < 2000 || max_output_chars > 60000)) {
          throw new Error('max_output_chars must be an integer between 2000 and 60000');
        }
        const { cwdAbs, cwdRel } = await resolveShellCwdAsync(deps, cwd);
        const cwdMeta = cwdRel && cwdRel !== '.' ? { cwd: cwdRel } : {};
        const effTimeout = timeout_ms !== undefined ? timeout_ms : 120000;
        const effDetach = clampDetachAfterMs(detach_after_ms);
        const effMaxOut = max_output_chars !== undefined ? max_output_chars : 20000;
        const r = await deps.runner.runCommand(command, effTimeout, effDetach, timeout_ms !== undefined, {
          signal: ctx?.signal || null,
          shell: shell || 'auto',
          appendLiveOutput: ctx?.appendLiveOutput || null,
          onDetachedJob: ctx?.onDetachedJob || null,
          force: !!force,
          cwd: cwdAbs,
          cwdRel
        });
        const warnPrefix = r.overlapWarning ? `${r.overlapWarning}\n\n` : '';
        if (r.coalesced && r.running) {
          const prefix = r.jobId
            ? `[Coalesced: exact same command is already running as ${r.jobId} (pid ${r.pid}, started ${formatDurationMs(r.elapsedMs)} ago). Poll background_job(action: "status", id: "${r.jobId}") instead of re-running, or pass force: true.]\n\nPartial output so far:\n`
            : `[Coalesced: exact same command is already running (pid ${r.pid ?? 'unknown'}, started ${formatDurationMs(r.elapsedMs)} ago). Wait for it to finish or inspect background_job(action: "list"), or pass force: true.]\n\nPartial output so far:\n`;
          const text = formatWrappedCommandOutput(prefix, r.output, effMaxOut, '(no output yet)', deps.redactSecrets);
          return { text, meta: { command, ...cwdMeta, coalesced: true, detached: true, jobId: r.jobId, pid: r.pid, shell: shell || 'auto' } };
        }
        if (r.coalesced && r.cached) {
          const prefix = `[Deduplicated: exact same command finished ${r.ageMs}ms ago; pass force: true to re-run.]\nExit code: ${r.exitCode}\n\n`;
          const text = formatWrappedCommandOutput(prefix, r.output, effMaxOut, '(no output)', deps.redactSecrets);
          return {
            text,
            meta: { command, ...cwdMeta, coalesced: true, cached: true, exitCode: r.exitCode, shell: shell || 'auto' },
            isError: r.exitCode !== 0,
            error: r.exitCode !== 0 ? text : ''
          };
        }
        if (r.detached) {
          const prefix = `${warnPrefix}Command is still running after ${effDetach} ms — detached to background job ${r.jobId} (pid ${r.pid}).\nUse background_job(action: "status", id: "${r.jobId}") to check progress or action: "stop" to terminate it.\n\nPartial output so far:\n`;
          const text = formatWrappedCommandOutput(prefix, r.output, effMaxOut, '(no output yet)', deps.redactSecrets);
          return {
            text,
            meta: { command, ...cwdMeta, detached: true, jobId: r.jobId, pid: r.pid, shell: shell || 'auto' }
          };
        }
        const ps51Hint = /not a valid statement separator in this version/i.test(r.output || '')
          ? '\n\n[Hint: Windows PowerShell 5.1 does not support "&&". Use ";" between statements (or "if ($?) { ... }"), or run with shell: "cmd".]'
          : '';
        const text = formatWrappedCommandOutput(`${warnPrefix}Exit code: ${r.exitCode}\n\n`, (r.output || '') + ps51Hint, effMaxOut, '(no output)', deps.redactSecrets);
        return {
          text,
          meta: { command, ...cwdMeta, exitCode: r.exitCode, shell: shell || 'auto' },
          isError: r.exitCode !== 0,
          error: r.exitCode !== 0 ? text : ''
        };
      }
    },
    {
      name: 'background_job',

      friendlyName: "Background Job",

      summary: "Start, inspect, list, or stop long-running background shell jobs.",

      shellRead: true,

      isPolicyHidden({ effReadOnly, effDisableShell, activeJobsCount, hasDetachable }) {
        return effReadOnly
          ? (activeJobsCount === 0 && !hasDetachable)
          : (effDisableShell && activeJobsCount === 0 && !hasDetachable);
      },

      checkPolicy(args, { effReadOnly, effDisableShell, profile, authCtx, buildReadOnlyErr, permittedProfileExecTools }) {
        const act = args.action;
        if ((act === 'start' || act === 'stop') && authCtx && authCtx.scopes && !scopeAllowsShell(authCtx.scopes)) {
          throw new ScopeError(
            'mcp:shell',
            `Insufficient OAuth scope for tool "background_job" action "${act}" (requires "mcp:shell", token has "${authCtx.scope || 'none'}")`
          );
        }
        if ((act === 'start' || act === 'stop') && effReadOnly) {
          throw buildReadOnlyErr();
        }
        if (act === 'start' && effDisableShell) {
          if (profile.shellPolicy === 'disabled') {
            const execAlt = permittedProfileExecTools(profile);
            const hint = execAlt.length ? ` Use ${execAlt.join(', ')} instead.` : '';
            throw codedError('PROFILE_BLOCKED', `Tool "background_job" action "start" is disabled by the active profile "${profile.name}".${hint}`);
          }
          throw codedError('SHELL_DISABLED', 'Shell is off (the default). If you need to run tests or a build, ask the user to turn on Shell in the Easy MCP dashboard.');
        }
      },

      annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const act = m.action || a.action || '';
      if (act === 'start') {
        const cmd = String(m.command ?? a.command ?? '').slice(0, 80);
        return `Started a job${m.id ? ': ' + m.id : (cmd ? ': ' + cmd : '')}`;
      }
      if (act === 'stop') return `Stopped ${m.id || a.id || '(unknown)'}`;
      if (act === 'status') return `Checked job status for ${m.id || a.id || '(unknown)'}`;
      if (act === 'list') {
        if (m.count === 0) return 'Listed jobs : found none';
        if (m.count != null) return `Listed jobs : found ${m.count} job${m.count === 1 ? '' : 's'}`;
        return 'Listed jobs';
      }
      return `Background job${act ? ': ' + act : ''}`;

      },
      category: 'Shell',
      description: 'Manage long-running or auto-detached background jobs. Use action: "start" directly for dev servers/watchers (optional cwd); use action: "status" (with id, optional wait_ms up to 25s — defaults to 10000ms when the job is still running, pass wait_ms: 0 for an instant non-blocking check — plus incremental offset and max_output_chars) to wait for or tail detached commands; use action: "stop" (with id) to terminate; use action: "list" to inspect active/recent jobs.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'status', 'stop', 'list'], description: 'Operation to perform: start, status, stop, or list.' },
          command: { type: 'string', minLength: 1, description: 'Shell command to launch (required when action="start").' },
          cwd: { type: 'string', description: 'Optional working directory relative to the project root or a mounted @alias root when action="start" (jail-checked).' },
          id: { type: 'string', minLength: 1, description: 'Job identifier such as "job#1" (required when action="status" or "stop").' },
          shell: { type: 'string', enum: ['auto', 'powershell', 'cmd', 'sh', 'bash'], description: 'Optional shell override when action="start".' },
          wait_ms: { type: 'number', minimum: 0, maximum: 25000, description: 'When action="status", optional milliseconds to wait for a running job to exit before returning (0–25000; defaults to 10000 when running, 0 when finished; pass 0 for an instant non-blocking check).' },
          offset: { type: 'number', minimum: 0, description: 'When action="status", optional character offset from a previous log_offset to read only newly appended output.' },
          max_output_chars: { type: 'number', minimum: 2000, maximum: 60000, description: 'When action="status", optional max output chars before diagnostic-preserving slicing (2000–60000, default 20000).' },
          active_only: { type: 'boolean', description: 'When action="list", return only currently running jobs.' },
          force: { type: 'boolean', description: 'When action="start", bypass duplicate-command coalescing and force a fresh run.' }
        },
        required: ['action']
      },
      async run({ action, command, cwd, id, shell, wait_ms, offset, max_output_chars, active_only, force }, ctx, deps) {
        if (action === 'start') {
          if (typeof command !== 'string' || !command.trim()) throw new Error('command must be a non-empty string for action="start"');
          const { cwdAbs, cwdRel } = await resolveShellCwdAsync(deps, cwd);
          const cwdMeta = cwdRel && cwdRel !== '.' ? { cwd: cwdRel } : {};
          const job = await deps.runner.startJob(command, shell || 'auto', { force: !!force, cwd: cwdAbs, cwdRel });
          if (job.coalesced) {
            const msg = job.id
              ? `[Coalesced: exact same command is already running as ${job.id} (pid ${job.pid}, started ${formatDurationMs(job.elapsedMs)} ago). Use background_job(action: "status", id: "${job.id}") to inspect it, or pass force: true.]`
              : `[Coalesced: exact same command is already running (pid ${job.pid ?? 'unknown'}, started ${formatDurationMs(job.elapsedMs)} ago). Wait for it to finish or inspect background_job(action: "list"), or pass force: true.]`;
            return {
              text: deps.redactSecrets(msg),
              meta: { action: 'start', ...cwdMeta, coalesced: true, id: job.id, pid: job.pid, command, shell: shell || 'auto' }
            };
          }
          const warnPrefix = job.overlapWarning ? `${job.overlapWarning}\n\n` : '';
          return { text: deps.redactSecrets(`${warnPrefix}Started ${job.id} (pid ${job.pid}): ${command}`), meta: { action: 'start', ...cwdMeta, id: job.id, pid: job.pid, command, shell: shell || 'auto' } };
        }
        if (action === 'status') {
          if (typeof id !== 'string' || !id.trim()) throw new Error('id must be a non-empty string for action="status"');
          if (wait_ms !== undefined && (!Number.isFinite(wait_ms) || wait_ms < 0 || wait_ms > 25000)) {
            throw new Error('wait_ms must be a number between 0 and 25000');
          }
          if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
            throw new Error('offset must be a non-negative integer');
          }
          if (max_output_chars !== undefined && (!Number.isInteger(max_output_chars) || max_output_chars < 2000 || max_output_chars > 60000)) {
            throw new Error('max_output_chars must be an integer between 2000 and 60000');
          }
          const job = deps.runner.jobs.get(id);
          if (!job) throw new Error(`Unknown job: ${id}`);
          const effWaitMs = wait_ms !== undefined ? wait_ms : (job.status === 'running' ? 10000 : 0);
          const waitStart = Date.now();
          if (effWaitMs > 0 && job.status === 'running' && typeof deps.runner.waitForJob === 'function') {
            await deps.runner.waitForJob(id, effWaitMs, ctx?.signal || null);
          }
          const waitedMs = effWaitMs > 0 ? (Date.now() - waitStart) : 0;
          const effMaxOut = max_output_chars !== undefined ? max_output_chars : 20000;
          const logOffsetBase = Number(job.logOffsetBase) || 0;
          const logEndOffset = logOffsetBase + job.log.length;
          const finLine = job.finishedAt ? `\nFinished: ${job.finishedAt}` : '';
          const cwdLine = job.cwdRel && job.cwdRel !== '.' ? `\nCwd: ${job.cwdRel}` : '';
          const offsetLine = `\nLog offset: ${logEndOffset}`;
          const header = deps.redactSecrets(`${job.id}: ${job.status}${job.exitCode !== null ? ` (exit ${job.exitCode})` : ''}\nCommand: ${job.command}${cwdLine}\nStarted: ${job.startedAt}${finLine}${offsetLine}\n\n`);
          let rawSlice = job.log;
          let emptyFallback = job.status === 'running' ? '(no output yet)' : '(no output)';
          let evictedNote = '';
          if (offset !== undefined) {
            if (offset < logOffsetBase) {
              evictedNote = `[note: ${logOffsetBase - offset} earlier char(s) were evicted from the 200 KB log buffer]\n`;
              rawSlice = job.log;
            } else {
              rawSlice = job.log.slice(Math.max(0, offset - logOffsetBase));
            }
            emptyFallback = '(no new output)';
          }
          const text = formatWrappedCommandOutput(header + evictedNote, rawSlice, effMaxOut, emptyFallback, deps.redactSecrets);
          return {
            text,
            meta: {
              action: 'status',
              id: job.id,
              status: job.status,
              exitCode: job.exitCode,
              startedAt: job.startedAt,
              finishedAt: job.finishedAt ?? null,
              log_offset: logEndOffset,
              ...(offset !== undefined ? { offset } : {}),
              ...(effWaitMs > 0 ? { waitedMs } : {})
            }
          };
        }
        if (action === 'stop') {
          if (typeof id !== 'string' || !id.trim()) throw new Error('id must be a non-empty string for action="stop"');
          const job = deps.runner.jobs.get(id);
          if (!job) throw new Error(`Unknown job: ${id}`);
          if (job.status !== 'running') {
            return {
              text: `Job ${id} already ${job.status}${job.exitCode != null ? ` (exit ${job.exitCode})` : ''}`,
              meta: { action: 'stop', id, status: job.status, exitCode: job.exitCode ?? null, alreadyFinished: true }
            };
          }
          job.status = 'stopped';
          job.finishedAt = new Date().toISOString();
          deps.runner.killJob(job);
          deps.runner.pruneFinishedJobs();
          return { text: `Stopped ${id}`, meta: { action: 'stop', id } };
        }
        if (action === 'list') {
          const allJobs = [...deps.runner.jobs.values()];
          const filtered = active_only ? allJobs.filter(j => j.status === 'running') : allJobs;
          const nowMs = Date.now();
          const lines = filtered.map(j => {
            const startMs = Date.parse(j.startedAt) || nowMs;
            const endMs = j.finishedAt ? (Date.parse(j.finishedAt) || nowMs) : nowMs;
            const dur = formatDurationMs(endMs - startMs);
            const parts = [j.status];
            if (j.exitCode !== null && j.exitCode !== undefined) parts.push(`exit ${j.exitCode}`);
            if (j.status === 'running' && j.pid) parts.push(`pid ${j.pid}`);
            if (j.startedAt) parts.push(`started ${j.startedAt}`);
            parts.push(j.status === 'running' ? `elapsed ${dur}` : `duration ${dur}`);
            return `${j.id} [${parts.join(', ')}] — ${deps.redactSecrets(j.command)}`;
          });
          return {
            text: lines.length ? lines.join('\n') : 'No jobs.',
            meta: { action: 'list', count: filtered.length, totalCount: allJobs.length, activeOnly: !!active_only }
          };
        }
        throw new Error(`Invalid action: ${action}`);
      }
    },
    {
      name: 'run_preset',

      friendlyName: "Run Allowlisted Preset",

      summary: "Run a human-allowlisted preset command from ~/.easy-mcp/config.json.",

      annotations: {"readOnlyHint":false,"destructiveHint":true,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const name = m.name || a.name || '(unknown)';
      const ex = m.exitCode != null ? ` (exit ${m.exitCode})` : '';
      return `Ran preset: ${name}${ex}`;

      },
      category: 'Shell',
      description: 'Run a human-allowlisted preset command from ~/.easy-mcp/config.json (shell: false). Mandatory auto-detach: presets running past detach_after_ms (default 20s, max 25s) detach to background_job — poll background_job(action: "status", id) instead of re-running. Identical duplicate calls coalesce automatically (pass force: true to bypass).',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, description: 'Name of the allowlisted preset to run.' },
          timeout_ms: { type: 'number', description: 'Optional hard timeout in milliseconds (1–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow preset to background_job (100–25000, default 20000; cannot be disabled).' },
          max_output_chars: { type: 'number', description: 'Optional max output chars before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        },
        required: ['name']
      },
      preset: true,
      isReadOnlyCall(args, { loadPresets }) {
        if (!args || typeof args !== 'object' || typeof args.name !== 'string') return false;
        const rawMap = loadPresets() || {};
        const rawEntry = rawMap[args.name.trim()];
        return !!(rawEntry && normalizePresetSpec(rawEntry).readOnly);
      },
      isPolicyHidden({ visiblePresets }) {
        return visiblePresets.length === 0;
      },
      formatDescription(baseDesc, { visiblePresets, formatPresetsListForDescription }) {
        return `${baseDesc} Available presets: ${formatPresetsListForDescription(visiblePresets)}.`;
      },
      async run({ name, timeout_ms, detach_after_ms, max_output_chars, force }, ctx, deps) {
        if (!String(name).trim()) throw new Error('name must be a non-empty string');
        if (timeout_ms !== undefined && (!Number.isFinite(timeout_ms) || timeout_ms < 1 || timeout_ms > 600000)) {
          throw new Error('timeout_ms must be a number between 1 and 600000');
        }
        if (detach_after_ms !== undefined && (!Number.isFinite(detach_after_ms) || detach_after_ms < MIN_DETACH_AFTER_MS || detach_after_ms > MAX_DETACH_AFTER_MS)) {
          throw new Error(`detach_after_ms must be a number between ${MIN_DETACH_AFTER_MS} and ${MAX_DETACH_AFTER_MS} (cannot be disabled)`);
        }
        if (max_output_chars !== undefined && (!Number.isInteger(max_output_chars) || max_output_chars < 2000 || max_output_chars > 60000)) {
          throw new Error('max_output_chars must be an integer between 2000 and 60000');
        }
        const effTimeout = timeout_ms !== undefined ? timeout_ms : 120000;
        const effDetach = clampDetachAfterMs(detach_after_ms);
        const effMaxOut = max_output_chars !== undefined ? max_output_chars : 20000;
        const r = await deps.runner.runPreset(String(name), effTimeout, effDetach, timeout_ms !== undefined, {
          signal: ctx?.signal || null,
          appendLiveOutput: ctx?.appendLiveOutput || null,
          onDetachedJob: ctx?.onDetachedJob || null,
          force: !!force
        });
        const warnPrefix = r.overlapWarning ? `${r.overlapWarning}\n\n` : '';
        const extraMeta = {
          ...(r.presetCwd ? { cwd: r.presetCwd } : {}),
          ...(r.presetReadOnly ? { readOnly: true } : {})
        };
        if (r.coalesced && r.running) {
          const prefix = r.jobId
            ? `[Coalesced: preset "${name}" is already running as ${r.jobId} (pid ${r.pid}, started ${formatDurationMs(r.elapsedMs)} ago). Poll background_job(action: "status", id: "${r.jobId}") instead of re-running, or pass force: true.]\n\nPartial output so far:\n`
            : `[Coalesced: preset "${name}" is already running (pid ${r.pid ?? 'unknown'}, started ${formatDurationMs(r.elapsedMs)} ago). Wait for it to finish or inspect background_job(action: "list"), or pass force: true.]\n\nPartial output so far:\n`;
          const text = formatWrappedCommandOutput(prefix, r.output, effMaxOut, '(no output yet)', deps.redactSecrets);
          return { text, meta: { name, ...extraMeta, coalesced: true, detached: true, jobId: r.jobId, pid: r.pid } };
        }
        if (r.coalesced && r.cached) {
          const prefix = `[Deduplicated: preset "${name}" finished ${r.ageMs}ms ago; pass force: true to re-run.]\nExit code: ${r.exitCode}\n\n`;
          const text = formatWrappedCommandOutput(prefix, r.output, effMaxOut, '(no output)', deps.redactSecrets);
          return {
            text,
            meta: { name, ...extraMeta, coalesced: true, cached: true, exitCode: r.exitCode },
            isError: r.exitCode !== 0,
            error: r.exitCode !== 0 ? text : ''
          };
        }
        if (r.detached) {
          const prefix = `${warnPrefix}Preset "${name}" is still running after ${effDetach} ms — detached to background job ${r.jobId} (pid ${r.pid}).\nUse background_job(action: "status", id: "${r.jobId}") to check progress or action: "stop" to terminate it.\n\nPartial output so far:\n`;
          const text = formatWrappedCommandOutput(prefix, r.output, effMaxOut, '(no output yet)', deps.redactSecrets);
          return {
            text,
            meta: { name, ...extraMeta, detached: true, jobId: r.jobId, pid: r.pid }
          };
        }
        const text = formatWrappedCommandOutput(`${warnPrefix}Exit code: ${r.exitCode}\n\n`, r.output, effMaxOut, '(no output)', deps.redactSecrets);
        return {
          text,
          meta: { name, ...extraMeta, exitCode: r.exitCode },
          isError: r.exitCode !== 0,
          error: r.exitCode !== 0 ? text : ''
        };
      }
    },
    {
      name: 'set_project',

      friendlyName: "Set Project",

      summary: "Switch the active project folder (available only when jail is off).",

      keepProjectRoot: true,
      clearDedupOnRun: true,
      isPolicyHidden({ skipJail }) {
        return !skipJail;
      },
      checkPreSchemaPolicy({ skipJail }) {
        if (!skipJail) {
          throw codedError('TOOL_DISABLED', 'set_project is disabled while the folder jail is on; switch projects in the Easy MCP dashboard');
        }
      },

      annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      return `Switched project: ${m.project || a.path || ''}`;

      },
      category: 'Workflow',
      description: 'Switch the project folder all tools operate on.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, description: 'Absolute or relative path to the new project folder.' } },
        required: ['path']
      },
      async run({ path: p }, _ctx, deps) {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const nextRoot = await deps.setProjectAsync(p);
        return { text: `Project folder: ${nextRoot}`, meta: { project: nextRoot } };
      }
    },
];

module.exports = { tools };
