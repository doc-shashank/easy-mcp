'use strict';

const { codedError } = require('../../security');
const { applyFileEditBatch } = require('../shared/edit-engine');
const { readTextFileWithMetaAsync } = require('../shared/fs-helpers');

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
      if (list.length === 1) return `Edited ${list[0]}${stats ? ' ' + stats : ''}`;
      const preview = list.slice(0, 3).join(', ') + (list.length > 3 ? ` +${list.length - 3} more` : '');
      return `Edited ${list.length} files${preview ? ': ' + preview : ''}${stats ? ' (' + stats + ')' : ''}`;
    },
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
      if (!Array.isArray(edits) || edits.length === 0) {
        throw codedError('VALIDATION_ERROR', 'edits must be a non-empty array of edit objects');
      }
      if (edits.length > 100) {
        throw codedError('VALIDATION_ERROR', 'Too many edits in edit_files (limit 100)');
      }
      if (defaultPath !== undefined && (typeof defaultPath !== 'string' || !defaultPath.trim())) {
        throw codedError('VALIDATION_ERROR', 'path must be a non-empty string');
      }
      const fileGroups = new Map();
      for (let i = 0; i < edits.length; i++) {
        const it = edits[i] || {};
        const prefix = `Edit #${i + 1}: `;
        const rawItemPath = it.path !== undefined ? it.path : defaultPath;
        if (typeof rawItemPath !== 'string' || !rawItemPath.trim()) {
          throw codedError('VALIDATION_ERROR', `${prefix}path must be a non-empty string (set on the edit item or at top-level path)`);
        }
        const { abs, rel, root } = deps.fs.resolveWritePath(rawItemPath, ctx.allowShellScope);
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
      return await deps.fs.withFileLock(lockPaths, async () => {
        const loadedFiles = await Promise.all([...fileGroups.values()].map(async (grp) => {
          try {
            const loaded = await readTextFileWithMetaAsync(grp.abs);
            return { grp, loaded, readErr: null };
          } catch (err) {
            return { grp, loaded: null, readErr: err };
          }
        }));

        const prepared = [];
        for (const { grp, loaded, readErr } of loadedFiles) {
          const { abs, rel, root, items } = grp;
          if (readErr) {
            if (readErr && readErr.code === 'ENOENT') {
              throw codedError('ENOENT', `File "${rel}" does not exist yet. Use write_files to create it.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
            }
            throw deps.fs.wrapFsErr(readErr, rel);
          }

          const { text: origText, rawBuf, hasBom } = loaded;
          const batchRes = applyFileEditBatch(origText, items.map(e => e.item), rel, {
            defaultReplaceAll: false,
            prefixOf: (idx) => `Edit #${items[idx].globalIdx + 1} (${rel}): `
          });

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
            existed: true,
            prevBuf: rawBuf,
            newBuf,
            edits: applied,
            addedLines: applied.reduce((s, e) => s + (e.addedLines || 0), 0),
            removedLines: applied.reduce((s, e) => s + (e.removedLines || 0), 0)
          });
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
