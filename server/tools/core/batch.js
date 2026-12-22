'use strict';

const path = require('path');
const { ScopeError, codedError } = require('../../security');
const { sleepAbortable } = require('../shared/runner');
const { safePrefix, redactProjectRoot, allocateWaterFillingBudget } = require('../shared/output');

const BATCH_SUBCALL_MIN_INTERVAL_MS = 100;
const BATCH_TOOL_NAMES = new Set(['batch', 'batch_read', 'batch_search']);
const SEARCH_BATCH_TOOLS = new Set(['search_files', 'find_files']);

  function isStepReadOnly(deps, toolName, stepArgs) {
    if (deps.READ_ONLY_TOOLS.has(toolName)) return true;
    if (toolName === 'background_job') {
      const act = stepArgs && stepArgs.action;
      return act === 'list' || act === 'status';
    }
    return false;
  }

  function createBatchSnapshotCollector(deps) {
    const mergedEntries = [];
    const activeFileEntryByCanon = new Map(); // canonAbs -> entry in mergedEntries
    let unavailableReason = '';
    let hadMutation = false;

    const canonOf = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));

    function markPriorEntriesTouched(targetCanon, { touchMoveSrc = false, touchMoveDst = false, touchFile = false, includeSubtree = false }) {
      const prefix = targetCanon.endsWith(path.sep) ? targetCanon : (targetCanon + path.sep);
      for (const prev of mergedEntries) {
        if (prev.kind === 'file' && touchFile) {
          const prevCanon = canonOf(prev.abs);
          if (prevCanon === targetCanon || (includeSubtree && prevCanon.startsWith(prefix))) {
            prev.supersededInBatch = true;
            if (activeFileEntryByCanon.get(prevCanon) === prev) {
              activeFileEntryByCanon.delete(prevCanon);
            }
          }
        } else if (prev.kind === 'move') {
          const srcCanon = canonOf(prev.srcAbs);
          const dstCanon = canonOf(prev.dstAbs);
          if (touchMoveSrc && (srcCanon === targetCanon || (includeSubtree && srcCanon.startsWith(prefix)))) {
            prev.supersededSrcInBatch = true;
          }
          if (touchMoveDst && (dstCanon === targetCanon || (includeSubtree && dstCanon.startsWith(prefix)))) {
            prev.supersededDstInBatch = true;
          }
        }
      }
    }

    function record(entries, reason = '') {
      hadMutation = true;
      if (reason && !unavailableReason) {
        unavailableReason = String(reason);
      }
      if (unavailableReason || !Array.isArray(entries) || !entries.length) return;
      for (const rawEntry of entries) {
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const e = { ...rawEntry };
        if (e.kind === 'file') {
          const key = canonOf(e.abs);
          markPriorEntriesTouched(key, { touchMoveSrc: true, touchMoveDst: true, touchFile: false });
          const existing = activeFileEntryByCanon.get(key);
          if (existing && !existing.supersededInBatch) {
            existing.postHash = e.postHash;
            existing.rel = e.rel || existing.rel;
          } else {
            mergedEntries.push(e);
            activeFileEntryByCanon.set(key, e);
          }
        } else if (e.kind === 'move') {
          const srcKey = canonOf(e.srcAbs);
          const dstKey = canonOf(e.dstAbs);
          markPriorEntriesTouched(srcKey, { touchMoveSrc: false, touchMoveDst: true, touchFile: true, includeSubtree: true });
          markPriorEntriesTouched(dstKey, { touchMoveSrc: true, touchMoveDst: true, touchFile: true, includeSubtree: true });
          activeFileEntryByCanon.delete(srcKey);
          activeFileEntryByCanon.delete(dstKey);
          mergedEntries.push(e);
        } else {
          mergedEntries.push(e);
        }
      }
    }

    return {
      record,
      hasData: () => hadMutation && (mergedEntries.length > 0 || !!unavailableReason),
      getEntries: () => (unavailableReason ? [] : mergedEntries),
      getUnavailableReason: () => unavailableReason
    };
  }


