'use strict';

const fs = require('fs');
const { sha256Buf, codedError } = require('../../security');
const {
  applyFileEditBatch,
  formatUnifiedDiffPreview,
  countLineDiff,
  detectMajorityCrlf
} = require('../shared/edit-engine');
const { readTextFileWithMetaAsync } = require('../shared/fs-helpers');
const { formatBytesShort, safePrefix, escapeRegExpStr, sanitizeFsError } = require('../shared/output');
const { compileExcludePatterns, discoverMatchingFilesAsync } = require('./search');

function resolveWritePath(pathGuard, rawPath, allowShellScope, getProjectRoot) {
  if (typeof pathGuard.resolveForWrite === 'function') {
    return pathGuard.resolveForWrite(rawPath, { allowShellScope });
  }
  const abs = pathGuard.resolveInProject(rawPath, { write: true });
  if (typeof pathGuard.assertWritable === 'function') pathGuard.assertWritable(abs);
  pathGuard.assertNotSensitive(abs);
  pathGuard.assertNotGitInternal(abs, { forceBlock: !allowShellScope });
  const rel = pathGuard.relOf(abs);
  const root = (typeof pathGuard.rootOf === 'function' ? pathGuard.rootOf(abs)?.path : null) || getProjectRoot();
  return { abs, rel, root };
}

