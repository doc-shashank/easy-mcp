'use strict';

const fs = require('fs');
const { ScopeError, codedError } = require('../../security');
const { scopeAllowsShell } = require('../../auth/scopes');
const { normalizePresetSpec } = require('../../presets');
const { formatWrappedCommandOutput } = require('../shared/output');
const {
  formatDurationMs,
  buildExecSchemaProps,
  parseExecOptions,
  formatCommandRunResult
} = require('../shared/runner');
const { normalizeJobId } = require('../shared/job-store');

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
          shell: { type: 'string', enum: ['auto', 'powershell', 'cmd', 'sh', 'bash'], description: 'Optional shell override ("auto", "powershell", "cmd", "sh", "bash"). Use "powershell" on Windows for quoted regexes/pipes (uses Windows PowerShell 5.1 if pwsh is absent — chain statements with ";" instead of "&&", or use "cmd").' },
          ...buildExecSchemaProps({ minTimeoutMs: 1, includeDetach: true, subject: 'command' })
        },
        required: ['command']
      },
      shell: true,
      async run({ command, cwd, timeout_ms, detach_after_ms, shell, max_output_chars, force }, ctx, deps) {
        if (!String(command).trim()) throw codedError('VALIDATION_ERROR', 'command must be a non-empty string');
        const {
          timeoutMs: effTimeout,
          detachAfterMs: effDetach,
          maxOutputChars: effMaxOut,
          hasExplicitTimeout
        } = parseExecOptions({ timeout_ms, detach_after_ms, max_output_chars }, { minTimeoutMs: 1 });
        const { cwdAbs, cwdRel } = await resolveShellCwdAsync(deps, cwd);
        const cwdMeta = cwdRel && cwdRel !== '.' ? { cwd: cwdRel } : {};
        const r = await deps.runner.runCommand(command, effTimeout, effDetach, hasExplicitTimeout, {
          signal: ctx?.signal || null,
          shell: shell || 'auto',
          appendLiveOutput: ctx?.appendLiveOutput || null,
          onDetachedJob: ctx?.onDetachedJob || null,
          force: !!force,
          cwd: cwdAbs,
          cwdRel
        });
        const ps51Hint = /not a valid statement separator in this version/i.test(r.output || '')
          ? '\n\n[Hint: Windows PowerShell 5.1 does not support "&&". Use ";" between statements (or "if ($?) { ... }"), or run with shell: "cmd".]'
          : '';
        return formatCommandRunResult(r, {
          subject: 'exact same command',
          detachSubject: 'Command',
          detachAfterMs: effDetach,
          maxOutputChars: effMaxOut,
          metaBase: { command, ...cwdMeta, shell: shell || 'auto' },
          outputSuffix: ps51Hint,
          redactSecrets: deps.redactSecrets
        });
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
      if (act === 'stop') {
        const stopId = m.id ?? a.id;
        const label = stopId !== undefined && stopId !== null && stopId !== ''
          ? (normalizeJobId(stopId) || String(stopId))
          : '(unknown)';
        return `Stopped ${label}`;
      }
      if (act === 'status') {
        const stId = m.id ?? a.id;
        const label = stId !== undefined && stId !== null && stId !== ''
          ? (normalizeJobId(stId) || String(stId))
          : '(unknown)';
        return `Checked job status for ${label}`;
      }
      if (act === 'list') {
        if (m.count === 0) return 'Listed jobs : found none';
        if (m.count != null) return `Listed jobs : found ${m.count} job${m.count === 1 ? '' : 's'}`;
        return 'Listed jobs';
      }
      return `Background job${act ? ': ' + act : ''}`;

      },
      category: 'Shell',
      description: 'Manage long-running or auto-detached background jobs. Use action: "start" directly for dev servers/watchers (optional cwd); use action: "status" (with id such as 1 or "job#1", optional wait_ms up to 25s — defaults to 0 for instant non-blocking status — plus incremental offset and max_output_chars) to wait for or tail detached commands; use action: "stop" (with id) to terminate; use action: "list" to inspect active/recent jobs.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'status', 'stop', 'list'], description: 'Operation to perform: start, status, stop, or list.' },
          command: { type: 'string', minLength: 1, description: 'Shell command to launch (required when action="start").' },
          cwd: { type: 'string', description: 'Optional working directory relative to the project root or a mounted @alias root when action="start" (jail-checked).' },
          id: {
            oneOf: [
              { type: 'integer', minimum: 1 },
              { type: 'string', minLength: 1 }
            ],
            description: 'Job number or identifier such as 1 or "job#1" (required when action="status" or "stop").'
          },
          shell: { type: 'string', enum: ['auto', 'powershell', 'cmd', 'sh', 'bash'], description: 'Optional shell override when action="start".' },
          wait_ms: { type: 'number', minimum: 0, maximum: 25000, description: 'When action="status", optional milliseconds to wait for a running job to exit before returning (0–25000; defaults to 0 for instant non-blocking status).' },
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
          const normId = normalizeJobId(id);
          if (!normId) throw codedError('VALIDATION_ERROR', 'id must be a positive job number (e.g. 1) or job identifier (e.g. "job#1") for action="status"');
          if (wait_ms !== undefined && (!Number.isFinite(wait_ms) || wait_ms < 0 || wait_ms > 25000)) {
            throw codedError('VALIDATION_ERROR', 'wait_ms must be a number between 0 and 25000');
          }
          if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
            throw codedError('VALIDATION_ERROR', 'offset must be a non-negative integer');
          }
          if (max_output_chars !== undefined && (!Number.isInteger(max_output_chars) || max_output_chars < 2000 || max_output_chars > 60000)) {
            throw codedError('VALIDATION_ERROR', 'max_output_chars must be an integer between 2000 and 60000');
          }
          const job = deps.runner.jobs.get(normId);
          if (!job) throw codedError('UNKNOWN_JOB', `Unknown job: ${normId}`);
          const effWaitMs = wait_ms !== undefined ? wait_ms : 0;
          const effMaxOut = max_output_chars !== undefined ? max_output_chars : 20000;
          const waitStart = Date.now();
          if (effWaitMs > 0 && job.status === 'running') {
            if (typeof deps.runner.waitForJobCoalesced === 'function') {
              const waiterKey = `${normId}:${offset ?? ''}:${effMaxOut}`;
              await deps.runner.waitForJobCoalesced(normId, effWaitMs, waiterKey, ctx?.signal || null);
            } else if (typeof deps.runner.waitForJob === 'function') {
              await deps.runner.waitForJob(normId, effWaitMs, ctx?.signal || null);
            }
          }
          const waitedMs = effWaitMs > 0 ? (Date.now() - waitStart) : 0;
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
          const normId = normalizeJobId(id);
          if (!normId) throw codedError('VALIDATION_ERROR', 'id must be a positive job number (e.g. 1) or job identifier (e.g. "job#1") for action="stop"');
          const res = deps.runner.stopJob(normId);
          if (res.alreadyFinished) {
            return {
              text: `Job ${normId} already ${res.status}${res.exitCode != null ? ` (exit ${res.exitCode})` : ''}`,
              meta: { action: 'stop', id: normId, status: res.status, exitCode: res.exitCode, alreadyFinished: true }
            };
          }
          return { text: `Stopped ${normId}`, meta: { action: 'stop', id: normId } };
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
          ...buildExecSchemaProps({ minTimeoutMs: 1, includeDetach: true, subject: 'preset' })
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
        if (!String(name).trim()) throw codedError('VALIDATION_ERROR', 'name must be a non-empty string');
        const {
          timeoutMs: effTimeout,
          detachAfterMs: effDetach,
          maxOutputChars: effMaxOut,
          hasExplicitTimeout
        } = parseExecOptions({ timeout_ms, detach_after_ms, max_output_chars }, { minTimeoutMs: 1 });
        const r = await deps.runner.runPreset(String(name), effTimeout, effDetach, hasExplicitTimeout, {
          signal: ctx?.signal || null,
          appendLiveOutput: ctx?.appendLiveOutput || null,
          onDetachedJob: ctx?.onDetachedJob || null,
          force: !!force
        });
        const extraMeta = {
          ...(r.presetCwd ? { cwd: r.presetCwd } : {}),
          ...(r.presetReadOnly ? { readOnly: true } : {})
        };
        return formatCommandRunResult(r, {
          subject: `preset "${name}"`,
          detachSubject: `Preset "${name}"`,
          detachAfterMs: effDetach,
          maxOutputChars: effMaxOut,
          metaBase: { name, ...extraMeta },
          redactSecrets: deps.redactSecrets
        });
      }
    },
];

module.exports = { tools };
