'use strict';

const fs = require('fs');
const path = require('path');
const { sha256Buf } = require('../../security');
const { buildDiffTextMeta, MAX_EDIT_DIFF_CHARS } = require('../shared/edit-engine');
const { pathExists, movePathCrossDevice } = require('../shared/fs-helpers');
const { formatBytesShort } = require('../shared/output');

function isBinaryBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

function buildWriteDiffMeta(existed, prevBuf, finalContent) {
  if (!existed) {
    return buildDiffTextMeta('', finalContent, 1);
  }
  if (!Buffer.isBuffer(prevBuf)) {
    return {
      prevUnavailable: true,
      insertedText: finalContent.slice(0, MAX_EDIT_DIFF_CHARS),
      insertedTruncated: finalContent.length > MAX_EDIT_DIFF_CHARS
    };
  }
  if (isBinaryBuffer(prevBuf)) {
    return {
      binaryPrev: true,
      insertedText: finalContent.slice(0, MAX_EDIT_DIFF_CHARS),
      insertedTruncated: finalContent.length > MAX_EDIT_DIFF_CHARS
    };
  }
  return buildDiffTextMeta(prevBuf.toString('utf8'), finalContent, 1);
}

function isWorkspaceRootPath(pathGuard, abs, getProjectRoot) {
  return typeof pathGuard.isWorkspaceRoot === 'function'
    ? pathGuard.isWorkspaceRoot(abs)
    : (pathGuard.realpathOrAncestor(abs) === pathGuard.realpathOrAncestor(getProjectRoot()));
}

function getOwningEolRoot(pathGuard, abs, getProjectRoot) {
  return (typeof pathGuard.rootOf === 'function' ? pathGuard.rootOf(abs)?.path : null) || getProjectRoot();
}

