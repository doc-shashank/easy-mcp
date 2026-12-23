'use strict';

const fs = require('fs');
const path = require('path');
const { sha256Buf, codedError } = require('../../security');
const { buildDiffTextMeta, MAX_EDIT_DIFF_CHARS } = require('../shared/edit-engine');
const { movePathCrossDevice } = require('../shared/fs-helpers');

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

function isSubPath(parentDir, candidate) {
  const rel = process.platform === 'win32'
    ? path.relative(parentDir.toLowerCase(), candidate.toLowerCase())
    : path.relative(parentDir, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

const tools = [
  {
    name: 'write_files',
    friendlyName: 'Write Files',
    summary: 'Create or overwrite one or more text files atomically in one call.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    compactMeta(meta) {
      if (!Array.isArray(meta.files)) return meta;
      return {
        ...meta,
        files: meta.files.map(({ removedText, insertedText, ...rest }) => rest)
      };
    },
    category: 'File Write',
    description: 'Create or overwrite one or more text files atomically in the project folder or mounted @alias root (rolls back earlier writes if a later write fails). Automatically creates missing parent directories and records an Undo snapshot. Overwrites full files; use edit_files for partial modifications.',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          minItems: 1,
          description: 'Non-empty list of { path, content } files to create or overwrite.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', minLength: 1, description: 'Relative destination file path (or @alias/path).' },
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
      const preChecked = [];
      const seenAbs = new Set();
      for (const f of files) {
        if (!f.path.trim()) {
          throw codedError('VALIDATION_ERROR', 'Each entry in files must have a non-empty string path and string content');
        }
        const { abs, rel } = deps.fs.resolveWritePath(f.path, ctx.allowShellScope);
        const normKey = process.platform === 'win32' ? abs.toLowerCase() : abs;
        if (seenAbs.has(normKey)) {
          throw codedError('VALIDATION_ERROR', `Duplicate path in write_files: "${rel}"`);
        }
        seenAbs.add(normKey);
        preChecked.push({ abs, rel, content: f.content });
      }

      return await deps.fs.withFileLock(preChecked.map(x => x.abs), async () => {
        let snapReason = '';
        const validated = await Promise.all(preChecked.map(async ({ abs, rel, content }) => {
          let existed = false;
          let prevBuf = null;
          try {
            const snap = await deps.fs.readPrevForSnapshot(abs, rel, { label: 'Previous file' });
            if (snap.st.isDirectory()) {
              throw codedError('EISDIR', `Path is a directory, not a file: ${rel}`);
            }
            existed = true;
            prevBuf = snap.prevBuf;
            if (snap.snapReason && !snapReason) snapReason = snap.snapReason;
          } catch (err) {
            if (err && err.code === 'EISDIR') throw err;
            if (err && err.code !== 'ENOENT') throw deps.fs.wrapFsErr(err, rel);
          }
          const finalContent = deps.fs.normalizeEol(content, deps.fs.detectPreferredEol(prevBuf));
          const newBuf = Buffer.from(finalContent, 'utf8');
          return { abs, rel, content: finalContent, newBuf, existed, prevBuf };
        }));

        await deps.fs.writeFilesAtomically(validated, ctx, { mkdir: true, snapReason });

        const metaFiles = [];
        const linesOut = [];
        for (const { rel, content, newBuf, existed, prevBuf } of validated) {
          const bytes = newBuf.length;
          const lines = content.length === 0 ? 0 : content.split('\n').length;
          const diffMeta = buildWriteDiffMeta(existed, prevBuf, content);
          metaFiles.push({ path: rel, bytes, lines, created: !existed, ...diffMeta });
          linesOut.push(`${existed ? 'Wrote' : 'Created'} ${rel} (${lines} lines, ${bytes.toLocaleString('en-US')} bytes)`);
        }
        const addedLines = metaFiles.reduce((s, f) => s + (f.addedLines || 0), 0);
        const removedLines = metaFiles.reduce((s, f) => s + (f.removedLines || 0), 0);
        return { text: linesOut.join('\n'), meta: { files: metaFiles, addedLines, removedLines } };
      });
    }
  },
  {
    name: 'delete_file',
    friendlyName: 'Delete File',
    summary: 'Delete a single file inside the project folder (reversible via Undo).',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    compactMeta(meta) {
      const { removedText, insertedText, ...rest } = meta;
      return rest;
    },
    category: 'File Write',
    description: 'Delete a single file in the project folder or mounted @alias root (reversible via Undo). Fails if the path is a folder or does not exist.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', minLength: 1, description: 'Relative path (or @alias/path) to the file to delete.' } },
      required: ['path']
    },
    write: true,
    async run({ path: p }, ctx, deps) {
      if (!p.trim()) throw codedError('VALIDATION_ERROR', 'path must be a non-empty string');
      const { abs, rel } = deps.fs.resolveWritePath(p, ctx.allowShellScope);
      return await deps.fs.withFileLock(abs, async () => {
        let snap;
        try {
          snap = await deps.fs.readPrevForSnapshot(abs, rel, { label: 'Deleted file' });
        } catch (err) {
          if (err && err.code === 'ENOENT') throw codedError('ENOENT', `Not found: ${p}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
          throw deps.fs.wrapFsErr(err, rel);
        }
        if (snap.st.isDirectory()) throw codedError('EISDIR', 'delete_file only deletes files, not folders');
        if (deps.pathGuard.isWorkspaceRoot(abs)) {
          throw codedError('VALIDATION_ERROR', rel === '.' ? 'Cannot delete the project folder itself' : 'Cannot delete a mounted root folder');
        }
        try {
          await fs.promises.unlink(abs);
        } catch (err) {
          throw deps.fs.wrapFsErr(err, rel);
        }
        const { st, prevBuf, snapReason } = snap;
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
    friendlyName: 'Move / Rename File',
    summary: 'Move or rename a file or folder inside the project directory.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    category: 'File Write',
    description: 'Move or rename a file or folder in the project folder or mounted @alias root (from -> to). Missing parent folders of the destination are created. Rejects moving a directory into itself or overwriting an existing file or directory.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', minLength: 1, description: 'Relative source path (or @alias/path) of the file or directory to move.' },
        to: { type: 'string', minLength: 1, description: 'Relative destination path (or @alias/path); missing parent folders are created.' }
      },
      required: ['from', 'to']
    },
    write: true,
    async run({ from, to }, ctx, deps) {
      if (!from.trim() || !to.trim()) {
        throw codedError('VALIDATION_ERROR', 'Both from and to must be non-empty paths');
      }
      const { abs: src, rel: srcRel } = deps.fs.resolveWritePath(from, ctx.allowShellScope);
      const { abs: dst, rel: dstRelInit } = deps.fs.resolveWritePath(to, ctx.allowShellScope);
      return await deps.fs.withFileLock([src, dst], async () => {
        let srcStat;
        try {
          srcStat = await fs.promises.stat(src);
        } catch (err) {
          if (err && err.code === 'ENOENT') throw codedError('ENOENT', `Not found: ${from}.${await deps.fs.suggestNearbyFilesAsync(src)}`);
          throw deps.fs.wrapFsErr(err, srcRel);
        }
        if (deps.pathGuard.isWorkspaceRoot(src)) {
          throw codedError('VALIDATION_ERROR', srcRel === '.' ? 'Cannot move the project folder itself' : 'Cannot move a mounted root folder');
        }
        if (deps.pathGuard.isWorkspaceRoot(dst)) {
          throw codedError('VALIDATION_ERROR', 'Cannot overwrite a workspace root folder');
        }
        if (srcStat.isDirectory()) {
          if (isSubPath(src, dst)) {
            throw codedError('VALIDATION_ERROR', `Cannot move directory "${srcRel}" into a subdirectory of itself ("${dstRelInit}")`);
          }
          await deps.pathGuard.assertDirHasNoSensitiveFiles(src);
          await deps.pathGuard.assertDirHasNoGitInternal(src, { forceBlock: !ctx.allowShellScope });
        }
        const targetBase = path.basename(to.trim());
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
            return {
              text: `Unchanged ${srcRel} (source and destination are identical)`,
              meta: { from: srcRel, to: dstRelInit, renamed: false, unchanged: true }
            };
          }
        }
        if (!isCaseOnlyWin32Rename) {
          let dstStat = null;
          try { dstStat = await fs.promises.stat(dstActual); } catch (err) {
            if (err && err.code !== 'ENOENT') throw deps.fs.wrapFsErr(err, dstRelInit);
          }
          if (dstStat) {
            if (dstStat.isDirectory()) {
              throw codedError('EISDIR', `Cannot overwrite existing directory: ${dstRelInit}`);
            }
            throw codedError('EEXIST', `Destination already exists: ${dstRelInit}`);
          }
        }
        let postHash = null;
        if (srcStat.isFile() && srcStat.size <= deps.fs.MAX_SINGLE_SNAPSHOT_BYTES) {
          try { postHash = sha256Buf(await fs.promises.readFile(src)); } catch {}
        }
        const dstRel = isCaseOnlyWin32Rename
          ? (() => {
              const srcPosixDir = path.posix.dirname(String(srcRel).replace(/\\/g, '/'));
              return srcPosixDir === '.' ? targetBase : `${srcPosixDir}/${targetBase}`;
            })()
          : dstRelInit;
        try {
          await fs.promises.mkdir(path.dirname(dstActual), { recursive: true });
          await movePathCrossDevice(src, dstActual);
        } catch (err) {
          throw deps.fs.wrapFsErr(err, dstRel);
        }
        const renamed = path.posix.dirname(String(srcRel).replace(/\\/g, '/')) === path.posix.dirname(String(dstRel).replace(/\\/g, '/'));
        if (ctx?.recordSnapshot) {
          ctx.recordSnapshot([{
            kind: 'move',
            srcAbs: src,
            srcRel,
            dstAbs: dstActual,
            dstRel,
            postHash,
            caseOnlyRename: isCaseOnlyWin32Rename
          }], '');
        }
        return { text: `${renamed ? 'Renamed' : 'Moved'} ${srcRel} -> ${dstRel}`, meta: { from: srcRel, to: dstRel, renamed } };
      });
    }
  }
];

module.exports = { tools };
