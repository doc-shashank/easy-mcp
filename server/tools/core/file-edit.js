'use strict';

const fs = require('fs');
const { sha256Buf, codedError } = require('../../security');
const {
  formatLineContext,
  applyFileEditBatch,
  formatEditShiftBullets,
  formatUnifiedDiffPreview,
  countLineDiff,
  detectMajorityCrlf
} = require('../shared/edit-engine');
const { readTextFileAsync } = require('../shared/fs-helpers');
const { formatBytesShort, safePrefix, escapeRegExpStr, sanitizeFsError } = require('../shared/output');
const { compileExcludePatterns, discoverMatchingFilesAsync } = require('./search');

function buildPostEditSnippets(text, applied, maxChars = 2000) {
  const updatedLines = text.replace(/\r\n/g, '\n').split('\n');
  if (!updatedLines.length) return '';
  const blocks = [];
  let used = 0;
  let omitted = 0;
  for (let i = 0; i < applied.length; i++) {
    const e = applied[i];
    if (!e || e.occurrences > 1) continue;
    const rawStart = e.finalStartLine != null ? e.finalStartLine : (e.mode === 'insert-after' ? (e.afterLine + 1) : (e.startLine || 1));
    const start = Math.max(1, Math.min(updatedLines.length, rawStart));
    const rawEnd = e.finalEndLine != null ? e.finalEndLine : (start + Math.max(0, (e.newLines || 1) - 1));
    const spanEnd = Math.min(updatedLines.length, Math.max(start, Math.min(rawEnd, start + 5)));
    const snippet = formatLineContext(updatedLines, start, spanEnd);
    if (!snippet) continue;
    const block = applied.length > 1 ? `[Edit #${i + 1}]\n${snippet}` : snippet;
    const addLen = block.length + (blocks.length ? 2 : 0);
    if (used + addLen > maxChars) {
      if (blocks.length === 0) {
        blocks.push(block.slice(0, maxChars) + '\n[...]');
        used = maxChars;
      } else {
        omitted++;
      }
      continue;
    }
    blocks.push(block);
    used += addLen;
  }
  if (!blocks.length) return '';
  if (omitted > 0) blocks.push(`[... ${omitted} more hunk snippet${omitted === 1 ? '' : 's'} omitted]`);
  return blocks.join('\n\n');
}