const tools = [
  {
    name: 'edit_files',
    friendlyName: 'Edit Files',
    summary: 'Apply search/replace edits across one or more files.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    formatSummary(a, m, { fileNameOf }) {
      const list = (Array.isArray(m.files)
        ? m.files.map(x => x.path)
        : (Array.isArray(a.edits) ? [...new Set(a.edits.map(x => x?.path || a.path).filter(Boolean))] : (a.path ? [a.path] : []))).map(fileNameOf);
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
    description: 'Apply search/replace edits (old_text -> new_text) across one or more existing files (up to 25 files, 100 edits) with one combined Undo snapshot. Pass top-level path as a default for all edits, or per-item path for multi-file edits. Include 2–3 lines of surrounding context in old_text (or scope with symbol); matching tolerates CRLF/LF and trailing whitespace. Atomic all-or-nothing by default; pass continue_on_error: true for partial application, or dry_run: true to preview unified diffs without writing.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          description: 'Optional default relative file path (or @alias/path) applied to edits that omit path.'
        },
        continue_on_error: {
          type: 'boolean',
          description: 'When true, apply files whose edits succeed atomically and report failing files instead of aborting the whole call (default false).'
        },
        dry_run: {
          type: 'boolean',
          description: 'Validate and preview unified diff hunks without writing to disk or recording an Undo snapshot (default false).'
        },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          description: 'Batch of search/replace edits across one or more files (up to 25 unique files, 100 total edits).',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', minLength: 1, description: 'Relative file path (or @alias/path); optional when top-level path is set.' },
              old_text: { type: 'string', minLength: 1, description: 'Exact text to find (include 2–3 surrounding lines for uniqueness).' },
              new_text: { type: 'string', description: 'Replacement text (pass "" to delete matched text).' },
              symbol: { type: 'string', minLength: 1, description: 'Optional symbol name (resolved via file_outline) to scope old_text matching to that symbol\'s span.' },
              replace_all: { type: 'boolean', description: 'Replace all occurrences of old_text instead of requiring a unique match (default false).' }
            },
            required: ['old_text', 'new_text']
          }
        }
      },
      required: ['edits']
    },
    write: true,
    async run({ path: defaultPath, edits, continue_on_error, dry_run }, ctx, deps) {
      if (!Array.isArray(edits) || edits.length === 0) {
        throw codedError('VALIDATION_ERROR', 'edits must be a non-empty array of edit objects');
      }
      if (edits.length > 100) {
        throw codedError('VALIDATION_ERROR', 'Too many edits in edit_files (limit 100)');
      }
      if (defaultPath !== undefined && (typeof defaultPath !== 'string' || !defaultPath.trim())) {
        throw codedError('VALIDATION_ERROR', 'path must be a non-empty string');
      }
      const isDryRun = !!dry_run;
      const continueOnError = !!continue_on_error;
      const fileGroups = new Map();
      for (let i = 0; i < edits.length; i++) {
        const it = edits[i] || {};
        const prefix = `Edit #${i + 1}: `;
        const rawItemPath = it.path !== undefined ? it.path : defaultPath;
        if (typeof rawItemPath !== 'string' || !rawItemPath.trim()) {
          throw codedError('VALIDATION_ERROR', `${prefix}path must be a non-empty string (set on the edit item or at top-level path)`);
        }
        const { abs, rel, root } = resolveWritePath(deps.pathGuard, rawItemPath, ctx.allowShellScope, deps.getProjectRoot);
        const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
        let grp = fileGroups.get(key);
        if (!grp) {
          if (fileGroups.size >= 25) {
            throw codedError('VALIDATION_ERROR', 'Too many unique files in edit_files (limit 25)');
          }
          grp = { abs, rel, root, items: [] };
          fileGroups.set(key, grp);
        }
        grp.items.push({ globalIdx: i, item: it });
      }

      const lockPaths = [...fileGroups.values()].map(g => g.abs);
      const projectRoot = deps.getProjectRoot();
      const canonicalRoot = deps.pathGuard.realpathOrAncestor(projectRoot);

      return await deps.fs.withFileLock(lockPaths, async () => {
        // Read all unique target files in parallel
        const loadedFiles = await Promise.all([...fileGroups.values()].map(async (grp) => {
          try {
            const loaded = await readTextFileWithMetaAsync(grp.abs);
            return { grp, loaded, readErr: null };
          } catch (err) {
            return { grp, loaded: null, readErr: err };
          }
        }));

        const prepared = [];
        const failedFiles = [];
        const fileNotFoundErrors = [];
        let totalNotFoundFiles = 0;

        for (const { grp, loaded, readErr } of loadedFiles) {
          const { abs, rel, root, items } = grp;
          if (readErr) {
            const wrapped = (readErr && readErr.code === 'ENOENT')
              ? codedError('ENOENT', `File "${rel}" does not exist yet. Use write_files to create it.${await deps.fs.suggestNearbyFilesAsync(abs)}`)
              : deps.fs.wrapFsErr(readErr, rel);
            if (continueOnError) {
              failedFiles.push({ path: rel, code: readErr?.code || 'READ_ERROR', message: sanitizeFsError(wrapped, rel, projectRoot, canonicalRoot, deps.fs.getExtraRootsForRedaction()) });
              continue;
            }
            throw wrapped;
          }

          const { text: origText, rawBuf, hasBom } = loaded;
          let batchRes;
          try {
            batchRes = applyFileEditBatch(origText, items.map(e => e.item), rel, {
              defaultReplaceAll: false,
              prefixOf: (idx) => `Edit #${items[idx].globalIdx + 1} (${rel}): `,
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
            const attrEol = await deps.fs.getRepoGitattributesEolAsync(root);
            if (attrEol) text = deps.fs.normalizeEol(text, attrEol);
          }

          const finalWithBom = hasBom ? ('\uFEFF' + text) : text;
          const newBuf = Buffer.from(finalWithBom, 'utf8');
          prepared.push({
            abs,
            rel,
            origText,
            text,
            prevBuf: rawBuf,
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

        const linesOut = prepared.map(f => {
          const delta = [f.addedLines ? `+${f.addedLines}` : '', f.removedLines ? `-${f.removedLines}` : ''].filter(Boolean).join(' ');
          const spans = f.edits.slice(0, 6).map(e =>
            e.occurrences > 1
              ? `${e.occurrences}×`
              : (e.startLine === e.endLine ? `L${e.startLine}` : `L${e.startLine}–${e.endLine}`)
          ).join(', ') + (f.edits.length > 6 ? `, +${f.edits.length - 6} more` : '');
          return `Edited ${f.rel} (${f.edits.length} edit${f.edits.length === 1 ? '' : 's'}${delta ? ', ' + delta : ''}; ${spans})`;
        });
        const failSec = formatFailedSection();
        const summaryText = linesOut.join('\n') + (failSec ? `\n\n${failSec}` : '');
        return {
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
      });
    }
  },
  {
    name: 'replace_in_files',
    friendlyName: 'Replace Across Files',
    summary: 'Search and replace single-line text or regex across multiple files with unified Undo.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    formatSummary(a, m) {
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
    description: 'Search and replace single-line literal text or regex across matching files in the project or a mounted @alias root (respects .gitignore, skips build/lock/minified/binary files, Secret Guard, and .git internals) with one combined Undo snapshot. Fails closed if matched files exceed max_files (default 50, max 100); pass dry_run: true to preview diff hunks first. For multiline edits, use edit_files.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, description: 'Single-line literal text or regular expression pattern to find.' },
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
        dry_run: { type: 'boolean', description: 'Preview matched files, replacement counts, and unified diff hunks without writing to disk (default false).' },
        max_files: { type: 'integer', minimum: 1, maximum: 100, description: 'Hard cap on modified files per call (1–100, default 50). Non-dry-run calls fail closed if more files match.' }
      },
      required: ['query', 'replacement']
    },
    write: true,
    async run({ query, replacement, path: p, file_pattern, exclude_pattern, case_insensitive, regex, dry_run, max_files }, ctx, deps) {
      if (typeof query !== 'string' || !query.length) {
        throw codedError('VALIDATION_ERROR', 'query must be a non-empty string');
      }
      if (/[\r\n]/.test(query)) {
        throw codedError('VALIDATION_ERROR', 'replace_in_files only supports single-line queries; use edit_files for multiline edits.');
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
        replaceRe = new RegExp(escapeRegExpStr(query), case_insensitive ? 'gi' : 'g');
      }

      const { abs: base, rel: targetRel, root: baseRoot } = resolveWritePath(deps.pathGuard, p || '.', ctx.allowShellScope, deps.getProjectRoot);
      let baseStat;
      try {
        baseStat = await fs.promises.stat(base);
      } catch (err) {
        throw deps.fs.wrapFsErr(err, p || '.');
      }
      const isDir = baseStat.isDirectory();
      const protectSecrets = deps.isProtectSecrets();
      const excludeMatchers = compileExcludePatterns(exclude_pattern);
      const needle = case_insensitive ? query.toLowerCase() : query;

      const { files: candidates, skippedSecretCount } = await discoverMatchingFilesAsync(deps, {
        targetAbs: base,
        targetRel,
        isDir,
        query,
        case_insensitive: !!case_insensitive,
        regex: !!regex,
        filePattern: file_pattern ? String(file_pattern) : '',
        excludeMatchers,
        searchRe,
        needle,
        protectSecrets,
        allRoots: false,
        skipReadOnlyExtraRoots: true
      });

      if (candidates.length === 0) {
        const noteStr = skippedSecretCount > 0 ? `\n\n[note: skipped ${skippedSecretCount} protected secret file(s)]` : '';
        return {
          text: `No matching files found for "${query}".${noteStr}`,
          meta: { query, path: targetRel, files: [], fileCount: 0, replacements: 0, addedLines: 0, removedLines: 0, ...(isDryRun ? { dryRun: true } : {}) }
        };
      }

      for (const c of candidates) {
        resolveWritePath(deps.pathGuard, c.abs, ctx.allowShellScope, deps.getProjectRoot);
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
        const loadedList = await Promise.all(activeCandidates.map(async (c) => {
          try {
            const loaded = await readTextFileWithMetaAsync(c.abs, 2 * 1024 * 1024);
            return { c, loaded };
          } catch {
            return { c, loaded: null };
          }
        }));

        const prepared = [];
        for (const { c, loaded } of loadedList) {
          if (!loaded) continue;
          const { text: origText, rawBuf, hasBom } = loaded;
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
            const attrEol = await deps.fs.getRepoGitattributesEolAsync(baseRoot);
            if (attrEol) finalText = deps.fs.normalizeEol(finalText, attrEol);
          }
          const diff = countLineDiff(origText, finalText);
          const finalWithBom = hasBom ? ('\uFEFF' + finalText) : finalText;
          const newBuf = Buffer.from(finalWithBom, 'utf8');
          prepared.push({
            abs: c.abs,
            rel: c.rel,
            origText,
            finalText,
            prevBuf: rawBuf,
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
        const noteStr = skippedSecretCount > 0 ? `\n\n[note: skipped ${skippedSecretCount} protected secret file(s)]` : '';

        const hunkBlocks = [];
        if (isDryRun) {
          let hunkBudget = Math.max(0, MAX_OUT - header.length - fileSummaryLines.join('\n').length - noteStr.length - 120);
          const perFileHunkCap = Math.min(2500, Math.max(300, Math.floor(hunkBudget / Math.min(prepared.length, 10))));
          for (let i = 0; i < prepared.length && i < 10 && hunkBudget >= 120; i++) {
            const f = prepared[i];
            const preview = formatUnifiedDiffPreview(f.rel, f.origText, f.finalText, Math.min(perFileHunkCap, hunkBudget));
            if (preview.length > hunkBudget && hunkBlocks.length > 0) break;
            hunkBlocks.push(preview);
            hunkBudget -= preview.length + 2;
          }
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
  }
];

module.exports = { tools };