const tools = [
    {
      name: 'write_file',

      friendlyName: "Write Single File",

      summary: "Create or overwrite a single text file inside the project folder.",

      annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const p = fileNameOf(m.path || a.path || '(unknown)');
      const verb = m.created === false ? 'Wrote' : 'Created';
      return m.lines > 0 ? `${verb} ${p} +${m.lines}` : `${verb} ${p}`;

      },
      compactMeta(meta) {
        const { removedText, insertedText, ...rest } = meta;
        return rest;
      },
      category: 'File Write',
      description: 'Create or overwrite a text file in the project folder. Automatically creates missing parent directories and records an Undo snapshot.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, description: 'Relative destination file path inside the project.' },
          content: { type: 'string', description: 'Full UTF-8 text content to write.' }
        },
        required: ['path', 'content']
      },
      write: true,
      async run({ path: p, content }, ctx, deps) {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        if (typeof content !== 'string') throw new Error('content must be a string');
        const abs = deps.pathGuard.resolveInProject(p);
        if (typeof deps.pathGuard.assertWritable === 'function') deps.pathGuard.assertWritable(abs);
        deps.pathGuard.assertNotSensitive(abs);
        deps.pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
        const rel = deps.pathGuard.relOf(abs);
        const eolRoot = getOwningEolRoot(deps.pathGuard, abs, deps.getProjectRoot);
        return await deps.fs.withFileLock(abs, async () => {
          const existed = await pathExists(abs);
          let prevBuf = null;
          let snapReason = '';
          if (existed) {
            try {
              const st = await fs.promises.stat(abs);
              if (st.isDirectory()) throw deps.fs.wrapFsErr({ code: 'EISDIR' }, rel);
              if (st.size <= deps.fs.MAX_SINGLE_SNAPSHOT_BYTES) prevBuf = await fs.promises.readFile(abs);
              else snapReason = `Previous file exceeded ${formatBytesShort(deps.fs.MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
            } catch (e) {
              if (e.message && e.message.startsWith('Path is a directory')) throw e;
              snapReason = `Could not snapshot previous file: ${e.message}`;
            }
          }
          try {
            const targetEol = await deps.fs.detectPreferredEolAsync(prevBuf, eolRoot);
            const finalContent = deps.fs.normalizeEol(content, targetEol);
            await fs.promises.mkdir(path.dirname(abs), { recursive: true });
            const newBuf = Buffer.from(finalContent, 'utf8');
            await fs.promises.writeFile(abs, newBuf);
            if (ctx?.recordSnapshot) {
              ctx.recordSnapshot(
                snapReason ? [] : [{ kind: 'file', abs, rel, existed, prevBuf, postHash: sha256Buf(newBuf) }],
                snapReason
              );
            }
            const bytes = newBuf.length;
            const lines = finalContent.length === 0 ? 0 : finalContent.split('\n').length;
            const diffMeta = buildWriteDiffMeta(existed, prevBuf, finalContent);
            return {
              text: `${existed ? 'Wrote' : 'Created'} ${rel} (${lines} lines, ${bytes.toLocaleString('en-US')} bytes)`,
              meta: { path: rel, bytes, lines, created: !existed, ...diffMeta }
            };
          } catch (err) {
            throw deps.fs.wrapFsErr(err, rel);
          }
        });
      }
    },
    {
      name: 'write_files',

      friendlyName: "Write Multiple Files",

      summary: "Create or overwrite multiple text files atomically in one call.",

      annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const list = (Array.isArray(m.files)
        ? m.files.map(x => x.path)
        : (Array.isArray(a.files) ? a.files.map(x => x?.path).filter(Boolean) : [])).map(fileNameOf);
      if (list.length === 1) return `Written to ${list[0]}`;
      const preview = list.slice(0, 3).join(', ') + (list.length > 3 ? ` +${list.length - 3} more` : '');
      return `Written to ${list.length} files${preview ? ': ' + preview : ''}`;

      },
      compactMeta(meta) {
        if (!Array.isArray(meta.files)) return meta;
        return {
          ...meta,
          files: meta.files.map(({ removedText, insertedText, ...rest }) => rest)
        };
      },
      category: 'File Write',
      description: 'Create or overwrite several text files atomically in one call (rolls back earlier writes if a later write fails).',
      inputSchema: {
        type: 'object',
        properties: {
          files: {
            type: 'array',
            minItems: 1,
            description: 'Non-empty list of { path, content } files to write.',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', minLength: 1, description: 'Relative destination file path.' },
                content: { type: 'string', description: 'Full UTF-8 text content to write.' }
              },
              required: ['path', 'content']
            }
          }
        },
        required: ['files']
      },
      write: true,
      async run({ files }, ctx, deps) {
        if (!Array.isArray(files) || files.length === 0) {
          throw new Error('files must be a non-empty array of { path, content } objects');
        }
        const preChecked = [];
        const seenAbs = new Set();
        for (const f of files) {
          if (!f || typeof f.path !== 'string' || !f.path.trim() || typeof f.content !== 'string') {
            throw new Error('Each entry in files must have a non-empty string path and string content');
          }
          const abs = deps.pathGuard.resolveInProject(f.path);
          if (typeof deps.pathGuard.assertWritable === 'function') deps.pathGuard.assertWritable(abs);
          deps.pathGuard.assertNotSensitive(abs);
          deps.pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
          const rel = deps.pathGuard.relOf(abs);
          const normKey = process.platform === 'win32' ? abs.toLowerCase() : abs;
          if (seenAbs.has(normKey)) {
            throw new Error(`Duplicate path in write_files: "${rel}"`);
          }
          seenAbs.add(normKey);
          preChecked.push({ abs, rel, content: f.content });
        }
        return await deps.fs.withFileLock(preChecked.map(x => x.abs), async () => {
          const validated = [];
          let snapReason = '';
          for (const item of preChecked) {
            const { abs, rel, content } = item;
            let existed = false;
            let prevBuf = null;
            let rollbackBuf = null;
            try {
              const st = await fs.promises.stat(abs);
              if (st.isDirectory()) {
                const e = new Error('Path is a directory, not a file');
                e.code = 'EISDIR';
                throw deps.fs.wrapFsErr(e, rel);
              }
              existed = true;
              if (st.size <= deps.fs.MAX_SINGLE_SNAPSHOT_BYTES) {
                prevBuf = await fs.promises.readFile(abs);
                rollbackBuf = prevBuf;
              } else {
                if (!snapReason) snapReason = `Previous file ${rel} exceeded ${formatBytesShort(deps.fs.MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
              }
            } catch (err) {
              if (err && err.code !== 'ENOENT') throw deps.fs.wrapFsErr(err, rel);
            }
            const eolRoot = getOwningEolRoot(deps.pathGuard, abs, deps.getProjectRoot);
            const targetEol = await deps.fs.detectPreferredEolAsync(prevBuf, eolRoot);
            const finalContent = deps.fs.normalizeEol(content, targetEol);
            validated.push({ abs, rel, content: finalContent, existed, prevBuf, rollbackBuf });
          }

          const metaFiles = [];
          const snapEntries = [];
          const linesOut = [];
          const written = [];
          try {
            for (const item of validated) {
              const { abs, rel, content, existed, prevBuf } = item;
              await fs.promises.mkdir(path.dirname(abs), { recursive: true });
              const newBuf = Buffer.from(content, 'utf8');
              await fs.promises.writeFile(abs, newBuf);
              written.push(item);
              if (!snapReason) {
                snapEntries.push({ kind: 'file', abs, rel, existed, prevBuf, postHash: sha256Buf(newBuf) });
              }
              const bytes = newBuf.length;
              const lines = content.length === 0 ? 0 : content.split('\n').length;
              const diffMeta = buildWriteDiffMeta(existed, prevBuf, content);
              metaFiles.push({ path: rel, bytes, lines, created: !existed, ...diffMeta });
              linesOut.push(`${existed ? 'Wrote' : 'Created'} ${rel} (${lines} lines, ${bytes.toLocaleString('en-US')} bytes)`);
            }
          } catch (err) {
            // Roll back already-written files in reverse order so partial writes don't linger
            for (let i = written.length - 1; i >= 0; i--) {
              const w = written[i];
              try {
                if (w.existed && w.rollbackBuf !== null) {
                  await fs.promises.writeFile(w.abs, w.rollbackBuf);
                } else if (!w.existed) {
                  await fs.promises.unlink(w.abs);
                }
              } catch {}
            }
            const failedItem = validated[written.length];
            throw deps.fs.wrapFsErr(err, failedItem ? failedItem.rel : '');
          }
          if (ctx?.recordSnapshot) {
            ctx.recordSnapshot(snapReason ? [] : snapEntries, snapReason);
          }
          const addedLines = metaFiles.reduce((s, f) => s + (f.addedLines || 0), 0);
          const removedLines = metaFiles.reduce((s, f) => s + (f.removedLines || 0), 0);
          return { text: linesOut.join('\n'), meta: { files: metaFiles, addedLines, removedLines } };
        });
      }
    },
    {
      name: 'delete_file',

      friendlyName: "Delete File",

      summary: "Delete a single file inside the project folder (reversible via Undo).",

      annotations: {"readOnlyHint":false,"destructiveHint":true,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      return `Deleted ${fileNameOf(m.path || a.path || '(unknown)')}`;

      },
      compactMeta(meta) {
        const { removedText, insertedText, ...rest } = meta;
        return rest;
      },
      category: 'File Write',
      description: 'Delete a single file in the project folder (reversible via Undo). Fails if the path is a folder or does not exist.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, description: 'Relative path to the file to delete.' } },
        required: ['path']
      },
      write: true,
      async run({ path: p }, ctx, deps) {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const abs = deps.pathGuard.resolveInProject(p);
        if (typeof deps.pathGuard.assertWritable === 'function') deps.pathGuard.assertWritable(abs);
        deps.pathGuard.assertNotSensitive(abs);
        deps.pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
        const rel = deps.pathGuard.relOf(abs);
        return await deps.fs.withFileLock(abs, async () => {
          let st;
          try { st = await fs.promises.stat(abs); }
          catch (err) {
            if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
            throw deps.fs.wrapFsErr(err, rel);
          }
          if (st.isDirectory()) throw new Error('delete_file only deletes files, not folders');
          if (isWorkspaceRootPath(deps.pathGuard, abs, deps.getProjectRoot)) {
            throw new Error(rel === '.' ? 'Cannot delete the project folder itself' : 'Cannot delete a mounted root folder');
          }
          let prevBuf = null;
          let snapReason = '';
          if (st.size <= deps.fs.MAX_SINGLE_SNAPSHOT_BYTES) {
            try { prevBuf = await fs.promises.readFile(abs); }
            catch (e) { snapReason = `Could not snapshot deleted file: ${e.message}`; }
          } else {
            snapReason = `Deleted file exceeded ${formatBytesShort(deps.fs.MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
          }
          try {
            await fs.promises.unlink(abs);
          } catch (err) {
            throw deps.fs.wrapFsErr(err, rel);
          }
          if (ctx?.recordSnapshot) {
            ctx.recordSnapshot(
              snapReason ? [] : [{ kind: 'file', abs, rel, existed: true, prevBuf, postHash: null }],
              snapReason
            );
          }
          let delMeta = { path: rel, bytes: st.size };
          if (!Buffer.isBuffer(prevBuf)) {
            delMeta.prevUnavailable = true;
          } else if (isBinaryBuffer(prevBuf)) {
            delMeta.binary = true;
          } else {
            const prevText = prevBuf.toString('utf8');
            const lines = prevText.length === 0 ? 0 : prevText.split('\n').length;
            delMeta = { ...delMeta, lines, ...buildDiffTextMeta(prevText, '', 1) };
          }
          return { text: `Deleted ${rel}`, meta: delMeta };
        });
      }
    },
    {
      name: 'move_file',

      friendlyName: "Move / Rename File",

      summary: "Move or rename a file or folder inside the project directory.",

      annotations: {"readOnlyHint":false,"destructiveHint":true,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const from = m.from || a.from || '?';
      const to = m.to || a.to || '?';
      const fromPosix = String(from).replace(/\\/g, '/');
      const toPosix = String(to).replace(/\\/g, '/');
      const oldDir = path.posix.dirname(fromPosix);
      const newDir = path.posix.dirname(toPosix);
      const oldBase = path.posix.basename(fromPosix);
      const newBase = path.posix.basename(toPosix);
      if (oldDir === newDir) return `Renamed ${oldBase} to ${newBase}`;
      return `Moved ${oldBase} from ${oldDir} to ${newDir}`;

      },
      category: 'File Write',
      description: 'Move or rename a file or folder in the project folder (from -> to). Missing parent folders of the destination are created.',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', minLength: 1, description: 'Relative source path of the file or directory to move.' },
          to: { type: 'string', minLength: 1, description: 'Relative destination path (missing parent folders are created).' }
        },
        required: ['from', 'to']
      },
      write: true,
      async run({ from, to }, ctx, deps) {
        if (!String(from).trim() || !String(to).trim()) throw new Error('Both from and to must be non-empty paths');
        const src = deps.pathGuard.resolveInProject(from);
        const dst = deps.pathGuard.resolveInProject(to);
        if (typeof deps.pathGuard.assertWritable === 'function') {
          deps.pathGuard.assertWritable(src);
          deps.pathGuard.assertWritable(dst);
        }
        deps.pathGuard.assertNotSensitive(src);
        deps.pathGuard.assertNotSensitive(dst);
        deps.pathGuard.assertNotGitInternal(src, { forceBlock: !ctx.allowShellScope });
        deps.pathGuard.assertNotGitInternal(dst, { forceBlock: !ctx.allowShellScope });
        return await deps.fs.withFileLock([src, dst], async () => {
          let srcStat;
          try {
            srcStat = await fs.promises.stat(src);
          } catch (err) {
            if (err && err.code === 'ENOENT') throw new Error(`Not found: ${from}.${await deps.fs.suggestNearbyFilesAsync(src)}`);
            throw deps.fs.wrapFsErr(err, deps.pathGuard.relOf(src));
          }
          if (isWorkspaceRootPath(deps.pathGuard, src, deps.getProjectRoot)) {
            const srcRelCheck = deps.pathGuard.relOf(src);
            throw new Error(srcRelCheck === '.' ? 'Cannot move the project folder itself' : 'Cannot move a mounted root folder');
          }
          if (isWorkspaceRootPath(deps.pathGuard, dst, deps.getProjectRoot)) {
            throw new Error('Cannot overwrite a workspace root folder');
          }
          if (srcStat.isDirectory()) {
            await deps.pathGuard.assertDirHasNoSensitiveFiles(src);
            await deps.pathGuard.assertDirHasNoGitInternal(src, { forceBlock: !ctx.allowShellScope });
          }
          const srcRel = deps.pathGuard.relOf(src);
          const targetBase = path.basename(String(to).trim());
          const sameCanonicalPath = process.platform === 'win32'
            ? src.toLowerCase() === dst.toLowerCase()
            : src === dst;
          let dstActual = dst;
          let isCaseOnlyWin32Rename = false;
          if (sameCanonicalPath) {
            if (process.platform === 'win32' && path.basename(src) !== targetBase) {
              dstActual = path.join(path.dirname(dst), targetBase);
              isCaseOnlyWin32Rename = true;
            } else {
              const dstRelSame = deps.pathGuard.relOf(dst);
              return {
                text: `Unchanged ${srcRel} (source and destination are identical)`,
                meta: { from: srcRel, to: dstRelSame, renamed: false, unchanged: true }
              };
            }
          }
          const dstExisted = isCaseOnlyWin32Rename ? false : await pathExists(dstActual);
          let dstPrevBuf = null;
          let postHash = null;
          let snapReason = '';
          if (dstExisted) {
            try {
              const dstStat = await fs.promises.stat(dstActual);
              if (dstStat.isFile() && dstStat.size <= deps.fs.MAX_SINGLE_SNAPSHOT_BYTES) dstPrevBuf = await fs.promises.readFile(dstActual);
              else snapReason = `Overwritten destination exceeded ${formatBytesShort(deps.fs.MAX_SINGLE_SNAPSHOT_BYTES)} or is a directory`;
            } catch (e) {
              snapReason = `Could not snapshot destination: ${e.message}`;
            }
          }
          if (!snapReason && srcStat.isFile() && srcStat.size <= deps.fs.MAX_SINGLE_SNAPSHOT_BYTES) {
            try { postHash = sha256Buf(await fs.promises.readFile(src)); } catch {}
          }
          const dstRel = isCaseOnlyWin32Rename
            ? (() => {
                const srcPosixDir = path.posix.dirname(String(srcRel).replace(/\\/g, '/'));
                return srcPosixDir === '.' ? targetBase : `${srcPosixDir}/${targetBase}`;
              })()
            : deps.pathGuard.relOf(dstActual);
          try {
            await fs.promises.mkdir(path.dirname(dstActual), { recursive: true });
            await movePathCrossDevice(src, dstActual);
          } catch (err) {
            throw deps.fs.wrapFsErr(err, dstRel);
          }
          const renamed = path.posix.dirname(String(srcRel).replace(/\\/g, '/')) === path.posix.dirname(String(dstRel).replace(/\\/g, '/'));
          if (ctx?.recordSnapshot) {
            ctx.recordSnapshot(
              snapReason ? [] : [{ kind: 'move', srcAbs: src, srcRel, dstAbs: dstActual, dstRel, dstExisted, dstPrevBuf, postHash }],
              snapReason
            );
          }
          return { text: `${renamed ? 'Renamed' : 'Moved'} ${srcRel} -> ${dstRel}`, meta: { from: srcRel, to: dstRel, renamed } };
        });
      }
    },
    {
      name: 'create_directory',

      friendlyName: "Create Directory",

      summary: "Create a folder and any missing parent directories.",

      annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      return `Created directory: ${m.path || a.path || '(unknown)'}`;

      },
      category: 'File Write',
      description: 'Create a directory (and any missing parents) inside the project folder.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, description: 'Relative directory path to create (cannot be ".").' } },
        required: ['path']
      },
      write: true,
      async run({ path: p }, ctx, deps) {
        const trimmed = String(p).trim();
        if (!trimmed || trimmed === '.' || trimmed === './') {
          throw new Error('path must be a non-empty directory path (cannot be ".")');
        }
        const abs = deps.pathGuard.resolveInProject(trimmed);
        if (typeof deps.pathGuard.assertWritable === 'function') deps.pathGuard.assertWritable(abs);
        deps.pathGuard.assertNotSensitive(abs);
        deps.pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
        const rel = deps.pathGuard.relOf(abs);
        if (rel === '.' || isWorkspaceRootPath(deps.pathGuard, abs, deps.getProjectRoot)) {
          throw new Error(rel === '.' ? 'path cannot resolve to the project root (".")' : `path cannot resolve to a mounted root ("${rel}")`);
        }
        let existingStat = null;
        try { existingStat = await fs.promises.stat(abs); } catch {}
        if (existingStat) {
          if (!existingStat.isDirectory()) throw new Error(`Already exists as a file: ${rel}`);
          return { text: `Directory already exists: ${rel}`, meta: { path: rel, existed: true } };
        }
        try {
          await fs.promises.mkdir(abs, { recursive: true });
        } catch (err) {
          throw deps.fs.wrapFsErr(err, rel);
        }
        return { text: `Created directory ${rel}`, meta: { path: rel, existed: false } };
      }
    },
];

module.exports = { tools };