const tools = [
    {
      name: 'edit_file',

      friendlyName: "Edit File",

      summary: "Apply search/replace or line-range edits (with optional batch edits).",

      annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const p = fileNameOf(m.path || a.path || '(unknown)');
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const stats = [adds > 0 ? `+${adds}` : '', dels > 0 ? `-${dels}` : ''].filter(Boolean).join(' ');
      const verb = (m.dryRun ?? a.dry_run) ? 'Dry-run edit' : 'Edited';
      return `${verb} ${p}${stats ? ' ' + stats : ''}`;

      },
      compactMeta(meta) {
        if (!Array.isArray(meta.edits)) return meta;
        const { edits, ...rest } = meta;
        return rest;
      },
      category: 'File Write',
      description: 'Edit an existing file. Prefer search/replace mode (old_text + new_text with 2–3 lines of surrounding context, optionally scoped to a single symbol). Use line-range mode (start_line[/end_line] or insert_after_line + expected_start/expected_end) only for large contiguous blocks, and NEVER combine old_text/symbol with line numbers or mix top-level edit params with edits: [...]. Pass dry_run: true to preview unified diffs without writing.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, description: 'Relative path to the existing file to edit.' },
          old_text: { type: 'string', description: 'Search/replace mode: exact text to find (cannot combine with line-range params).' },
          new_text: { type: 'string', description: 'Replacement or inserted text (pass "" in line-range mode to delete lines).' },
          symbol: { type: 'string', minLength: 1, description: 'Optional symbol name (resolved via file_outline) to scope old_text matching to that symbol\'s line span (requires old_text; cannot combine with line-range params).' },
          replace_all: { type: 'boolean', description: 'Search/replace mode: replace every occurrence of old_text instead of requiring a unique match.' },
          start_line: { type: 'number', description: 'Line-range mode: 1-based first line to replace/delete (cannot combine with old_text or insert_after_line).' },
          end_line: { type: 'number', description: 'Line-range mode: 1-based last line to replace/delete (inclusive; defaults to start_line).' },
          insert_after_line: { type: 'number', description: 'Insert mode: 0-based line number after which to insert new_text (0 inserts at top of file).' },
          expected_start: { type: 'string', description: 'Optional anchor text expected on start_line (or insert_after_line) to prevent stale-line edits.' },
          expected_end: { type: 'string', description: 'Optional anchor text expected on end_line to prevent stale-line edits.' },
          dry_run: { type: 'boolean', description: 'Optional: validate and preview unified diff hunks without writing to disk or recording an Undo snapshot (default false).' },
          line_coords: {
            type: 'string',
            enum: ['original', 'sequential'],
            description: 'Coordinate basis for line-range / insert_after_line edits in a batch: "original" (default) evaluates all line numbers against the pre-call file and auto-shifts when earlier edits insert or delete lines; "sequential" applies edits in array order against the live mutated buffer without auto-shifting.'
          },
          edits: {
            type: 'array',
            description: 'Atomic batch of up to 50 edit objects applied to the same file.',
            items: {
              type: 'object',
              properties: {
                old_text: { type: 'string', description: 'Exact text to find in search/replace mode.' },
                new_text: { type: 'string', description: 'Replacement or inserted text.' },
                symbol: { type: 'string', minLength: 1, description: 'Optional symbol name (resolved via file_outline) to scope old_text matching to that symbol\'s line span.' },
                replace_all: { type: 'boolean', description: 'Replace all occurrences of old_text.' },
                start_line: { type: 'number', description: '1-based start line for line-range replacement/deletion.' },
                end_line: { type: 'number', description: '1-based end line (inclusive) for line-range replacement/deletion.' },
                insert_after_line: { type: 'number', description: '0-based line after which to insert new_text.' },
                expected_start: { type: 'string', description: 'Optional anchor text expected on start_line.' },
                expected_end: { type: 'string', description: 'Optional anchor text expected on end_line.' }
              },
              required: ['new_text']
            }
          }
        },
        required: ['path']
      },
      write: true,
      async run({ path: p, old_text, new_text, symbol, replace_all, start_line, end_line, insert_after_line, expected_start, expected_end, dry_run, line_coords, edits }, ctx, deps) {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const isDryRun = !!dry_run;
        const lineCoordsMode = line_coords === 'sequential' ? 'sequential' : 'original';
        let list;
        if (edits !== undefined) {
          const hasTopLevelEdit = old_text !== undefined || new_text !== undefined ||
            symbol !== undefined ||
            start_line !== undefined || end_line !== undefined ||
            insert_after_line !== undefined || expected_start !== undefined || expected_end !== undefined;
          if (hasTopLevelEdit) {
            throw new Error('Cannot combine edits: [...] with top-level edit parameters (old_text, new_text, symbol, start_line, end_line, insert_after_line).');
          }
          if (!Array.isArray(edits) || edits.length === 0) throw new Error('edits must be a non-empty array of edit objects');
          if (edits.length > 50) throw new Error('Too many edits in one call (limit 50)');
          list = edits;
        } else {
          list = [{ old_text, new_text, symbol, replace_all, start_line, end_line, insert_after_line, expected_start, expected_end }];
        }
        const abs = deps.pathGuard.resolveInProject(p);
        if (typeof deps.pathGuard.assertWritable === 'function') deps.pathGuard.assertWritable(abs);
        deps.pathGuard.assertNotSensitive(abs);
        deps.pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
        const rel = deps.pathGuard.relOf(abs);
        const eolRoot = (typeof deps.pathGuard.rootOf === 'function' ? deps.pathGuard.rootOf(abs)?.path : null) || deps.getProjectRoot();

        for (let i = 0; i < list.length; i++) {
          const it = list[i] || {};
          const prefix = list.length > 1 ? `Edit #${i + 1}: ` : '';
          const hasOld = it.old_text !== undefined;
          const hasSym = it.symbol !== undefined && String(it.symbol).trim() !== '';
          const hasLineRange = it.start_line !== undefined || it.end_line !== undefined;
          const hasInsert = it.insert_after_line !== undefined;
          if (hasOld && (hasLineRange || hasInsert)) {
            throw new Error(`${prefix}Cannot combine old_text with start_line, end_line, or insert_after_line.`);
          }
          if (hasSym && (hasLineRange || hasInsert)) {
            throw codedError('VALIDATION_ERROR', `${prefix}Cannot combine symbol with start_line, end_line, or insert_after_line.`);
          }
          if (hasSym && !hasOld) {
            throw codedError('VALIDATION_ERROR', `${prefix}symbol requires old_text + new_text.`);
          }
          if (hasInsert && hasLineRange) {
            throw new Error(`${prefix}Cannot combine insert_after_line with start_line or end_line.`);
          }
        }

        const cacheKey = isDryRun ? '' : deps.fs.makeEditCacheKey(ctx?.sessionId, 'edit_file', { path: rel, list, replace_all: !!replace_all, line_coords: lineCoordsMode });

        return await deps.fs.withFileLock(abs, async () => {
          if (!isDryRun) {
            const preIdemp = await deps.fs.tryGetIdempotentEditResult(cacheKey);
            if (preIdemp) return preIdemp;
          }

          let origText;
          try {
            origText = await readTextFileAsync(abs);
          } catch (err) {
            if (err && err.code === 'ENOENT') {
              throw new Error(`File "${rel}" does not exist yet. Use write_file to create it.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
            }
            throw deps.fs.wrapFsErr(err, rel);
          }

          let text = origText;
          let applied = [];
          let netDelta = 0;

          try {
            const batchRes = applyFileEditBatch(origText, list, rel, {
              defaultReplaceAll: !!replace_all,
              prefixOf: (idx) => (list.length > 1 ? `Edit #${idx + 1}: ` : ''),
              labelOf: (idx) => `Edit #${idx + 1}`,
              lineCoordsMode,
              filePath: abs
            });
            text = batchRes.text;
            applied = batchRes.applied;
            netDelta = batchRes.netDelta;
          } catch (editErr) {
            if (!isDryRun) {
              const msg = String(editErr?.message || '');
              if (msg.includes('old_text not found') || msg.includes('expected_start mismatch') || msg.includes('expected_end mismatch')) {
                const idemp = await deps.fs.tryGetIdempotentEditResult(cacheKey);
                if (idemp) return idemp;
              }
            }
            throw editErr;
          }

          if (!/\n/.test(origText) && /\n/.test(text)) {
            const attrEol = await deps.fs.getRepoGitattributesEolAsync(eolRoot);
            if (attrEol) text = deps.fs.normalizeEol(text, attrEol);
          }

          const addedLines = applied.reduce((s, e) => s + (e.addedLines || 0), 0);
          const removedLines = applied.reduce((s, e) => s + (e.removedLines || 0), 0);

          if (isDryRun) {
            const diffPreview = formatUnifiedDiffPreview(rel, origText, text, 10000);
            const delta = [addedLines ? `+${addedLines}` : '', removedLines ? `-${removedLines}` : ''].filter(Boolean).join(' ');
            const dryText = `[DRY RUN — no files were modified]\nWould edit ${rel} (${applied.length} edit${applied.length === 1 ? '' : 's'}${delta ? ', ' + delta : ''})\n\n${diffPreview}`;
            return {
              text: dryText,
              meta: { path: rel, edits: applied, addedLines, removedLines, dryRun: true }
            };
          }

          const newBuf = Buffer.from(text, 'utf8');
          const postHash = sha256Buf(newBuf);
          await fs.promises.writeFile(abs, newBuf);
          if (ctx?.recordSnapshot) {
            const prevBuf = Buffer.from(origText, 'utf8');
            if (prevBuf.length <= deps.fs.MAX_SINGLE_SNAPSHOT_BYTES) {
              ctx.recordSnapshot([{ kind: 'file', abs, rel, existed: true, prevBuf, postHash }]);
            } else {
              ctx.recordSnapshot([], `File exceeded ${formatBytesShort(deps.fs.MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`);
            }
          }
          let msg;
          if (applied.length > 1) {
            const netNote = netDelta !== 0 ? `, net ${netDelta > 0 ? `+${netDelta}` : netDelta} line${Math.abs(netDelta) === 1 ? '' : 's'}` : '';
            const bullets = formatEditShiftBullets(applied);
            msg = `Edited ${rel} (${applied.length} edits applied${netNote})\n${bullets.join('\n')}`;
            const multiSnippets = buildPostEditSnippets(text, applied, 2000);
            if (multiSnippets) msg += `\n\n${multiSnippets}`;
          } else {
            const e = applied[0];
            if (e.mode === 'insert-after') {
              msg = `Edited ${rel} (inserted ${e.newLines} line${e.newLines === 1 ? '' : 's'} after line ${e.afterLine})`;
            } else if (e.occurrences > 1) {
              msg = `Edited ${rel} (${e.occurrences} occurrences replaced)`;
            } else if (e.newLines === 0) {
              msg = `Edited ${rel} (deleted lines ${e.startLine}–${e.endLine})`;
            } else {
              msg = `Edited ${rel} (lines ${e.startLine}–${e.endLine} replaced with ${e.newLines} line${e.newLines === 1 ? '' : 's'})`;
            }
            if (e.occurrences <= 1) {
              const updatedLines = text.replace(/\r\n/g, '\n').split('\n');
              if (updatedLines.length > 0) {
                const ctxStart = e.mode === 'insert-after'
                  ? Math.max(1, e.afterLine + 1)
                  : Math.max(1, e.startLine || 1);
                const spanCount = Math.max(1, Math.min(e.newLines || 1, 10));
                const ctxEnd = Math.min(updatedLines.length, ctxStart + spanCount - 1);
                const snippet = formatLineContext(updatedLines, Math.min(ctxStart, updatedLines.length), ctxEnd);
                if (snippet) {
                  const clipped = snippet.length > 1500 ? snippet.slice(0, 1500) + '\n[...]' : snippet;
                  msg += `\n\n${clipped}`;
                }
              }
            }
          }
          const resObj = { text: msg, meta: { path: rel, edits: applied, addedLines, removedLines } };
          deps.fs.recordIdempotentEditResult(cacheKey, resObj, new Map([[abs, postHash]]));
          return resObj;
        });
      }
    },
    {
      name: 'edit_files',

      friendlyName: "Edit Multiple Files",

      summary: "Apply search/replace or line-range edits atomically across multiple files.",

      annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const list = (Array.isArray(m.files)
        ? m.files.map(x => x.path)
        : (Array.isArray(a.edits) ? [...new Set(a.edits.map(x => x?.path).filter(Boolean))] : [])).map(fileNameOf);
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const stats = [adds > 0 ? `+${adds}` : '', dels > 0 ? `-${dels}` : ''].filter(Boolean).join(' ');
      const verb = (m.dryRun ?? a.dry_run) ? 'Dry-run edit' : 'Edited';
      if (list.length === 1) return `${verb} ${list[0]}${stats ? ' ' + stats : ''}`;
      const preview = list.slice(0, 3).join(', ') + (list.length > 3 ? ` +${list.length - 3} more` : '');
      return `${verb} ${list.length} files${preview ? ': ' + preview : ''}${stats ? ' (' + stats + ')' : ''}`;

      },
      compactMeta(meta) {
        if (!Array.isArray(meta.files)) return meta;
        return {
          ...meta,
          files: meta.files.map(({ edits, ...rest }) => rest)
        };
      },
      category: 'File Write',
      description: 'Apply edits across multiple files (up to 25 files, 100 edits) with one combined Undo snapshot. Prefer old_text + new_text with 2–3 lines of surrounding context (optionally scoped with symbol) and NEVER combine old_text/symbol with line numbers. Atomic all-or-nothing by default; pass continue_on_error: true to apply succeeding files and report failing files, or dry_run: true to preview diffs without writing.',
      inputSchema: {
        type: 'object',
        properties: {
          line_coords: {
            type: 'string',
            enum: ['original', 'sequential'],
            description: 'Coordinate basis for line-range / insert_after_line edits per file: "original" (default) evaluates all line numbers against each pre-call file and auto-shifts when earlier edits insert or delete lines; "sequential" applies edits in array order against the live mutated buffer without auto-shifting.'
          },
          continue_on_error: {
            type: 'boolean',
            description: 'Optional: when true, apply files whose edits succeed atomically and report failing files with closest-region diagnostics instead of aborting the whole call (default false).'
          },
          dry_run: {
            type: 'boolean',
            description: 'Optional: validate and preview unified diff hunks for all files without writing to disk or recording an Undo snapshot (default false).'
          },
          edits: {
            type: 'array',
            minItems: 1,
            maxItems: 100,
            description: 'Batch of edits across one or more files (up to 25 unique files, 100 total edits).',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', minLength: 1, description: 'Relative file path inside the project.' },
                old_text: { type: 'string', description: 'Search/replace mode: exact text to find (cannot combine with line-range params).' },
                new_text: { type: 'string', description: 'Replacement or inserted text (pass "" in line-range mode to delete lines).' },
                symbol: { type: 'string', minLength: 1, description: 'Optional symbol name (resolved via file_outline) to scope old_text matching to that symbol\'s line span.' },
                replace_all: { type: 'boolean', description: 'Replace all occurrences of old_text instead of requiring a unique match.' },
                start_line: { type: 'number', description: '1-based start line for line-range replacement/deletion.' },
                end_line: { type: 'number', description: '1-based end line (inclusive) for line-range replacement/deletion.' },
                insert_after_line: { type: 'number', description: '0-based line after which to insert new_text (0 inserts at top of file).' },
                expected_start: { type: 'string', description: 'Optional anchor text expected on start_line (or insert_after_line).' },
                expected_end: { type: 'string', description: 'Optional anchor text expected on end_line.' }
              },
              required: ['path', 'new_text']
            }
          }
        },
        required: ['edits']
      },
      write: true,
      async run({ edits, line_coords, continue_on_error, dry_run }, ctx, deps) {
        if (!Array.isArray(edits) || edits.length === 0) {
          throw new Error('edits must be a non-empty array of edit objects');
        }
        if (edits.length > 100) {
          throw new Error('Too many edits in edit_files (limit 100)');
        }
        const isDryRun = !!dry_run;
        const continueOnError = !!continue_on_error;
        const lineCoordsMode = line_coords === 'sequential' ? 'sequential' : 'original';
        const fileGroups = new Map();
        const normalizedForCache = [];
        for (let i = 0; i < edits.length; i++) {
          const it = edits[i] || {};
          const prefix = `Edit #${i + 1}: `;
          if (typeof it.path !== 'string' || !it.path.trim()) {
            throw new Error(`${prefix}path must be a non-empty string`);
          }
          const hasOld = it.old_text !== undefined;
          const hasSym = it.symbol !== undefined && String(it.symbol).trim() !== '';
          const hasLineRange = it.start_line !== undefined || it.end_line !== undefined;
          const hasInsert = it.insert_after_line !== undefined;
          if (hasOld && (hasLineRange || hasInsert)) {
            throw new Error(`${prefix}Cannot combine old_text with start_line, end_line, or insert_after_line.`);
          }
          if (hasSym && (hasLineRange || hasInsert)) {
            throw codedError('VALIDATION_ERROR', `${prefix}Cannot combine symbol with start_line, end_line, or insert_after_line.`);
          }
          if (hasSym && !hasOld) {
            throw codedError('VALIDATION_ERROR', `${prefix}symbol requires old_text + new_text.`);
          }
          if (hasInsert && hasLineRange) {
            throw new Error(`${prefix}Cannot combine insert_after_line with start_line or end_line.`);
          }
          const abs = deps.pathGuard.resolveInProject(it.path);
          if (typeof deps.pathGuard.assertWritable === 'function') deps.pathGuard.assertWritable(abs);
          deps.pathGuard.assertNotSensitive(abs);
          deps.pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
          const rel = deps.pathGuard.relOf(abs);
          const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
          let grp = fileGroups.get(key);
          if (!grp) {
            if (fileGroups.size >= 25) {
              throw new Error('Too many unique files in edit_files (limit 25)');
            }
            grp = { abs, rel, items: [] };
            fileGroups.set(key, grp);
          }
          grp.items.push({ globalIdx: i, item: it });
          normalizedForCache.push({ ...it, path: rel });
        }

        const cacheKey = isDryRun ? '' : deps.fs.makeEditCacheKey(ctx?.sessionId, 'edit_files', { edits: normalizedForCache, line_coords: lineCoordsMode, continue_on_error: continueOnError });
        const lockPaths = [...fileGroups.values()].map(g => g.abs);
        const projectRoot = deps.getProjectRoot();
        const canonicalRoot = deps.pathGuard.realpathOrAncestor(projectRoot);

        return await deps.fs.withFileLock(lockPaths, async () => {
          if (!isDryRun) {
            const preIdemp = await deps.fs.tryGetIdempotentEditResult(cacheKey);
            if (preIdemp) return preIdemp;
          }

          const prepared = [];
          const failedFiles = [];
          const fileNotFoundErrors = [];
          let totalNotFoundFiles = 0;
          try {
            for (const grp of fileGroups.values()) {
              const { abs, rel, items } = grp;
              let origText;
              try {
                origText = await readTextFileAsync(abs);
              } catch (err) {
                const wrapped = (err && err.code === 'ENOENT')
                  ? new Error(`File "${rel}" does not exist yet. Use write_file to create it.${await deps.fs.suggestNearbyFilesAsync(abs)}`)
                  : deps.fs.wrapFsErr(err, rel);
                if (continueOnError) {
                  failedFiles.push({ path: rel, code: err?.code || 'READ_ERROR', message: sanitizeFsError(wrapped, rel, projectRoot, canonicalRoot, deps.fs.getExtraRootsForRedaction()) });
                  continue;
                }
                throw wrapped;
              }

              let batchRes;
              try {
                batchRes = applyFileEditBatch(origText, items.map(e => e.item), rel, {
                  defaultReplaceAll: false,
                  prefixOf: (idx) => `Edit #${items[idx].globalIdx + 1} (${rel}): `,
                  labelOf: (idx) => `Edit #${items[idx].globalIdx + 1}`,
                  lineCoordsMode,
                  filePath: abs
                });
              } catch (err) {
                if (continueOnError) {
                  failedFiles.push({
                    path: rel,
                    code: err?.code || 'EDIT_ERROR',
                    message: sanitizeFsError(err, rel, projectRoot, canonicalRoot, deps.fs.getExtraRootsForRedaction())
                  });
                  continue;
                }
                if (fileGroups.size > 1 && err && err.code === 'EDIT_NOT_FOUND') {
                  totalNotFoundFiles++;
                  if (fileNotFoundErrors.length < 5) fileNotFoundErrors.push(err);
                  continue;
                }
                throw err;
              }
              let text = batchRes.text;
              const applied = batchRes.applied;

              if (!/\n/.test(origText) && /\n/.test(text)) {
                const eolRoot = (typeof deps.pathGuard.rootOf === 'function' ? deps.pathGuard.rootOf(abs)?.path : null) || deps.getProjectRoot();
                const attrEol = await deps.fs.getRepoGitattributesEolAsync(eolRoot);
                if (attrEol) text = deps.fs.normalizeEol(text, attrEol);
              }
              const prevBuf = Buffer.from(origText, 'utf8');
              const newBuf = Buffer.from(text, 'utf8');
              prepared.push({
                abs,
                rel,
                origText,
                text,
                prevBuf,
                newBuf,
                postHash: sha256Buf(newBuf),
                edits: applied,
                addedLines: applied.reduce((s, e) => s + (e.addedLines || 0), 0),
                removedLines: applied.reduce((s, e) => s + (e.removedLines || 0), 0)
              });
            }
            if (!continueOnError) {
              if (fileNotFoundErrors.length === 1) throw fileNotFoundErrors[0];
              if (fileNotFoundErrors.length > 1) {
                const more = totalNotFoundFiles > fileNotFoundErrors.length
                  ? `\n\n... (+${totalNotFoundFiles - fileNotFoundErrors.length} more failed files)`
                  : '';
                throw codedError(
                  'EDIT_NOT_FOUND',
                  `Multiple edits failed across files (${totalNotFoundFiles} files failed, showing ${fileNotFoundErrors.length}):\n\n${fileNotFoundErrors.map(e => e.message).join('\n\n---\n\n')}${more}`
                );
              }
            }
          } catch (editErr) {
            if (!isDryRun) {
              const msg = String(editErr?.message || '');
              if (msg.includes('old_text not found') || msg.includes('expected_start mismatch') || msg.includes('expected_end mismatch')) {
                const idemp = await deps.fs.tryGetIdempotentEditResult(cacheKey);
                if (idemp) return idemp;
              }
            }
            throw editErr;
          }

          const formatFailedSection = () => {
            if (!failedFiles.length) return '';
            const blocks = failedFiles.slice(0, 10).map(f => `- ${f.path}: ${f.message}`);
            if (failedFiles.length > 10) blocks.push(`... (+${failedFiles.length - 10} more failed files)`);
            return `[Failed files (${failedFiles.length})]\n${blocks.join('\n\n')}`;
          };

          const addedLines = prepared.reduce((s, f) => s + f.addedLines, 0);
          const removedLines = prepared.reduce((s, f) => s + f.removedLines, 0);

          if (isDryRun) {
            const parts = ['[DRY RUN — no files were modified]'];
            if (prepared.length > 0) {
              const perFileCap = Math.max(400, Math.floor(16000 / prepared.length));
              const diffBlocks = prepared.map(f => {
                const delta = [f.addedLines ? `+${f.addedLines}` : '', f.removedLines ? `-${f.removedLines}` : ''].filter(Boolean).join(' ');
                return `Would edit ${f.rel} (${f.edits.length} edit${f.edits.length === 1 ? '' : 's'}${delta ? ', ' + delta : ''})\n${formatUnifiedDiffPreview(f.rel, f.origText, f.text, perFileCap)}`;
              });
              parts.push(diffBlocks.join('\n\n'));
            }
            const failSec = formatFailedSection();
            if (failSec) parts.push(failSec);
            return {
              text: parts.join('\n\n'),
              meta: {
                files: prepared.map(f => ({ path: f.rel, edits: f.edits, addedLines: f.addedLines, removedLines: f.removedLines })),
                addedLines,
                removedLines,
                dryRun: true,
                ...(failedFiles.length > 0 ? { partialErrors: failedFiles.length, failedFiles: failedFiles.map(f => f.path) } : {})
              },
              isError: prepared.length === 0 && failedFiles.length > 0,
              error: (prepared.length === 0 && failedFiles.length > 0) ? failedFiles[0].message : ''
            };
          }

          if (prepared.length === 0 && failedFiles.length > 0) {
            const failSec = formatFailedSection();
            return {
              text: `edit_files: 0 files modified, ${failedFiles.length} file${failedFiles.length === 1 ? '' : 's'} failed\n\n${failSec}`,
              meta: {
                files: [],
                addedLines: 0,
                removedLines: 0,
                partialErrors: failedFiles.length,
                failedFiles: failedFiles.map(f => f.path)
              },
              isError: true,
              error: failedFiles[0].message
            };
          }

          const written = [];
          const snapEntries = [];
          let snapReason = '';
          const postHashes = new Map();
          try {
            for (const f of prepared) {
              await fs.promises.writeFile(f.abs, f.newBuf);
              written.push(f);
              postHashes.set(f.abs, f.postHash);
              if (!snapReason) {
                if (f.prevBuf.length <= deps.fs.MAX_SINGLE_SNAPSHOT_BYTES) {
                  snapEntries.push({ kind: 'file', abs: f.abs, rel: f.rel, existed: true, prevBuf: f.prevBuf, postHash: f.postHash });
                } else {
                  snapReason = `File ${f.rel} exceeded ${formatBytesShort(deps.fs.MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
                }
              }
            }
          } catch (err) {
            for (let i = written.length - 1; i >= 0; i--) {
              const w = written[i];
              try { await fs.promises.writeFile(w.abs, w.prevBuf); } catch {}
            }
            const failedItem = prepared[written.length];
            throw deps.fs.wrapFsErr(err, failedItem ? failedItem.rel : '');
          }

          if (ctx?.recordSnapshot) {
            ctx.recordSnapshot(snapReason ? [] : snapEntries, snapReason);
          }

          const linesOut = prepared.map(f => {
            const delta = [f.addedLines ? `+${f.addedLines}` : '', f.removedLines ? `-${f.removedLines}` : ''].filter(Boolean).join(' ');
            const headerLine = `Edited ${f.rel} (${f.edits.length} edit${f.edits.length === 1 ? '' : 's'}${delta ? ', ' + delta : ''})`;
            const hasShift = f.edits.length > 1 && f.edits.some(e =>
              e.lineShift !== 0 ||
              (e.mode === 'insert-after'
                ? e.finalStartLine !== ((e.origAfterLine ?? e.afterLine) + 1)
                : e.finalStartLine !== e.origStartLine)
            );
            if (!hasShift) return headerLine;
            return `${headerLine}\n${formatEditShiftBullets(f.edits, '  ').join('\n')}`;
          });
          const snippetBlocks = [];
          let snippetBudget = 2400;
          for (const f of prepared) {
            if (snippetBudget < 120) break;
            const perFileCap = Math.min(snippetBudget, Math.max(300, Math.floor(2400 / prepared.length)));
            const snip = buildPostEditSnippets(f.text, f.edits, perFileCap);
            if (!snip) continue;
            const block = `--- ${f.rel} ---\n${snip}`;
            if (block.length > snippetBudget && snippetBlocks.length > 0) break;
            snippetBlocks.push(block.length > snippetBudget ? block.slice(0, snippetBudget) + '\n[...]' : block);
            snippetBudget -= block.length + 2;
          }
          const failSec = formatFailedSection();
          const summaryText = linesOut.join('\n')
            + (snippetBlocks.length ? `\n\n${snippetBlocks.join('\n\n')}` : '')
            + (failSec ? `\n\n${failSec}` : '');
          const resObj = {
            text: summaryText,
            meta: {
              files: prepared.map(f => ({
                path: f.rel,
                edits: f.edits,
                addedLines: f.addedLines,
                removedLines: f.removedLines
              })),
              addedLines,
              removedLines,
              ...(failedFiles.length > 0 ? { partialErrors: failedFiles.length, failedFiles: failedFiles.map(f => f.path) } : {})
            }
          };
          if (failedFiles.length === 0) {
            deps.fs.recordIdempotentEditResult(cacheKey, resObj, postHashes);
          }
          return resObj;
        });
      }
    },
    {
      name: 'replace_in_files',

      friendlyName: "Replace Across Files",

      summary: "Search and replace literal text or regex across multiple files with unified Undo.",

      annotations: {"readOnlyHint":false,"destructiveHint":true,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const n = Array.isArray(m.files) ? m.files.length : (m.fileCount != null ? Number(m.fileCount) : 0);
      const reps = m.replacements != null ? Number(m.replacements) : null;
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const stats = [adds > 0 ? `+${adds}` : '', dels > 0 ? `-${dels}` : ''].filter(Boolean).join(' ');
      const verb = (m.dryRun ?? a.dry_run) ? 'Dry-run replace' : 'Replaced';
      const q = String(m.query ?? a.query ?? '').slice(0, 40);
      if (n > 0) {
        const repPart = reps != null ? ` (${reps} replacement${reps === 1 ? '' : 's'})` : '';
        return `${verb} in ${n} file${n === 1 ? '' : 's'}${repPart}${stats ? ' ' + stats : ''}`;
      }
      return q ? `${verb} "${q}"` : verb;

      },
      compactMeta(meta) {
        if (!Array.isArray(meta.files)) return meta;
        return {
          ...meta,
          files: meta.files.slice(0, 50)
        };
      },
      category: 'File Write',
      description: 'Search and replace literal text or a regular expression across matching files in the project (respects .gitignore, skips build/lock/minified/binary files, Secret Guard, and .git internals) with one combined 1-click Undo snapshot. Fails closed if matched files exceed max_files (default 50, max 100); pass dry_run: true to preview first.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, description: 'Literal text or regular expression pattern to find.' },
          replacement: { type: 'string', description: 'Replacement text (strictly literal when regex is false; supports $1..$9 and $& capture references when regex is true).' },
          path: { type: 'string', description: 'Optional relative subdirectory, single file, or mounted @alias root to scope replacements (defaults to ".").' },
          file_pattern: { type: 'string', description: 'Optional filename glob (e.g. "*.ts") or path substring filter.' },
          exclude_pattern: {
            oneOf: [
              { type: 'string', minLength: 1 },
              { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 } }
            ],
            description: 'Optional glob or path substring (or array of up to 25) to exclude from replacements.'
          },
          case_insensitive: { type: 'boolean', description: 'Match without regard to letter case (default false).' },
          regex: { type: 'boolean', description: 'Treat query as a regular expression (max 200 chars; unsafe backtracking patterns rejected; default false).' },
          dry_run: { type: 'boolean', description: 'Preview matched files, replacement counts, and sample diff hunks without writing to disk (default false).' },
          max_files: { type: 'integer', minimum: 1, maximum: 100, description: 'Hard cap on modified files per call (1–100, default 50). Non-dry-run calls fail closed if more files match.' },
          all_roots: { type: 'boolean', description: 'When true and path is omitted or ".", include writable mounted extra folders (default false).' }
        },
        required: ['query', 'replacement']
      },
      write: true,
      async run({ query, replacement, path: p, file_pattern, exclude_pattern, case_insensitive, regex, dry_run, max_files, all_roots }, ctx, deps) {
        if (typeof query !== 'string' || !query.length) {
          throw codedError('VALIDATION_ERROR', 'query must be a non-empty string');
        }
        if (typeof replacement !== 'string') {
          throw codedError('VALIDATION_ERROR', 'replacement must be a string');
        }
        const isDryRun = !!dry_run;
        const maxFilesCap = max_files !== undefined ? max_files : 50;
        let searchRe = null;
        let replaceRe = null;
        if (regex) {
          if (query.length > 200) throw codedError('VALIDATION_ERROR', 'Regex query too long (limit 200 chars)');
          if (/\((?:[^()\\]|\\.)*[*+?]\s*\)[*+{]|\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)[*+{]/.test(query)) {
            throw codedError('VALIDATION_ERROR', 'Unsafe regex pattern rejected (nested quantifiers can cause catastrophic backtracking)');
          }
          try {
            searchRe = new RegExp(query, case_insensitive ? 'i' : '');
            replaceRe = new RegExp(query, case_insensitive ? 'gi' : 'g');
          } catch (e) {
            throw codedError('VALIDATION_ERROR', `Invalid regex: ${e.message}`);
          }
        } else {
          const normQuery = query.replace(/\r\n/g, '\n');
          replaceRe = new RegExp(escapeRegExpStr(normQuery), case_insensitive ? 'gi' : 'g');
        }

        const base = deps.pathGuard.resolveInProject(p || '.');
        deps.pathGuard.assertNotSensitive(base);
        if (typeof deps.pathGuard.assertWritable === 'function' && (!all_roots || (p && p !== '.' && p !== './'))) {
          deps.pathGuard.assertWritable(base);
        }
        let baseStat;
        try {
          baseStat = await fs.promises.stat(base);
        } catch (err) {
          throw deps.fs.wrapFsErr(err, p || '.');
        }
        const isDir = baseStat.isDirectory();
        const targetRel = deps.pathGuard.relOf(base);
        const protectSecrets = deps.isProtectSecrets();
        const excludeMatchers = compileExcludePatterns(exclude_pattern);
        const normQueryForDiscover = regex ? query : query.replace(/\r\n/g, '\n');
        const needle = case_insensitive ? normQueryForDiscover.toLowerCase() : normQueryForDiscover;

        const { files: candidates, skippedSecretCount, skippedReadOnlyRoots } = await discoverMatchingFilesAsync(deps, {
          targetAbs: base,
          targetRel,
          isDir,
          query: normQueryForDiscover,
          case_insensitive: !!case_insensitive,
          regex: !!regex,
          filePattern: file_pattern ? String(file_pattern) : '',
          excludeMatchers,
          searchRe,
          needle,
          protectSecrets,
          allRoots: !!all_roots && (!p || p === '.' || p === './'),
          skipReadOnlyExtraRoots: true
        });

        if (candidates.length === 0) {
          const notes = [];
          if (skippedSecretCount > 0) notes.push(`skipped ${skippedSecretCount} protected secret file(s)`);
          if (skippedReadOnlyRoots.length > 0) notes.push(`skipped read-only extra root(s): ${skippedReadOnlyRoots.join(', ')}`);
          const noteStr = notes.length ? `\n\n[note: ${notes.join('; ')}]` : '';
          return {
            text: `No matching files found for "${query}".${noteStr}`,
            meta: { query, path: targetRel, files: [], fileCount: 0, replacements: 0, addedLines: 0, removedLines: 0, ...(isDryRun ? { dryRun: true } : {}) }
          };
        }

        // Security-validate all discovered candidates before reading/locking
        for (const c of candidates) {
          if (typeof deps.pathGuard.assertWritable === 'function') deps.pathGuard.assertWritable(c.abs);
          deps.pathGuard.assertNotSensitive(c.abs);
          deps.pathGuard.assertNotGitInternal(c.abs, { forceBlock: !ctx.allowShellScope });
        }

        const totalMatchedCandidates = candidates.length;
        if (!isDryRun && totalMatchedCandidates > maxFilesCap) {
          const sample = candidates.slice(0, 10).map(c => c.rel).join(', ');
          throw codedError(
            'MAX_FILES_EXCEEDED',
            `replace_in_files matched ${totalMatchedCandidates} files, which exceeds max_files (${maxFilesCap}). No files were modified. Narrow path/file_pattern/exclude_pattern or increase max_files (up to 100). Sample matches: ${sample}`
          );
        }

        const activeCandidates = isDryRun ? candidates.slice(0, maxFilesCap) : candidates;
        const normReplacement = replacement.replace(/\r\n/g, '\n');

        return await deps.fs.withFileLock(activeCandidates.map(c => c.abs), async () => {
          const prepared = [];
          for (const c of activeCandidates) {
            let origText;
            try {
              origText = await readTextFileAsync(c.abs, 2 * 1024 * 1024);
            } catch {
              continue;
            }
            const hadCrlf = detectMajorityCrlf(origText);
            const normText = origText.replace(/\r\n/g, '\n');
            let count = 0;
            replaceRe.lastIndex = 0;
            let nextNorm;
            if (regex) {
              nextNorm = normText.replace(replaceRe, (...args) => {
                count++;
                const fullMatch = args[0];
                const captures = args.slice(1, args.length - 2);
                const matchOffset = args[args.length - 2];
                const wholeStr = args[args.length - 1];
                return normReplacement.replace(/\$([1-9]|&|\$|`|')/g, (tok, ref) => {
                  if (ref === '$') return '$';
                  if (ref === '&') return fullMatch;
                  if (ref === '`') return wholeStr.slice(0, matchOffset);
                  if (ref === "'") return wholeStr.slice(matchOffset + fullMatch.length);
                  const idx = Number(ref) - 1;
                  return captures[idx] !== undefined ? captures[idx] : '';
                });
              });
            } else {
              nextNorm = normText.replace(replaceRe, () => {
                count++;
                return normReplacement;
              });
            }
            if (count === 0 || nextNorm === normText) continue;
            let finalText = hadCrlf ? nextNorm.replace(/\n/g, '\r\n') : nextNorm;
            if (!/\n/.test(origText) && /\n/.test(finalText)) {
              const eolRoot = (typeof deps.pathGuard.rootOf === 'function' ? deps.pathGuard.rootOf(c.abs)?.path : null) || deps.getProjectRoot();
              const attrEol = await deps.fs.getRepoGitattributesEolAsync(eolRoot);
              if (attrEol) finalText = deps.fs.normalizeEol(finalText, attrEol);
            }
            const diff = countLineDiff(origText, finalText);
            const prevBuf = Buffer.from(origText, 'utf8');
            const newBuf = Buffer.from(finalText, 'utf8');
            prepared.push({
              abs: c.abs,
              rel: c.rel,
              origText,
              finalText,
              prevBuf,
              newBuf,
              postHash: sha256Buf(newBuf),
              replacements: count,
              addedLines: diff.addedLines,
              removedLines: diff.removedLines
            });
          }

          if (prepared.length === 0) {
            return {
              text: `No changes needed for "${query}".`,
              meta: { query, path: targetRel, files: [], fileCount: 0, replacements: 0, addedLines: 0, removedLines: 0, ...(isDryRun ? { dryRun: true } : {}) }
            };
          }

          if (!isDryRun) {
            const written = [];
            const snapEntries = [];
            let snapReason = '';
            try {
              for (const f of prepared) {
                await fs.promises.writeFile(f.abs, f.newBuf);
                written.push(f);
                if (!snapReason) {
                  if (f.prevBuf.length <= deps.fs.MAX_SINGLE_SNAPSHOT_BYTES) {
                    snapEntries.push({ kind: 'file', abs: f.abs, rel: f.rel, existed: true, prevBuf: f.prevBuf, postHash: f.postHash });
                  } else {
                    snapReason = `File ${f.rel} exceeded ${formatBytesShort(deps.fs.MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
                  }
                }
              }
            } catch (err) {
              for (let i = written.length - 1; i >= 0; i--) {
                const w = written[i];
                try { await fs.promises.writeFile(w.abs, w.prevBuf); } catch {}
              }
              const failedItem = prepared[written.length];
              throw deps.fs.wrapFsErr(err, failedItem ? failedItem.rel : '');
            }
            if (ctx?.recordSnapshot) {
              ctx.recordSnapshot(snapReason ? [] : snapEntries, snapReason);
            }
          }

          const totalReps = prepared.reduce((s, f) => s + f.replacements, 0);
          const totalAdded = prepared.reduce((s, f) => s + f.addedLines, 0);
          const totalRemoved = prepared.reduce((s, f) => s + f.removedLines, 0);
          const MAX_OUT = 25000;
          const header = isDryRun
            ? `[DRY RUN — no files were modified]\nWould replace ${totalReps} occurrence${totalReps === 1 ? '' : 's'} across ${prepared.length} file${prepared.length === 1 ? '' : 's'}${totalMatchedCandidates > maxFilesCap ? ` (previewing first ${maxFilesCap} of ${totalMatchedCandidates} matched files)` : ''}`
            : `Replaced ${totalReps} occurrence${totalReps === 1 ? '' : 's'} across ${prepared.length} file${prepared.length === 1 ? '' : 's'}`;
          const fileSummaryLines = prepared.map(f => {
            const delta = [f.addedLines ? `+${f.addedLines}` : '', f.removedLines ? `-${f.removedLines}` : ''].filter(Boolean).join(' ');
            return `- ${f.rel} (${f.replacements} replacement${f.replacements === 1 ? '' : 's'}${delta ? ', ' + delta : ''})`;
          });
          const notes = [];
          if (skippedSecretCount > 0) notes.push(`skipped ${skippedSecretCount} protected secret file(s)`);
          if (skippedReadOnlyRoots.length > 0) notes.push(`skipped read-only extra root(s): ${skippedReadOnlyRoots.join(', ')}`);
          const noteStr = notes.length ? `\n\n[note: ${notes.join('; ')}]` : '';

          const hunkBlocks = [];
          let hunkBudget = Math.max(0, MAX_OUT - header.length - fileSummaryLines.join('\n').length - noteStr.length - 120);
          const perFileHunkCap = Math.min(2500, Math.max(300, Math.floor(hunkBudget / Math.min(prepared.length, 10))));
          for (let i = 0; i < prepared.length && i < 10 && hunkBudget >= 120; i++) {
            const f = prepared[i];
            const preview = formatUnifiedDiffPreview(f.rel, f.origText, f.finalText, Math.min(perFileHunkCap, hunkBudget));
            if (preview.length > hunkBudget && hunkBlocks.length > 0) break;
            hunkBlocks.push(preview);
            hunkBudget -= preview.length + 2;
          }

          let rawOut = `${header}\n\n${fileSummaryLines.join('\n')}` + (hunkBlocks.length ? `\n\n${hunkBlocks.join('\n\n')}` : '') + noteStr;
          rawOut = deps.redactSecrets(rawOut);
          if (rawOut.length > MAX_OUT) {
            const trunc = '\n[... output truncated at 25,000 chars]';
            rawOut = safePrefix(rawOut, Math.max(0, MAX_OUT - trunc.length)) + trunc;
          }
          return {
            text: rawOut,
            meta: {
              query,
              path: targetRel,
              fileCount: prepared.length,
              totalMatchedFiles: totalMatchedCandidates,
              replacements: totalReps,
              addedLines: totalAdded,
              removedLines: totalRemoved,
              files: prepared.map(f => ({
                path: f.rel,
                replacements: f.replacements,
                addedLines: f.addedLines,
                removedLines: f.removedLines
              })),
              ...(isDryRun ? { dryRun: true } : {})
            }
          };
        });
      }
    },
];

module.exports = { tools };