const tools = [
    {
      name: 'batch',

      friendlyName: "Batch Tool Calls",

      summary: "Execute up to 15 tool calls in a single turn with parallel read waves and unified Undo.",

      batchTool: true,

      annotations: {"readOnlyHint":false,"destructiveHint":true,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const toolsList = Array.isArray(m.tools)
        ? m.tools
        : (Array.isArray(a.calls) ? a.calls.map(x => x?.tool).filter(Boolean) : []);
      const n = m.totalCount != null ? m.totalCount : toolsList.length;
      const preview = toolsList.slice(0, 4).join(', ') + (toolsList.length > 4 ? `, +${toolsList.length - 4} more` : '');
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const stats = [adds > 0 ? `+${adds}` : '', dels > 0 ? `-${dels}` : ''].filter(Boolean).join(' ');
      return `Batch (${n} call${n === 1 ? '' : 's'}${preview ? ': ' + preview : ''})${stats ? ' ' + stats : ''}`;

      },
      compactMeta(meta) {
        return { ...meta, steps: undefined };
      },
      category: 'Workflow',
      description: 'Execute 1 to 15 mixed or mutating Easy MCP tool calls in a single turn with parallel read waves, sequential write barriers, and unified 1-click Undo. For purely search-only exploration (search_files / find_files), prefer batch_search; for mixed read-only exploration, prefer batch_read instead (readOnlyHint: true). Do not put long-running commands that need intermediate inspection inside batch.',
      inputSchema: {
        type: 'object',
        properties: {
          calls: {
            type: 'array',
            minItems: 1,
            maxItems: 15,
            description: 'Ordered list of 1 to 15 sub-tool calls to execute.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Optional caller-assigned label for this step.' },
                tool: { type: 'string', minLength: 1, description: 'Name of the tool to invoke (cannot be "batch", "batch_read", or "batch_search").' },
                arguments: { type: 'object', description: 'Arguments object passed to the sub-tool.' }
              },
              required: ['tool']
            }
          },
          mode: {
            type: 'string',
            enum: ['parallel_reads', 'sequential'],
            description: 'Execution mode: "parallel_reads" (default; runs consecutive read-only steps concurrently up to 5 workers) or "sequential" (runs every step strictly in order).'
          },
          stop_on_error: {
            type: 'boolean',
            description: 'Stop executing remaining steps after the first error (defaults to false if every sub-call is read-only, true if any sub-call can mutate state or run commands).'
          },
          max_output_chars: {
            type: 'integer',
            minimum: 8000,
            maximum: 100000,
            description: 'Total character budget distributed fairly across step outputs (8000–100000, default 60000).'
          }
        },
        required: ['calls']
      },
      async run({ calls, mode, stop_on_error, max_output_chars }, ctx, deps) {
        const BATCH_MAX_PARALLEL_READS = 5;
        const BATCH_STEP_CONTENT_CAP = 16000;
        const effMode = mode || 'parallel_reads';
        const effMaxOut = max_output_chars !== undefined ? max_output_chars : 60000;
        const projectRoot = deps.getProjectRoot();
        const canonicalRoot = deps.pathGuard.realpathOrAncestor(projectRoot);
        const nowFn = typeof deps.now === 'function' ? deps.now : Date.now;
        const sleepFn = typeof deps.sleep === 'function' ? deps.sleep : sleepAbortable;
        const minIntervalMs = typeof deps.subcallMinIntervalMs === 'number' ? deps.subcallMinIntervalMs : BATCH_SUBCALL_MIN_INTERVAL_MS;
        const batchT0 = nowFn();

        // Pass 1: Fail-fast check on unknown/nested tools & OAuth scopes before schema validation
        for (let i = 0; i < calls.length; i++) {
          const rawStep = calls[i] || {};
          const stepToolName = String(rawStep.tool || '').trim();
          if (!stepToolName) throw codedError('VALIDATION_ERROR', `Invalid calls[${i}].tool: must be a non-empty string`);
          if (BATCH_TOOL_NAMES.has(stepToolName)) throw codedError('NESTED_BATCH', `Nested batch calls are not allowed (calls[${i}])`);
          const target = deps.getTools().find(t => t.name === stepToolName);
          if (!target) throw codedError('UNKNOWN_TOOL', `Unknown tool in calls[${i}]: ${stepToolName}`);
          if (ctx?.authCtx && ctx.authCtx.scopes && !deps.isToolAllowedByScope(target, ctx.authCtx.scopes)) {
            const reqScope = deps.requiredScopeForTool(target);
            throw new ScopeError(
              reqScope,
              `Insufficient OAuth scope for tool "${stepToolName}" in batch calls[${i}] (requires "${reqScope}", token has "${ctx.authCtx.scope || 'none'}")`
            );
          }
        }

        // Pass 2: Full pre-validation (policies, disabledTools, schema, background_job actions)
        const validatedSteps = [];
        for (let i = 0; i < calls.length; i++) {
          const rawStep = calls[i];
          const stepToolName = String(rawStep.tool).trim();
          const stepId = rawStep.id != null ? safePrefix(String(rawStep.id), 80) : '';
          const { tool: targetTool, normalizedArgs } = deps.validateToolInvocation(
            stepToolName,
            rawStep.arguments,
            ctx?.authCtx || null,
            { argFieldPrefix: `calls[${i}].arguments`, disallowBatch: true }
          );
          validatedSteps.push({
            index: i,
            id: stepId,
            toolName: stepToolName,
            toolObj: targetTool,
            args: normalizedArgs,
            readOnly: isStepReadOnly(deps, stepToolName, normalizedArgs)
          });
        }

        const totalCount = validatedSteps.length;
        const allReadOnly = validatedSteps.every(s => s.readOnly);
        const stopOnError = stop_on_error !== undefined ? !!stop_on_error : !allReadOnly;

        // Partition into waves
        const waves = [];
        if (effMode === 'sequential') {
          for (const st of validatedSteps) waves.push({ parallel: false, steps: [st] });
        } else {
          let curReadWave = null;
          for (const st of validatedSteps) {
            if (st.readOnly) {
              if (!curReadWave) {
                curReadWave = { parallel: true, steps: [] };
                waves.push(curReadWave);
              }
              curReadWave.steps.push(st);
            } else {
              curReadWave = null;
              waves.push({ parallel: false, steps: [st] });
            }
          }
        }

        const snapCollector = createBatchSnapshotCollector(deps);
        const stepResults = new Array(totalCount);
        const liveStepsMap = new Map();
        let stoppedByError = false;
        let hasWrites = false;
        let totalAddedLines = 0;
        let totalRemovedLines = 0;
        let pacerChain = Promise.resolve();
        let lastSubcallMarkAt = 0;

        const extractLightBatchArgs = (a) => {
          if (!a || typeof a !== 'object') return null;
          const lightArgs = {};
          for (const k of ['path', 'start_line', 'end_line', 'query', 'pattern', 'action', 'staged', 'stat_only', 'limit', 'id', 'command', 'url', 'from', 'to', 'name', 'target', 'configuration', 'filter', 'verify_no_changes', 'identifier']) {
            if (a[k] !== undefined) lightArgs[k] = typeof a[k] === 'string' ? a[k].slice(0, 120) : a[k];
          }
          if (Array.isArray(a.paths)) lightArgs.paths = a.paths.slice(0, 6);
          if (Array.isArray(a.ranges)) lightArgs.ranges = a.ranges.slice(0, 6).map(x => ({ path: x?.path, start_line: x?.start_line, end_line: x?.end_line }));
          if (Array.isArray(a.files)) lightArgs.files = a.files.slice(0, 6).map(x => ({ path: x?.path }));
          if (Array.isArray(a.args)) lightArgs.args = a.args.slice(0, 6);
          return lightArgs;
        };

        const buildCompactBatchStepPreview = (r) => {
          if (!r) return null;
          const m = r.stepMeta && typeof r.stepMeta === 'object' ? r.stepMeta : null;
          const a = r.compactArgs && typeof r.compactArgs === 'object' ? r.compactArgs : null;
          let lightMeta = null;
          if (m) {
            lightMeta = {};
            for (const k of ['path', 'startLine', 'endLine', 'totalLines', 'ranged', 'query', 'pattern', 'matchCount', 'action', 'staged', 'stat_only', 'limit', 'commitCount', 'id', 'command', 'count', 'url', 'lines', 'addedLines', 'removedLines', 'created', 'from', 'to', 'renamed', 'name', 'project', 'target', 'configuration', 'filter', 'verifyNoChanges', 'identifier', 'mode', 'detached', 'jobId']) {
              if (m[k] !== undefined) lightMeta[k] = m[k];
            }
            if (Array.isArray(m.files)) {
              lightMeta.files = m.files.slice(0, 6).map(f => ({ path: f?.path, startLine: f?.startLine, endLine: f?.endLine, ranged: f?.ranged, lines: f?.lines }));
            }
            if (Array.isArray(m.paths)) lightMeta.paths = m.paths.slice(0, 6);
          }
          return {
            index: r.index,
            id: r.id || '',
            tool: r.tool,
            status: r.skipped ? 'skipped' : (r.ok ? 'ok' : 'error'),
            running: false,
            ok: !!r.ok,
            skipped: !!r.skipped,
            ms: r.ms ?? null,
            offsetMs: r.offsetMs ?? null,
            summary: r.summary || '',
            error: r.error ? String(r.error).split(/\r?\n/)[0].slice(0, 160) : '',
            argsObj: extractLightBatchArgs(a),
            meta: lightMeta
          };
        };

        const emitLiveBatchProgress = () => {
          if (!ctx?.onBatchProgress) return;
          const ordered = [...liveStepsMap.values()].sort((a, b) => a.index - b.index);
          ctx.onBatchProgress({ totalSteps: totalCount, liveSteps: ordered });
        };

        const recordRunningBatchStep = (st, offsetMs) => {
          if (!st) return;
          const stepNum = st.index + 1;
          liveStepsMap.set(stepNum, {
            index: stepNum,
            id: st.id || '',
            tool: st.toolName,
            status: 'running',
            running: true,
            ok: true,
            skipped: false,
            ms: null,
            offsetMs: offsetMs ?? null,
            summary: '',
            error: '',
            argsObj: extractLightBatchArgs(compactStepArgs(st.toolName, st.args)),
            meta: null
          });
          emitLiveBatchProgress();
        };

        const recordLiveBatchStep = (stepResult) => {
          if (!stepResult) return;
          liveStepsMap.set(stepResult.index, buildCompactBatchStepPreview(stepResult));
          emitLiveBatchProgress();
        };

        if (ctx?.onBatchProgress) {
          ctx.onBatchProgress({ totalSteps: totalCount, liveSteps: [] });
        }

        async function waitForBatchSubcallSlot() {
          const slotPromise = pacerChain.then(async () => {
            if (ctx?.signal?.aborted) return false;
            if (lastSubcallMarkAt > 0 && minIntervalMs > 0) {
              while (true) {
                const rem = (lastSubcallMarkAt + minIntervalMs) - nowFn();
                if (rem <= 0) break;
                const ok = await sleepFn(rem, ctx?.signal || null);
                if (!ok || ctx?.signal?.aborted) return false;
              }
            }
            lastSubcallMarkAt = nowFn();
            return true;
          });
          pacerChain = slotPromise.then(() => {}, () => {});
          return slotPromise;
        }

        const compactStepArgs = (toolName, argsObj) => {
          const src = (argsObj && typeof argsObj === 'object') ? argsObj : {};
          if (toolName === 'write_file') {
            const c = typeof src.content === 'string' ? src.content : '';
            const trunc = c.length > BATCH_STEP_CONTENT_CAP;
            return {
              path: src.path,
              content: trunc ? c.slice(0, BATCH_STEP_CONTENT_CAP) : c,
              ...(trunc ? { contentTruncated: true } : {})
            };
          }
          if (toolName === 'write_files' && Array.isArray(src.files)) {
            return {
              files: src.files.slice(0, 20).map(f => {
                const c = typeof f?.content === 'string' ? f.content : '';
                const trunc = c.length > BATCH_STEP_CONTENT_CAP;
                return {
                  path: f?.path,
                  content: trunc ? c.slice(0, BATCH_STEP_CONTENT_CAP) : c,
                  ...(trunc ? { contentTruncated: true } : {})
                };
              })
            };
          }
          const compactEditEntry = (e, includePath) => {
            if (!e || typeof e !== 'object') return {};
            const out = {};
            if (includePath && e.path !== undefined) out.path = e.path;
            if (typeof e.old_text === 'string') {
              const trunc = e.old_text.length > 4000;
              out.old_text = trunc ? e.old_text.slice(0, 4000) + '…' : e.old_text;
              if (trunc) out.oldTextTruncated = true;
            }
            if (typeof e.new_text === 'string') {
              const trunc = e.new_text.length > 4000;
              out.new_text = trunc ? e.new_text.slice(0, 4000) + '…' : e.new_text;
              if (trunc) out.newTextTruncated = true;
            }
            for (const k of ['start_line', 'end_line', 'insert_after_line', 'expected_start', 'expected_end', 'replace_all']) {
              if (e[k] !== undefined) out[k] = typeof e[k] === 'string' && e[k].length > 500 ? e[k].slice(0, 500) + '…' : e[k];
            }
            return out;
          };
          if (toolName === 'edit_file') {
            const out = compactEditEntry(src, true);
            if (src.line_coords !== undefined) out.line_coords = src.line_coords;
            if (Array.isArray(src.edits)) out.edits = src.edits.slice(0, 20).map(e => compactEditEntry(e, false));
            return out;
          }
          if (toolName === 'edit_files') {
            const out = {};
            if (src.line_coords !== undefined) out.line_coords = src.line_coords;
            if (Array.isArray(src.edits)) out.edits = src.edits.slice(0, 25).map(e => compactEditEntry(e, true));
            return out;
          }
          const out = {};
          for (const [k, v] of Object.entries(src)) {
            if (typeof v === 'string' && v.length > 4000) out[k] = v.slice(0, 4000) + '…';
            else out[k] = v;
          }
          return out;
        };

        const markSkipped = (st, reason) => {
          stepResults[st.index] = {
            index: st.index + 1,
            id: st.id,
            tool: st.toolName,
            ok: false,
            skipped: true,
            skipReason: reason,
            ms: 0,
            offsetMs: null,
            text: `Skipped (${reason})`,
            error: '',
            summary: `Skipped (${reason})`,
            compactArgs: compactStepArgs(st.toolName, st.args),
            stepMeta: null
          };
          recordLiveBatchStep(stepResults[st.index]);
        };

        const runStep = async (st) => {
          const stepNum = st.index + 1;
          const label = st.id ? `${st.toolName} (${st.id})` : st.toolName;
          const stT0 = nowFn();
          const offsetMs = stT0 - batchT0;
          recordRunningBatchStep(st, offsetMs);
          if (ctx?.appendLiveOutput) {
            ctx.appendLiveOutput(`[${stepNum}/${totalCount}] Starting ${label}...\n`);
          }
          lastSubcallMarkAt = Math.max(lastSubcallMarkAt, stT0);
          let detachedJobId = null;
          const subCtx = {
            callId: ctx?.callId || 0,
            sessionId: ctx?.sessionId || '',
            authCtx: ctx?.authCtx || null,
            signal: ctx?.signal || null,
            allowShellScope: !!(ctx?.allowShellScope),
            appendLiveOutput: (chunk) => {
              if (!chunk || !ctx?.appendLiveOutput) return;
              // Keep batch live stream compact; individual sub-tool lines remain visible while running
              ctx.appendLiveOutput(chunk);
            },
            onDetachedJob: (jobId) => {
              if (jobId) {
                detachedJobId = jobId;
                if (ctx?.appendLiveOutput) {
                  ctx.appendLiveOutput(`[${stepNum}/${totalCount}] ${label} detached to ${jobId}\n`);
                }
              }
            },
            recordSnapshot: (entries, reason) => snapCollector.record(entries, reason)
          };
          try {
            const curRoot = deps.getProjectRoot();
            const curCanonRoot = deps.pathGuard.realpathOrAncestor(curRoot);
            const res = await deps.runSingleToolCore(st.toolObj, st.args, subCtx, curRoot, curCanonRoot);
            const ms = nowFn() - stT0;
            const ok = !res.isError;
            const stepMeta = res.meta || null;
            if (st.toolObj.write || snapCollector.hasData()) hasWrites = true;
            if (ok && stepMeta) {
              if (st.toolName === 'edit_file' || st.toolName === 'edit_files') {
                totalAddedLines += Number(stepMeta.addedLines || 0);
                totalRemovedLines += Number(stepMeta.removedLines || 0);
              } else if (st.toolName === 'write_file') {
                if (stepMeta.addedLines != null || stepMeta.removedLines != null) {
                  totalAddedLines += Number(stepMeta.addedLines || 0);
                  totalRemovedLines += Number(stepMeta.removedLines || 0);
                } else {
                  totalAddedLines += Number(stepMeta.lines || 0);
                }
              } else if (st.toolName === 'write_files') {
                if (stepMeta.addedLines != null || stepMeta.removedLines != null) {
                  totalAddedLines += Number(stepMeta.addedLines || 0);
                  totalRemovedLines += Number(stepMeta.removedLines || 0);
                } else if (Array.isArray(stepMeta.files)) {
                  for (const f of stepMeta.files) totalAddedLines += Number(f?.lines || 0);
                }
              } else if (st.toolName === 'delete_file') {
                totalRemovedLines += Number(stepMeta.removedLines || 0);
              }
            }
            const summary = deps.formatCallSummary(st.toolName, st.args, stepMeta);
            stepResults[st.index] = {
              index: stepNum,
              id: st.id,
              tool: st.toolName,
              ok,
              skipped: false,
              ms,
              offsetMs,
              text: res.text,
              error: ok ? '' : (res.error || res.text),
              summary: detachedJobId ? `${summary} (detached: ${detachedJobId})` : summary,
              compactArgs: compactStepArgs(st.toolName, st.args),
              stepMeta
            };
            if (ctx?.appendLiveOutput) {
              ctx.appendLiveOutput(`[${stepNum}/${totalCount}] ${label} ${ok ? 'done' : 'ERROR'} (${ms}ms)\n`);
            }
            recordLiveBatchStep(stepResults[st.index]);
            if (!ok && stopOnError) stoppedByError = true;
          } catch (err) {
            if (err instanceof ScopeError) throw err;
            const ms = nowFn() - stT0;
            const curRoot = deps.getProjectRoot();
            const curCanonRoot = deps.pathGuard.realpathOrAncestor(curRoot);
            const safeMsg = deps.redactSecrets(redactProjectRoot(err && err.message ? err.message : String(err), curRoot, curCanonRoot, deps.fs.getExtraRootsForRedaction()));
            stepResults[st.index] = {
              index: stepNum,
              id: st.id,
              tool: st.toolName,
              ok: false,
              skipped: false,
              ms,
              offsetMs,
              text: `Error: ${safeMsg}`,
              error: safeMsg,
              summary: `Error: ${safeMsg.slice(0, 120)}`,
              compactArgs: compactStepArgs(st.toolName, st.args),
              stepMeta: null
            };
            if (ctx?.appendLiveOutput) {
              ctx.appendLiveOutput(`[${stepNum}/${totalCount}] ${label} ERROR (${ms}ms): ${safeMsg.split(/\r?\n/)[0].slice(0, 160)}\n`);
            }
            recordLiveBatchStep(stepResults[st.index]);
            if (stopOnError) stoppedByError = true;
          }
        };

        try {
          for (const wave of waves) {
            if (ctx?.signal?.aborted) {
              for (const st of wave.steps) markSkipped(st, 'aborted');
              continue;
            }
            if (stoppedByError) {
              for (const st of wave.steps) markSkipped(st, 'stopped on prior error');
              continue;
            }
            if (!wave.parallel || wave.steps.length <= 1) {
              for (const st of wave.steps) {
                if (ctx?.signal?.aborted) {
                  markSkipped(st, 'aborted');
                  continue;
                }
                if (stoppedByError) {
                  markSkipped(st, 'stopped on prior error');
                  continue;
                }
                const proceed = await waitForBatchSubcallSlot();
                if (!proceed || ctx?.signal?.aborted) {
                  markSkipped(st, 'aborted');
                  continue;
                }
                if (stoppedByError) {
                  markSkipped(st, 'stopped on prior error');
                  continue;
                }
                await runStep(st);
                lastSubcallMarkAt = Math.max(lastSubcallMarkAt, nowFn());
              }
            } else {
              const waveIsLocalReadOnly = wave.steps.every(
                st => deps.READ_ONLY_TOOLS.has(st.toolName) && st.toolName !== 'fetch_url'
              );
              let cursor = 0;
              const workerCount = Math.min(BATCH_MAX_PARALLEL_READS, wave.steps.length);
              const workers = Array.from({ length: workerCount }, async () => {
                while (true) {
                  const pos = cursor++;
                  if (pos >= wave.steps.length) break;
                  const st = wave.steps[pos];
                  if (ctx?.signal?.aborted) {
                    markSkipped(st, 'aborted');
                    continue;
                  }
                  if (stoppedByError) {
                    markSkipped(st, 'stopped on prior error');
                    continue;
                  }
                  if (!waveIsLocalReadOnly) {
                    const proceed = await waitForBatchSubcallSlot();
                    if (!proceed || ctx?.signal?.aborted) {
                      markSkipped(st, 'aborted');
                      continue;
                    }
                    if (stoppedByError) {
                      markSkipped(st, 'stopped on prior error');
                      continue;
                    }
                  }
                  await runStep(st);
                }
              });
              await Promise.all(workers);
            }
          }
        } finally {
          // Always persist unified Undo snapshot for any completed writes, even if a later step failed/aborted
          if (snapCollector.hasData() && ctx?.recordSnapshot) {
            ctx.recordSnapshot(snapCollector.getEntries(), snapCollector.getUnavailableReason());
          }
        }

        let okCount = 0;
        let failedCount = 0;
        let skippedCount = 0;
        for (const r of stepResults) {
          if (!r) continue;
          if (r.skipped) skippedCount++;
          else if (r.ok) okCount++;
          else failedCount++;
        }

        const totalMs = nowFn() - batchT0;
        const batchLabel = (ctx && ctx._batchLabel) ? ctx._batchLabel : 'batch';
        const headerLine = `${batchLabel}: ${okCount}/${totalCount} succeeded (${failedCount} failed, ${skippedCount} skipped) in ${totalMs}ms`;

        // Budget the exact headers and separators; measure bodies only after redaction.
        let remBudget = effMaxOut - headerLine.length;
        const sections = [];
        let firstErrorMsg = '';

        const BATCH_KEEP_PROJECT_ROOT_TOOLS = new Set(['available_paths', 'project_summary']);

        for (let i = 0; i < totalCount; i++) {
          const r = stepResults[i];
          const statusTag = r.skipped ? ' · SKIPPED' : (r.ok ? ' · ok' : ' · ERROR');
          const idTag = r.id ? ` (${r.id})` : '';
          const stepHeader = `\n\n=== [${i + 1}/${totalCount}] ${r.tool}${idTag}${statusTag} (${r.ms}ms) ===\n`;
          const body = r.skipped
            ? `Skipped (${r.skipReason || 'stopped on prior error'})`
            : (r.ok && BATCH_KEEP_PROJECT_ROOT_TOOLS.has(r.tool)
              ? deps.redactSecrets(r.text || '')
              : deps.redactSecrets(redactProjectRoot(r.text || '', projectRoot, canonicalRoot, deps.fs.getExtraRootsForRedaction())));
          remBudget -= stepHeader.length;
          if (!r.ok && !r.skipped && !firstErrorMsg) {
            firstErrorMsg = `[${i + 1}/${totalCount}] ${r.tool}: ${String(r.error || body).split(/\r?\n/)[0].slice(0, 300)}`;
          }
          sections.push({ stepHeader, body });
        }

        // Allocate shortest first so spare space reaches long results in either order.
        // Sort a copy: the reply and error reporting stay in request order.
        const marker = '\n[... truncated for batch budget]';
        allocateWaterFillingBudget(sections, remBudget, (s) => s.body.length, (section, share) => {
          if (section.body.length > share) {
            section.body = share < marker.length
              ? safePrefix(marker, share)
              : safePrefix(section.body, share - marker.length) + marker;
          }
          return section.body.length;
        });
        const outText = headerLine + sections.map(s => s.stepHeader + s.body).join('');
        const batchIsError = okCount === 0 || (stopOnError && failedCount > 0);
        const BATCH_STEP_OUTPUT_PREVIEW_CAP = 6000;
        const previewMarker = '\n[... truncated for preview]';
        const capStepOutputPreview = (raw) => {
          if (!raw) return '';
          if (raw.length <= BATCH_STEP_OUTPUT_PREVIEW_CAP) return raw;
          return safePrefix(raw, BATCH_STEP_OUTPUT_PREVIEW_CAP - previewMarker.length) + previewMarker;
        };
        const meta = {
          mode: effMode,
          stopOnError,
          subcallMinIntervalMs: BATCH_SUBCALL_MIN_INTERVAL_MS,
          totalCount,
          okCount,
          failedCount,
          skippedCount,
          tools: validatedSteps.map(s => s.toolName),
          hasWrites,
          addedLines: totalAddedLines,
          removedLines: totalRemovedLines,
          stepSummaries: stepResults.filter(Boolean).map(buildCompactBatchStepPreview),
          steps: stepResults.map((r, i) => ({
            index: r.index,
            id: r.id,
            tool: r.tool,
            ok: r.ok,
            skipped: r.skipped,
            ms: r.ms,
            offsetMs: r.offsetMs ?? null,
            summary: r.summary,
            error: r.error ? String(r.error).slice(0, 600) : '',
            ...(r.ok && !r.skipped && sections[i]?.body ? { output: capStepOutputPreview(sections[i].body) } : {}),
            args: r.compactArgs,
            meta: r.stepMeta
          }))
        };
        return {
          text: outText,
          meta,
          isError: batchIsError,
          error: batchIsError ? (firstErrorMsg || headerLine) : ''
        };
      }
    },
    {
      name: 'batch_read',

      friendlyName: "Batch Read-Only Calls",

      summary: "Execute up to 15 read-only tool calls in parallel in a single turn (readOnlyHint: true).",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const toolsList = Array.isArray(m.tools)
        ? m.tools
        : (Array.isArray(a.calls) ? a.calls.map(x => x?.tool).filter(Boolean) : []);
      const n = m.totalCount != null ? m.totalCount : toolsList.length;
      const preview = toolsList.slice(0, 4).join(', ') + (toolsList.length > 4 ? `, +${toolsList.length - 4} more` : '');
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const stats = [adds > 0 ? `+${adds}` : '', dels > 0 ? `-${dels}` : ''].filter(Boolean).join(' ');
      return `Batch Read (${n} call${n === 1 ? '' : 's'}${preview ? ': ' + preview : ''})${stats ? ' ' + stats : ''}`;

      },
      compactMeta(meta) {
        return { ...meta, steps: undefined };
      },
      category: 'Workflow',
      description: 'Execute 1 to 15 read-only Easy MCP tool calls in parallel (up to 5 concurrent workers) in a single turn. For search-only batches (search_files / find_files), prefer batch_search instead. Prefer batch_read over batch for mixed read-only exploration (reading files, git status/diff, outlines, background_job status/list). Rejects any mutating or command-executing sub-call before execution.',
      inputSchema: {
        type: 'object',
        properties: {
          calls: {
            type: 'array',
            minItems: 1,
            maxItems: 15,
            description: 'Ordered list of 1 to 15 read-only sub-tool calls to execute in parallel.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Optional caller-assigned label for this step.' },
                tool: { type: 'string', minLength: 1, description: 'Name of a read-only tool to invoke (cannot be "batch", "batch_read", or "batch_search").' },
                arguments: { type: 'object', description: 'Arguments object passed to the sub-tool.' }
              },
              required: ['tool']
            }
          },
          stop_on_error: {
            type: 'boolean',
            description: 'Stop executing remaining steps after the first error (defaults to false).'
          },
          max_output_chars: {
            type: 'integer',
            minimum: 8000,
            maximum: 100000,
            description: 'Total character budget distributed fairly across step outputs (8000–100000, default 60000).'
          }
        },
        required: ['calls']
      },
      async run({ calls, stop_on_error, max_output_chars }, ctx, deps) {
        for (let i = 0; i < calls.length; i++) {
          const rawStep = calls[i] || {};
          const stepToolName = String(rawStep.tool || '').trim();
          if (!stepToolName) throw codedError('VALIDATION_ERROR', `Invalid calls[${i}].tool: must be a non-empty string`);
          if (BATCH_TOOL_NAMES.has(stepToolName)) {
            throw codedError('NESTED_BATCH', `Nested batch calls are not allowed (calls[${i}])`);
          }
          const { normalizedArgs } = deps.validateToolInvocation(
            stepToolName,
            rawStep.arguments,
            ctx?.authCtx || null,
            { argFieldPrefix: `calls[${i}].arguments`, disallowBatch: true }
          );
          if (!isStepReadOnly(deps, stepToolName, normalizedArgs)) {
            throw codedError('BATCH_NON_READONLY', `Tool "${stepToolName}" is not read-only and cannot be used inside batch_read (calls[${i}]); use batch instead.`);
          }
        }
        const batchTool = deps.getTools().find(t => t.name === 'batch');
        return await batchTool.run({
          calls,
          mode: 'parallel_reads',
          stop_on_error: stop_on_error ?? false,
          max_output_chars
        }, { ...ctx, _batchLabel: 'batch_read' });
      }
    },
    {
      name: 'batch_search',

      friendlyName: "Batch Search Calls",

      summary: "Execute up to 15 search_files / find_files calls in parallel in a single turn (readOnlyHint: true).",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const toolsList = Array.isArray(m.tools)
        ? m.tools
        : (Array.isArray(a.calls) ? a.calls.map(x => x?.tool).filter(Boolean) : []);
      const n = m.totalCount != null ? m.totalCount : toolsList.length;
      const preview = toolsList.slice(0, 4).join(', ') + (toolsList.length > 4 ? `, +${toolsList.length - 4} more` : '');
      return `Batch Search (${n} call${n === 1 ? '' : 's'}${preview ? ': ' + preview : ''})`;

      },
      compactMeta(meta) {
        return { ...meta, steps: undefined };
      },
      category: 'Workflow',
      description: 'Execute 1 to 15 search calls (search_files and find_files) in parallel (up to 5 concurrent workers) in a single turn. Use batch_search instead of batch_read whenever you are running multiple searches. Rejects any non-search sub-call before execution.',
      inputSchema: {
        type: 'object',
        properties: {
          calls: {
            type: 'array',
            minItems: 1,
            maxItems: 15,
            description: 'Ordered list of 1 to 15 search_files or find_files sub-tool calls to execute in parallel.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Optional caller-assigned label for this step.' },
                tool: { type: 'string', enum: ['search_files', 'find_files'], description: 'Search tool to invoke: "search_files" or "find_files".' },
                arguments: { type: 'object', description: 'Arguments object passed to the search tool.' }
              },
              required: ['tool']
            }
          },
          stop_on_error: {
            type: 'boolean',
            description: 'Stop executing remaining search steps after the first error (defaults to false).'
          },
          max_output_chars: {
            type: 'integer',
            minimum: 8000,
            maximum: 100000,
            description: 'Total character budget distributed fairly across search outputs (8000–100000, default 60000).'
          }
        },
        required: ['calls']
      },
      async run({ calls, stop_on_error, max_output_chars }, ctx, deps) {
        for (let i = 0; i < calls.length; i++) {
          const rawStep = calls[i] || {};
          const stepToolName = String(rawStep.tool || '').trim();
          if (!stepToolName) throw codedError('VALIDATION_ERROR', `Invalid calls[${i}].tool: must be a non-empty string`);
          if (BATCH_TOOL_NAMES.has(stepToolName)) {
            throw codedError('NESTED_BATCH', `Nested batch calls are not allowed (calls[${i}])`);
          }
          if (!SEARCH_BATCH_TOOLS.has(stepToolName)) {
            throw codedError('BATCH_NON_SEARCH', `Tool "${stepToolName}" is not a search tool and cannot be used inside batch_search (calls[${i}]); only search_files and find_files are allowed — use batch_read or batch instead.`);
          }
          deps.validateToolInvocation(
            stepToolName,
            rawStep.arguments,
            ctx?.authCtx || null,
            { argFieldPrefix: `calls[${i}].arguments`, disallowBatch: true }
          );
        }
        const batchTool = deps.getTools().find(t => t.name === 'batch');
        return await batchTool.run({
          calls,
          mode: 'parallel_reads',
          stop_on_error: stop_on_error ?? false,
          max_output_chars
        }, { ...ctx, _batchLabel: 'batch_search' });
      }
    },
];

module.exports = {
  tools,
  BATCH_SUBCALL_MIN_INTERVAL_MS,
  BATCH_TOOL_NAMES,
  SEARCH_BATCH_TOOLS,
  isStepReadOnly,
  createBatchSnapshotCollector
};
