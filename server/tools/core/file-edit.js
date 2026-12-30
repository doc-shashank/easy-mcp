'use strict';

const crypto = require('crypto');
const { codedError } = require('../../security');
const { applyFileEditBatch } = require('../shared/edit-engine');
const { canonPathKey, readTextFileWithMetaAsync } = require('../shared/fs-helpers');

const RECENT_EDIT_TTL_MS = 10000;
const RECENT_EDIT_MAX = 50;

function hashBuf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function buildEditBatchSig(fileGroups) {
  const canonical = [...fileGroups.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)))
    .map(([key, grp]) => [
      key,
      grp.items.map(({ item }) => [
        String(item.old_text ?? ''),
        String(item.new_text ?? ''),
        !!item.replace_all
      ])
    ]);
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 24);
}

function pruneRecentEditLedger(ledger, nowMs) {
  for (const [k, entry] of ledger.entries()) {
    if (nowMs - entry.ts > RECENT_EDIT_TTL_MS) ledger.delete(k);
  }
  while (ledger.size > RECENT_EDIT_MAX) {
    const oldest = ledger.keys().next().value;
    if (oldest === undefined) break;
    ledger.delete(oldest);
  }
}

const tools = [
  {
    name: 'edit_files',
    friendlyName: 'Edit Files',
    summary: 'Apply search/replace edits across one or more files.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    compactMeta(meta) {
      if (!Array.isArray(meta.files)) return meta;
      return {
        ...meta,
        files: meta.files.map(({ edits, ...rest }) => rest)
      };
    },
    category: 'File Write',
    description: 'Apply search/replace edits (old_text -> new_text) atomically across one or more existing files (up to 25 files, 100 edits) with one combined Undo snapshot. Pass top-level path as a default for all edits, or per-item path for multi-file edits. Include 2–3 lines of surrounding context in old_text; matching tolerates CRLF/LF differences.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          description: 'Optional default relative file path (or @alias/path) applied to edits that omit path.'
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
              replace_all: { type: 'boolean', description: 'Replace all occurrences of old_text instead of requiring a unique match (default false).' }
            },
            required: ['old_text', 'new_text']
          }
        }
      },
      required: ['edits']
    },
    write: true,
    async run({ path: defaultPath, edits }, ctx, deps) {
      if (defaultPath !== undefined && !defaultPath.trim()) {
        throw codedError('VALIDATION_ERROR', 'path must be a non-empty string');
      }
      const fileGroups = new Map();
      for (let i = 0; i < edits.length; i++) {
        const it = edits[i];
        const rawItemPath = it.path !== undefined ? it.path : defaultPath;
        const { abs, rel } = deps.fs.resolveWritePath(rawItemPath, ctx.allowShellScope, `Edit #${i + 1} path`);
        const key = canonPathKey(abs);
        let grp = fileGroups.get(key);
        if (!grp) {
          if (fileGroups.size >= 25) {
            throw codedError('VALIDATION_ERROR', 'Too many unique files in edit_files (limit 25)');
          }
          grp = { abs, rel, items: [] };
          fileGroups.set(key, grp);
        }
        grp.items.push({ globalIdx: i, item: it });
      }

      const batchSig = buildEditBatchSig(fileGroups);
      const lockPaths = [...fileGroups.values()].map(g => g.abs);
      return await deps.fs.withFileLock(lockPaths, async () => {
        const nowMs = typeof deps.now === 'function' ? deps.now() : Date.now();
        const loadedFiles = await Promise.all([...fileGroups.values()].map(async (grp) => {
          try {
            const loaded = await readTextFileWithMetaAsync(grp.abs);
            return { grp, loaded, readErr: null };
          } catch (err) {
            return { grp, loaded: null, readErr: err };
          }
        }));

        const prepared = [];
        try {
          for (const { grp, loaded, readErr } of loadedFiles) {
            const { abs, rel, items } = grp;
            if (readErr) {
              if (readErr.code === 'ENOENT') {
                throw codedError('ENOENT', `File "${rel}" does not exist yet. Use write_files to create it.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
              }
              throw deps.fs.wrapFsErr(readErr, rel);
            }

            const { text: origText, rawBuf, hasBom } = loaded;
            const { text, applied } = applyFileEditBatch(origText, items.map(e => e.item), rel, {
              prefixOf: (idx) => `Edit #${items[idx].globalIdx + 1} (${rel}): `
            });

            const finalWithBom = hasBom ? ('\uFEFF' + text) : text;
            const newBuf = Buffer.from(finalWithBom, 'utf8');
            prepared.push({
              abs,
              rel,
              existed: true,
              prevBuf: rawBuf,
              newBuf,
              edits: applied,
              addedLines: applied.reduce((s, e) => s + (e.addedLines || 0), 0),
              removedLines: applied.reduce((s, e) => s + (e.removedLines || 0), 0)
            });
          }
        } catch (err) {
          if (err && err.code === 'EDIT_NOT_FOUND' && deps.recentEditLedger) {
            pruneRecentEditLedger(deps.recentEditLedger, nowMs);
            const prev = deps.recentEditLedger.get(batchSig);
            if (prev && (nowMs - prev.ts <= RECENT_EDIT_TTL_MS)) {
              const allMatchDisk = loadedFiles.every(({ grp, loaded, readErr }) =>
                !readErr && loaded && prev.fileHashes.get(canonPathKey(grp.abs)) === hashBuf(loaded.rawBuf)
              );
              if (allMatchDisk) {
                return {
                  text: `${prev.linesOut.join('\n')}\n[Idempotent retry: exact same edit batch was already applied moments ago; no duplicate changes made.]`,
                  meta: {
                    files: prev.filesMeta,
                    addedLines: 0,
                    removedLines: 0,
                    idempotent: true
                  }
                };
              }
            }
          }
          throw err;
        }

        await deps.fs.writeFilesAtomically(prepared, ctx);

        const addedLines = prepared.reduce((s, f) => s + f.addedLines, 0);
        const removedLines = prepared.reduce((s, f) => s + f.removedLines, 0);
        const linesOut = prepared.map(f => {
          const delta = [f.addedLines ? `+${f.addedLines}` : '', f.removedLines ? `-${f.removedLines}` : ''].filter(Boolean).join(' ');
          const spans = f.edits.slice(0, 6).map(e =>
            e.occurrences > 1
              ? `${e.occurrences}×`
              : (e.startLine === e.endLine ? `L${e.startLine}` : `L${e.startLine}–${e.endLine}`)
          ).join(', ') + (f.edits.length > 6 ? `, +${f.edits.length - 6} more` : '');
          return `Edited ${f.rel} (${f.edits.length} edit${f.edits.length === 1 ? '' : 's'}${delta ? ', ' + delta : ''}; ${spans})`;
        });
        if (deps.recentEditLedger) {
          const fileHashes = new Map(prepared.map(f => [canonPathKey(f.abs), hashBuf(f.newBuf)]));
          const filesMeta = prepared.map(f => ({
            path: f.rel,
            edits: f.edits,
            addedLines: 0,
            removedLines: 0
          }));
          deps.recentEditLedger.set(batchSig, { ts: nowMs, fileHashes, linesOut, filesMeta });
          pruneRecentEditLedger(deps.recentEditLedger, nowMs);
        }
        return {
          text: linesOut.join('\n'),
          meta: {
            files: prepared.map(f => ({
              path: f.rel,
              edits: f.edits,
              addedLines: f.addedLines,
              removedLines: f.removedLines
            })),
            addedLines,
            removedLines
          }
        };
      });
    }
  }
];

module.exports = { tools };
