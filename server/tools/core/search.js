'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { isSensitiveRelPath, buildSafeChildEnv, codedError } = require('../../security');
const { normalizePresetSpec } = require('../../presets');
const {
  SKIP_DIRS,
  MAX_WALK_FILES,
  MAX_WALK_DEPTH,
  NOISY_SEARCH_BASENAMES,
  LOCKFILE_EXCLUDES,
  isNoisySearchFile,
  globToRegExp,
  readTextFileAsync,
  pathExists,
  extractFileOutline,
  findEnclosingOutlineSymbol
} = require('../shared/fs-helpers');
const { formatBytesShort, safePrefix, escapeRegExpStr, allocateWaterFillingBudget } = require('../shared/output');

  function execSearchProcess(bin, args, cwd, env, timeoutMs = 10000, killJob = null) {
    const terminateChild = (child) => {
      if (typeof killJob === 'function') killJob({ pid: child.pid });
      else { try { child.kill(); } catch {} }
    };
    return new Promise((resolve) => {
      const child = spawn(bin, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32'
      });
      const chunks = [];
      let totalBytes = 0;
      const MAX_BUF = 4 * 1024 * 1024;
      let cappedBuf = false;
      let didTimeout = false;
      let settled = false;
      let forceTimer = null;
      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forceTimer) clearTimeout(forceTimer);
        resolve(res);
      };
      child.stdout.on('data', (d) => {
        if (cappedBuf) return;
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
        if (totalBytes + buf.length > MAX_BUF) {
          chunks.push(buf.subarray(0, Math.max(0, MAX_BUF - totalBytes)));
          totalBytes = MAX_BUF;
          cappedBuf = true;
          terminateChild(child);
          return;
        }
        chunks.push(buf);
        totalBytes += buf.length;
      });
      child.stderr.resume();
      const timer = setTimeout(() => {
        didTimeout = true;
        terminateChild(child);
        forceTimer = setTimeout(() => {
          try { child.stdout?.destroy(); } catch {}
          done({ exitCode: -1, stdout: Buffer.concat(chunks, totalBytes).toString('utf8'), timedOut: true, cappedBuf });
        }, 1500);
        forceTimer.unref();
      }, timeoutMs);
      child.on('close', (code) => done({ exitCode: code, stdout: Buffer.concat(chunks, totalBytes).toString('utf8'), timedOut: didTimeout, cappedBuf }));
      child.on('error', () => done({ exitCode: -1, stdout: '', timedOut: false, cappedBuf: false, spawnErr: true }));
    });
  }

  async function findGitRepoRootAsync(pathGuard, startAbs, projectRoot) {
    const rootCanon = pathGuard.realpathOrAncestor(projectRoot);
    let cur = pathGuard.realpathOrAncestor(startAbs);
    for (;;) {
      if (await pathExists(path.join(cur, '.git'))) return cur;
      const isRoot = process.platform === 'win32'
        ? cur.toLowerCase() === rootCanon.toLowerCase()
        : cur === rootCanon;
      if (isRoot) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return '';
  }

  async function discoverSubmoduleRootsAsync(pathGuard, projectRoot, targetAbs, gitBin, env, killJob = null) {
    const subs = [];
    if (!(await pathExists(path.join(projectRoot, '.gitmodules')))) return subs;
    const res = await execSearchProcess(
      gitBin,
      ['--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', 'submodule', 'status', '--recursive'],
      projectRoot,
      env,
      5000,
      killJob
    );
    if (res.spawnErr || res.exitCode !== 0 || !res.stdout) return subs;
    const targetNorm = process.platform === 'win32' ? path.resolve(targetAbs).toLowerCase() : path.resolve(targetAbs);
    const seen = new Set();
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const m = rawLine.match(/^\s*[-+U ]?[0-9a-f]{40,}\s+(.+?)(?:\s+\([^)]*\))?$/i);
      if (!m) continue;
      const subRel = m[1].trim();
      if (!subRel) continue;
      let subAbs;
      try {
        subAbs = pathGuard.resolveInProject(subRel);
      } catch {
        continue;
      }
      if (!(await pathExists(path.join(subAbs, '.git')))) continue;
      const subNorm = process.platform === 'win32' ? subAbs.toLowerCase() : subAbs;
      const prefix = targetNorm.endsWith(path.sep) ? targetNorm : targetNorm + path.sep;
      if (subNorm === targetNorm || subNorm.startsWith(prefix)) {
        if (!seen.has(subNorm)) {
          seen.add(subNorm);
          subs.push(subAbs);
        }
      }
    }
    return subs;
  }

  function getMountedExtraRoots(deps) {
    return typeof deps.getExtraRoots === 'function' ? (deps.getExtraRoots() || []) : [];
  }

  function isRootPathArg(p) {
    return !p || p === '.' || p === './';
  }

  function formatExtraRootsNotSearchedHint(extraRoots) {
    return `extra roots not searched (${extraRoots.map(r => '@' + r.alias).join(', ')}); pass path: "@alias" or all_roots: true`;
  }

  function compileExcludePatterns(raw) {
    if (raw === undefined || raw === null || raw === '') return [];
    const list = Array.isArray(raw) ? raw : [raw];
    const matchers = [];
    for (const item of list.slice(0, 25)) {
      if (typeof item !== 'string') continue;
      const pat = item.trim();
      if (!pat) continue;
      if (/[*?]/.test(pat)) {
        matchers.push({ raw: pat, re: globToRegExp(pat), needle: '' });
      } else {
        matchers.push({ raw: pat, re: null, needle: pat.toLowerCase() });
      }
    }
    return matchers;
  }

  function matchesExcludePatterns(rel, excludeMatchers) {
    if (!excludeMatchers || !excludeMatchers.length) return false;
    const normRel = String(rel || '').replace(/\\/g, '/');
    const name = path.posix.basename(normRel);
    const relLower = normRel.toLowerCase();
    for (const m of excludeMatchers) {
      if (m.re) {
        if (m.re.test(normRel) || m.re.test(name)) return true;
      } else if (relLower.includes(m.needle)) {
        return true;
      }
    }
    return false;
  }

  async function formatSearchFileGroupsAsync(deps, fileMap, { query, targetRel, ctx, files_only, include_symbol = false, expand_symbol = false, maxMatches, maxMatchesPerFile, offset, maxOutputChars, skippedSecretCount, timedOut, cappedBuf, truncated = false, backendName, extraNote = '', allRoots = false }) {
    const entriesWithMatches = [...fileMap.entries()].filter(([, e]) => e && e.matchCount > 0);
    const totalMatchingFiles = entriesWithMatches.length;
    const matchedPaths = entriesWithMatches.slice(offset, offset + 200).map(([rel]) => rel);
    let matchCount = 0;
    let charCapped = false;
    let displayedFiles = 0;
    const sep = files_only ? '\n' : '\n\n';
    const buildNote = (isCharCapped, dispFiles) => {
      const starved = Math.max(0, totalMatchingFiles - offset - dispFiles);
      const notes = [];
      if (offset > 0) notes.push(`skipped first ${offset} matching file(s) via offset`);
      if (matchCount >= maxMatches) notes.push(`results capped at ${maxMatches} matches`);
      if (isCharCapped) notes.push(`output capped at ${maxOutputChars.toLocaleString('en-US')} chars — pass path, file_pattern, or files_only:true to narrow`);
      if (starved > 0) notes.push(`${starved} more matching file${starved === 1 ? '' : 's'} omitted — pass offset=${offset + dispFiles} to continue`);
      if (skippedSecretCount > 0) notes.push(`skipped ${skippedSecretCount} protected secret file${skippedSecretCount === 1 ? '' : 's'}`);
      if (cappedBuf) notes.push('search output buffer capped — pass path or file_pattern to narrow');
      if (truncated) notes.push(`scan reached ${MAX_WALK_FILES}-file / depth-${MAX_WALK_DEPTH} limit; results may be incomplete`);
      if (timedOut) notes.push('search timed out; results may be incomplete');
      if (extraNote) notes.push(extraNote);
      return notes.length ? `\n\n[note: ${notes.join('; ')}]` : '';
    };

    const loadOutlineForEntry = async (rel, entry) => {
      let rawText = typeof entry.rawText === 'string' ? entry.rawText : null;
      const absPath = entry.abs || (() => {
        try { return deps.pathGuard.resolveInProject(rel); } catch { return ''; }
      })();
      if (rawText === null && absPath) {
        try { rawText = await readTextFileAsync(absPath, 2 * 1024 * 1024); } catch { rawText = null; }
      }
      if (rawText === null) return null;
      const normLines = rawText.replace(/\r\n/g, '\n').split('\n');
      const outline = extractFileOutline(rawText, absPath || rel, Infinity);
      return { rawText, normLines, entries: outline.entries, absPath: absPath || rel };
    };

    if (expand_symbol && !files_only) {
      const reservedNoteLen = buildNote(true, 0).length;
      const bodyBudget = Math.max(0, maxOutputChars - reservedNoteLen);
      const fileItems = [];
      for (let idx = offset; idx < entriesWithMatches.length; idx++) {
        if (matchCount >= maxMatches) break;
        const [rel, entry] = entriesWithMatches[idx];
        const remainingMatches = maxMatches - matchCount;
        const fileCap = Math.min(maxMatchesPerFile, remainingMatches);
        const takeMatches = Math.min(entry.matchCount, fileCap);
        const shownMatchLines = entry.rows.filter(r => r.isMatch).slice(0, takeMatches).map(r => r.lineNum);
        const loaded = await loadOutlineForEntry(rel, entry);
        const symSpans = [];
        const seenSpanKeys = new Set();
        const fallbackLines = [];
        if (loaded) {
          for (const ln of shownMatchLines) {
            const enc = findEnclosingOutlineSymbol(loaded.rawText, loaded.absPath, ln, loaded.entries);
            if (enc) {
              const key = `${enc.startLine}:${enc.endLine}`;
              if (!seenSpanKeys.has(key)) {
                seenSpanKeys.add(key);
                symSpans.push(enc);
              }
            } else {
              fallbackLines.push(ln);
            }
          }
        } else {
          fallbackLines.push(...shownMatchLines);
        }
        const outLines = [`=== ${rel} ===`];
        if (loaded && symSpans.length > 0) {
          symSpans.sort((a, b) => a.startLine - b.startLine);
          for (const sp of symSpans) {
            outLines.push(`--- ${sp.name} (L${sp.startLine}-L${sp.endLine}) ---`);
            const endLn = Math.min(loaded.normLines.length, sp.endLine);
            for (let ln = sp.startLine; ln <= endLn; ln++) {
              outLines.push(`${ln}|${loaded.normLines[ln - 1]}`);
            }
          }
        }
        if (fallbackLines.length > 0) {
          if (symSpans.length > 0) outLines.push('--- top-level matches ---');
          const fbSet = new Set(fallbackLines);
          const visibleRows = ctx > 0
            ? entry.rows.filter(r => fallbackLines.some(m => r.lineNum >= m - ctx && r.lineNum <= m + ctx))
            : entry.rows.filter(r => fbSet.has(r.lineNum));
          let prevLineNum = -1;
          for (const row of visibleRows) {
            if (ctx > 0 && prevLineNum >= 0 && row.lineNum > prevLineNum + 1) outLines.push('--');
            const sepChar = ctx > 0 ? (fbSet.has(row.lineNum) ? ':' : '-') : ':';
            const text = ctx > 0 ? row.text.trimEnd().slice(0, 200) : row.text.trim().slice(0, 200);
            outLines.push(`${row.lineNum}${sepChar} ${text}`);
            prevLineNum = row.lineNum;
          }
        }
        const fullBlock = outLines.join('\n');
        matchCount += takeMatches;
        displayedFiles++;
        fileItems.push({ outLines, fullBlock, fullLen: fullBlock.length, block: '' });
      }
      const sepLen = fileItems.length > 1 ? (fileItems.length - 1) * 2 : 0;
      const allocBudget = Math.max(0, bodyBudget - sepLen);
      allocateWaterFillingBudget(fileItems, allocBudget, (it) => it.fullLen, (item, share) => {
        if (item.fullLen <= share) {
          item.block = item.fullBlock;
          return item.block.length;
        }
        charCapped = true;
        const truncMarker = '\n[... truncated for search budget]';
        const lineBudget = Math.max(0, share - truncMarker.length);
        const kept = [];
        let len = 0;
        for (const l of item.outLines) {
          const add = (kept.length ? 1 : 0) + l.length;
          if (len + add > lineBudget) {
            if (kept.length === 0 && lineBudget > 0) kept.push(safePrefix(l, lineBudget));
            break;
          }
          kept.push(l);
          len += add;
        }
        let block = kept.join('\n') + truncMarker;
        if (block.length > share) block = safePrefix(block, share);
        item.block = block;
        return item.block.length;
      });
      const blocks = fileItems.map(it => it.block).filter(Boolean);
      const note = buildNote(charCapped, displayedFiles);
      const emptyMsg = offset > 0 && totalMatchingFiles > 0
        ? `No matches at offset ${offset} (${totalMatchingFiles} matching file${totalMatchingFiles === 1 ? '' : 's'} total).`
        : 'No matches.';
      const bodyText = blocks.length ? blocks.join(sep) : emptyMsg;
      const finalText = (bodyText.length + note.length > maxOutputChars)
        ? safePrefix(bodyText, Math.max(0, maxOutputChars - note.length)) + note
        : bodyText + note;
      return {
        text: finalText,
        meta: { query, path: targetRel, matchCount, totalMatchingFiles, matchedPaths, offset, backend: backendName, filesOnly: false, expandSymbol: true, ...(allRoots ? { allRoots: true } : {}) }
      };
    }

    const blocks = [];
    let totalChars = 0;
    const reservedNoteLen = buildNote(true, 0).length;
    const bodyBudget = Math.max(0, maxOutputChars - reservedNoteLen);
    for (let idx = offset; idx < entriesWithMatches.length; idx++) {
      const [rel, entry] = entriesWithMatches[idx];
      if (matchCount >= maxMatches || charCapped) break;
      const remainingMatches = maxMatches - matchCount;
      const fileCap = Math.min(maxMatchesPerFile, remainingMatches);
      const takeMatches = Math.min(entry.matchCount, fileCap);
      const perFileTruncated = entry.matchCount > takeMatches && takeMatches === maxMatchesPerFile && maxMatchesPerFile < remainingMatches;
      if (files_only) {
        const shownCnt = perFileTruncated ? entry.matchCount : takeMatches;
        const line = `${rel} (${shownCnt} match${shownCnt === 1 ? '' : 'es'})`;
        const addLen = (blocks.length ? 1 : 0) + line.length;
        if (totalChars + addLen > bodyBudget) {
          if (blocks.length === 0 && bodyBudget > 0) {
            blocks.push(safePrefix(line, bodyBudget));
            totalChars = blocks[0].length;
            matchCount += takeMatches;
            displayedFiles++;
          }
          charCapped = true;
          break;
        }
        matchCount += takeMatches;
        blocks.push(line);
        totalChars += addLen;
        displayedFiles++;
        continue;
      }
      const loadedOutline = include_symbol ? await loadOutlineForEntry(rel, entry) : null;
      const outLines = [`=== ${rel} ===`];
      const shownMatchLines = entry.rows.filter(r => r.isMatch).slice(0, takeMatches).map(r => r.lineNum);
      const shownMatchSet = new Set(shownMatchLines);
      const visibleRows = ctx > 0
        ? entry.rows.filter(r => shownMatchLines.some(m => r.lineNum >= m - ctx && r.lineNum <= m + ctx))
        : entry.rows.filter(r => shownMatchSet.has(r.lineNum));
      let prevLineNum = -1;
      for (const row of visibleRows) {
        if (ctx > 0 && prevLineNum >= 0 && row.lineNum > prevLineNum + 1) {
          outLines.push('--');
        }
        const isMatchRow = shownMatchSet.has(row.lineNum);
        const sepChar = ctx > 0 ? (isMatchRow ? ':' : '-') : ':';
        const text = ctx > 0 ? row.text.trimEnd().slice(0, 200) : row.text.trim().slice(0, 200);
        let symTag = '';
        if (include_symbol && isMatchRow && loadedOutline) {
          const enc = findEnclosingOutlineSymbol(loadedOutline.rawText, loadedOutline.absPath, row.lineNum, loadedOutline.entries);
          if (enc) symTag = `  [in ${enc.name} (L${enc.startLine}-L${enc.endLine})]`;
        }
        outLines.push(`${row.lineNum}${sepChar} ${text}${symTag}`);
        prevLineNum = row.lineNum;
      }
      if (perFileTruncated) {
        const extra = entry.matchCount - takeMatches;
        outLines.push(`  ... (+${extra} more match${extra === 1 ? '' : 'es'} in ${rel}; narrow path or increase max_matches_per_file)`);
      }
      const block = outLines.join('\n');
      const addLen = (blocks.length ? 2 : 0) + block.length;
      if (totalChars + addLen > bodyBudget) {
        if (blocks.length === 0 && bodyBudget > 0) {
          const fitted = [];
          let fitLen = 0;
          for (const l of outLines) {
            const lAdd = (fitted.length ? 1 : 0) + l.length;
            if (fitLen + lAdd > bodyBudget) {
              if (fitted.length === 0) fitted.push(safePrefix(l, bodyBudget));
              break;
            }
            fitted.push(l);
            fitLen += lAdd;
          }
          const trimmedBlock = fitted.join('\n');
          if (trimmedBlock) {
            blocks.push(trimmedBlock);
            totalChars = trimmedBlock.length;
            matchCount += takeMatches;
            displayedFiles++;
          }
        }
        charCapped = true;
        break;
      }
      matchCount += takeMatches;
      blocks.push(block);
      totalChars += addLen;
      displayedFiles++;
    }
    const note = buildNote(charCapped, displayedFiles);
    const emptyMsg = offset > 0 && totalMatchingFiles > 0
      ? `No matches at offset ${offset} (${totalMatchingFiles} matching file${totalMatchingFiles === 1 ? '' : 's'} total).`
      : 'No matches.';
    const bodyText = blocks.length ? blocks.join(sep) : emptyMsg;
    const finalText = (bodyText.length + note.length > maxOutputChars)
      ? safePrefix(bodyText, Math.max(0, maxOutputChars - note.length)) + note
      : bodyText + note;
    return {
      text: finalText,
      meta: {
        query,
        path: targetRel,
        matchCount,
        totalMatchingFiles,
        matchedPaths,
        offset,
        backend: backendName,
        filesOnly: !!files_only,
        ...(include_symbol ? { includeSymbol: true } : {}),
        ...(allRoots ? { allRoots: true } : {})
      }
    };
  }

  async function collectFastSearchRootAsync(deps, { projectRoot, targetAbs, targetRel, query, case_insensitive, regex, ctx, files_only, filePattern, fileRe, fileNeedle, excludeMatchers = [], searchRe, needle, protectSecrets }) {
    const { pathGuard } = deps;
    const owning = (typeof pathGuard.rootOf === 'function' ? pathGuard.rootOf(targetAbs) : null);
    const isPrimaryRoot = !owning || owning.isPrimary;
    const searchRoot = owning ? owning.canonicalPath : pathGuard.realpathOrAncestor(projectRoot);
    const env = buildSafeChildEnv();
    if (!deps.isSkipJail()) env.GIT_CEILING_DIRECTORIES = path.dirname(searchRoot);

    const matchesFileFilter = (rel) => {
      if (matchesExcludePatterns(rel, excludeMatchers)) return false;
      if (!fileRe && !fileNeedle) return true;
      const name = path.posix.basename(rel);
      return fileRe ? (fileRe.test(rel) || fileRe.test(name)) : rel.toLowerCase().includes(fileNeedle);
    };

    const cleanTarget = String(targetRel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const targetSegments = new Set(cleanTarget && cleanTarget !== '.' ? cleanTarget.split('/').filter(Boolean) : []);

    const hasSkippedDirSegment = (rel) => {
      const fullNorm = String(rel || '').replace(/\\/g, '/');
      const fullParts = fullNorm.split('/');
      for (let i = 0; i < fullParts.length - 1; i++) {
        if (fullParts[i] === '.git') return true;
      }
      let checkRel = fullNorm;
      if (cleanTarget && cleanTarget !== '.' && checkRel.startsWith(cleanTarget + '/')) {
        checkRel = checkRel.slice(cleanTarget.length + 1);
      }
      const parts = checkRel.split('/');
      for (let i = 0; i < parts.length - 1; i++) {
        if (SKIP_DIRS.has(parts[i])) return true;
      }
      return false;
    };

    // Tier 1: ripgrep (`rg`) on system PATH
    const rgBin = await deps.runner.findSystemBinaryAsync('rg', searchRoot);
    if (rgBin) {
      const rgArgs = [
        '--json', '--hidden', '--no-messages',
        '--max-filesize', '2M',
        '--max-depth', String(MAX_WALK_DEPTH),
        '--glob', '!**/.git/**'
      ];
      for (const d of SKIP_DIRS) {
        if (d !== '.git' && !targetSegments.has(d)) rgArgs.push('--glob', `!**/${d}/**`);
      }
      for (const noisy of NOISY_SEARCH_BASENAMES) rgArgs.push('--glob', `!${noisy}`);
      rgArgs.push('--glob', '!*.min.js', '--glob', '!*.min.css', '--glob', '!*.map', '--glob', '!*.bundle.js');
      for (const ex of excludeMatchers) {
        if (ex.re && !ex.raw.startsWith('@') && !ex.raw.startsWith('!')) {
          rgArgs.push('--iglob', `!${ex.raw}`);
        }
      }
      if (filePattern && /[*?]/.test(filePattern)) {
        const rgGlob = (owning && !owning.isPrimary && owning.alias)
          ? filePattern.replace(new RegExp(`^@${escapeRegExpStr(owning.alias)}/`, 'i'), '')
          : filePattern;
        if (rgGlob) rgArgs.push('--iglob', rgGlob);
      }
      if (case_insensitive) rgArgs.push('-i');
      if (!regex) rgArgs.push('-F');
      if (ctx > 0 && !files_only) rgArgs.push('-C', String(ctx));
      const relFromSearchRoot = targetAbs ? path.relative(searchRoot, targetAbs).split(path.sep).join('/') : '.';
      const rgTarget = (!relFromSearchRoot || relFromSearchRoot === '.' || relFromSearchRoot.startsWith('..')) ? '.' : relFromSearchRoot;
      rgArgs.push('--', query, rgTarget);

      const res = await execSearchProcess(rgBin, rgArgs, searchRoot, env, 10000, deps.runner.killJob);
      if (!res.spawnErr && (res.exitCode === 0 || res.exitCode === 1 || res.cappedBuf || res.timedOut)) {
        const fileMap = new Map();
        const skippedSecretFiles = new Set();
        for (const rawLine of res.stdout.split('\n')) {
          if (!rawLine || rawLine[0] !== '{') continue;
          let ev;
          try { ev = JSON.parse(rawLine); } catch { continue; }
          if (ev.type !== 'match' && ev.type !== 'context') continue;
          const rawPath = ev.data?.path?.text;
          const lineNum = ev.data?.line_number;
          const lineText = String(ev.data?.lines?.text ?? '').replace(/\r?\n$/, '');
          if (!rawPath || !Number.isInteger(lineNum)) continue;
          const absHit = path.resolve(searchRoot, rawPath);
          const rel = pathGuard.relOf(absHit);
          if (hasSkippedDirSegment(rel)) continue;
          if (protectSecrets && (isSensitiveRelPath(rel) || isSensitiveRelPath(rawPath) || pathGuard.isSensitivePath(absHit))) {
            skippedSecretFiles.add(rel);
            continue;
          }
          if (isNoisySearchFile(rel) || !matchesFileFilter(rel)) continue;
          let entry = fileMap.get(rel);
          if (!entry) {
            entry = { abs: absHit, matchCount: 0, rows: [] };
            fileMap.set(rel, entry);
          }
          const isMatch = ev.type === 'match';
          if (isMatch) entry.matchCount++;
          entry.rows.push({ lineNum, text: lineText, isMatch });
        }
        if (!(res.cappedBuf && fileMap.size === 0)) {
          return { fileMap, skippedSecretCount: skippedSecretFiles.size, timedOut: res.timedOut, cappedBuf: res.cappedBuf, backend: 'rg' };
        }
      }
    }

    // Tier 2: `git grep --untracked` across nearest git repo and any submodules inside targetAbs
    const hasNonPosixRegex = regex && /\\(?:[dDwWsSbBxu0-9])|\(\?[=:!<]|[*+?}]\?/.test(query);
    const nearestGitRoot = !hasNonPosixRegex ? await findGitRepoRootAsync(pathGuard, targetAbs || searchRoot, searchRoot) : '';
    if (!hasNonPosixRegex && nearestGitRoot) {
      const gitBin = await deps.runner.findSystemBinaryAsync('git', searchRoot);
      if (gitBin) {
        const repoRoots = [nearestGitRoot];
        const isSuperRoot = (process.platform === 'win32' ? nearestGitRoot.toLowerCase() === searchRoot.toLowerCase() : nearestGitRoot === searchRoot);
        if (isSuperRoot && isPrimaryRoot) {
          const subs = await discoverSubmoduleRootsAsync(pathGuard, searchRoot, targetAbs || searchRoot, gitBin, env, deps.runner.killJob);
          for (const s of subs) {
            const sNorm = process.platform === 'win32' ? s.toLowerCase() : s;
            const nNorm = process.platform === 'win32' ? nearestGitRoot.toLowerCase() : nearestGitRoot;
            if (sNorm !== nNorm) repoRoots.push(s);
          }
        }

        const fileMap = new Map();
        const skippedSecretFiles = new Set();
        let anyTimedOut = false;
        let anyCappedBuf = false;
        let anySucceeded = false;

        for (const repoRoot of repoRoots) {
          const relFromRepo = path.relative(repoRoot, targetAbs || searchRoot).split(path.sep).join('/');
          const subTarget = (!relFromRepo || relFromRepo === '.' || relFromRepo.startsWith('..')) ? '.' : relFromRepo;
          const gArgs = [
            '--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false',
            'grep', '-n', '-z', '-I', '--no-color', '--untracked'
          ];
          if (case_insensitive) gArgs.push('-i');
          gArgs.push(regex ? '-E' : '-F');
          if (ctx > 0 && !files_only) gArgs.push('-C', String(ctx));
          gArgs.push('-e', query, '--', subTarget);
          for (const d of SKIP_DIRS) {
            if (d !== '.git' && !targetSegments.has(d)) gArgs.push(`:(glob,exclude)**/${d}/**`);
          }
          gArgs.push(...LOCKFILE_EXCLUDES);

          const res = await execSearchProcess(gitBin, gArgs, repoRoot, env, 10000, deps.runner.killJob);
          if (res.spawnErr || !(res.exitCode === 0 || res.exitCode === 1 || res.cappedBuf || res.timedOut)) {
            continue;
          }
          anySucceeded = true;
          if (res.timedOut) anyTimedOut = true;
          if (res.cappedBuf) anyCappedBuf = true;
          for (const rawLine of res.stdout.split('\n')) {
            if (!rawLine || rawLine === '--') continue;
            const z1 = rawLine.indexOf('\0');
            if (z1 < 0) continue;
            const z2 = rawLine.indexOf('\0', z1 + 1);
            if (z2 < 0) continue;
            const rawPath = rawLine.slice(0, z1);
            const lineNum = Number(rawLine.slice(z1 + 1, z2));
            const lineText = rawLine.slice(z2 + 1).replace(/\r$/, '');
            if (!rawPath || !Number.isInteger(lineNum)) continue;
            const absHit = path.resolve(repoRoot, rawPath);
            const rel = pathGuard.relOf(absHit);
            if (hasSkippedDirSegment(rel)) continue;
            if (protectSecrets && (isSensitiveRelPath(rel) || isSensitiveRelPath(rawPath) || pathGuard.isSensitivePath(absHit))) {
              skippedSecretFiles.add(rel);
              continue;
            }
            if (isNoisySearchFile(rel) || !matchesFileFilter(rel)) continue;
            const isMatch = ctx === 0
              ? true
              : (searchRe
                ? searchRe.test(lineText)
                : (case_insensitive ? lineText.toLowerCase().includes(needle) : lineText.includes(needle)));
            let entry = fileMap.get(rel);
            if (!entry) {
              entry = { abs: absHit, matchCount: 0, rows: [] };
              fileMap.set(rel, entry);
            }
            if (isMatch) entry.matchCount++;
            entry.rows.push({ lineNum, text: lineText, isMatch });
          }
        }
        if (anySucceeded && !(anyCappedBuf && fileMap.size === 0)) {
          return { fileMap, skippedSecretCount: skippedSecretFiles.size, timedOut: anyTimedOut, cappedBuf: anyCappedBuf, backend: 'git-grep' };
        }
      }
    }

    return null;
  }

  async function tryFastSearchAsync(deps, opts) {
    const collected = await collectFastSearchRootAsync(deps, opts);
    if (!collected) return null;
    return await formatSearchFileGroupsAsync(deps, collected.fileMap, {
      query: opts.query,
      targetRel: opts.targetRel,
      ctx: opts.ctx,
      files_only: opts.files_only,
      include_symbol: !!opts.include_symbol,
      expand_symbol: !!opts.expand_symbol,
      maxMatches: opts.maxMatches,
      maxMatchesPerFile: opts.maxMatchesPerFile,
      offset: opts.offset,
      maxOutputChars: opts.maxOutputChars,
      skippedSecretCount: collected.skippedSecretCount,
      timedOut: collected.timedOut,
      cappedBuf: collected.cappedBuf,
      backendName: collected.backend,
      extraNote: opts.extraNote || ''
    });
  }

  async function discoverMatchingFilesAsync(deps, { targetAbs, targetRel, isDir, query, case_insensitive = false, regex = false, filePattern = '', excludeMatchers = [], searchRe = null, needle = '', protectSecrets = true, allRoots = false, skipReadOnlyExtraRoots = false }) {
    let fileRe = null;
    let fileNeedle = '';
    if (filePattern) {
      const fp = String(filePattern);
      if (/[*?]/.test(fp)) fileRe = globToRegExp(fp);
      else fileNeedle = fp.toLowerCase();
    }
    const extraRoots = getMountedExtraRoots(deps);
    const skippedReadOnlyRoots = [];
    const rootTargets = [{ targetAbs, targetRel }];
    if (isDir && allRoots && extraRoots.length > 0) {
      for (const er of extraRoots) {
        if (!er || !er.alias || !er.path) continue;
        if (skipReadOnlyExtraRoots && er.readOnly) {
          skippedReadOnlyRoots.push('@' + er.alias);
          continue;
        }
        try {
          const rawStat = await fs.promises.stat(er.path);
          if (!rawStat.isDirectory()) continue;
          const erAbs = deps.pathGuard.resolveInProject('@' + er.alias);
          const erStat = await fs.promises.stat(erAbs);
          if (!erStat.isDirectory()) continue;
          rootTargets.push({ targetAbs: erAbs, targetRel: deps.pathGuard.relOf(erAbs) });
        } catch {}
      }
    }

    const matched = [];
    const seenAbs = new Set();
    let skippedSecretCount = 0;
    const addMatch = (abs, rel) => {
      const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
      if (seenAbs.has(key)) return;
      seenAbs.add(key);
      matched.push({ abs, rel });
    };

    if (!isDir) {
      const rel = targetRel;
      if (protectSecrets && (isSensitiveRelPath(rel) || deps.pathGuard.isSensitivePath(targetAbs))) {
        skippedSecretCount++;
      } else {
        try {
          const text = await readTextFileAsync(targetAbs, 2 * 1024 * 1024);
          const hit = searchRe
            ? searchRe.test(text)
            : (case_insensitive ? text.toLowerCase().includes(needle) : text.includes(needle));
          if (hit) addMatch(targetAbs, rel);
        } catch {}
      }
      return { files: matched, skippedSecretCount, skippedReadOnlyRoots };
    }

    const deadline = Date.now() + 10000;
    for (const rt of rootTargets) {
      const fast = await collectFastSearchRootAsync(deps, {
        projectRoot: deps.getProjectRoot(),
        targetAbs: rt.targetAbs,
        targetRel: rt.targetRel,
        query,
        case_insensitive,
        regex,
        ctx: 0,
        files_only: true,
        filePattern,
        fileRe,
        fileNeedle,
        excludeMatchers,
        searchRe,
        needle,
        protectSecrets
      });
      if (fast) {
        skippedSecretCount += fast.skippedSecretCount;
        for (const [rel, entry] of fast.fileMap.entries()) {
          if (entry && entry.matchCount > 0 && entry.abs) addMatch(entry.abs, rel);
        }
        continue;
      }
      const walk = await deps.fs.walkFiles(rt.targetAbs);
      for (const f of walk.files) {
        if (Date.now() > deadline) break;
        const rel = deps.pathGuard.relOf(f);
        if (protectSecrets && (isSensitiveRelPath(rel) || deps.pathGuard.isSensitivePath(f))) {
          skippedSecretCount++;
          continue;
        }
        if (isNoisySearchFile(rel) || matchesExcludePatterns(rel, excludeMatchers)) continue;
        if (fileRe || fileNeedle) {
          const name = path.basename(f);
          const ok = fileRe ? (fileRe.test(rel) || fileRe.test(name)) : rel.toLowerCase().includes(fileNeedle);
          if (!ok) continue;
        }
        let text;
        try { text = await readTextFileAsync(f, 2 * 1024 * 1024); } catch { continue; }
        const hit = searchRe
          ? searchRe.test(text)
          : (case_insensitive ? text.toLowerCase().includes(needle) : text.includes(needle));
        if (hit) addMatch(f, rel);
      }
    }
    return { files: matched, skippedSecretCount, skippedReadOnlyRoots };
  }

  async function collectFastFindFilesRootAsync(deps, { projectRoot, targetAbs, targetRel, re, needle, excludeMatchers = [], protectSecrets }) {
    const { pathGuard } = deps;
    const owning = (typeof pathGuard.rootOf === 'function' ? pathGuard.rootOf(targetAbs) : null);
    const isPrimaryRoot = !owning || owning.isPrimary;
    const searchRoot = owning ? owning.canonicalPath : pathGuard.realpathOrAncestor(projectRoot);
    const env = buildSafeChildEnv();
    if (!deps.isSkipJail()) env.GIT_CEILING_DIRECTORIES = path.dirname(searchRoot);

    const cleanTarget = String(targetRel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const targetSegments = new Set(cleanTarget && cleanTarget !== '.' ? cleanTarget.split('/').filter(Boolean) : []);
    const hasSkippedDirSegment = (rel) => {
      const fullNorm = String(rel || '').replace(/\\/g, '/');
      const fullParts = fullNorm.split('/');
      for (let i = 0; i < fullParts.length - 1; i++) {
        if (fullParts[i] === '.git') return true;
      }
      let checkRel = fullNorm;
      if (cleanTarget && cleanTarget !== '.' && checkRel.startsWith(cleanTarget + '/')) {
        checkRel = checkRel.slice(cleanTarget.length + 1);
      }
      const parts = checkRel.split('/');
      for (let i = 0; i < parts.length - 1; i++) {
        if (SKIP_DIRS.has(parts[i])) return true;
      }
      return false;
    };

    const filterEntries = (rawPaths, baseDir) => {
      const hits = [];
      let skippedSecrets = 0;
      const seen = new Set();
      for (const rawPath of rawPaths) {
        if (!rawPath) continue;
        const absHit = path.resolve(baseDir, rawPath);
        const key = process.platform === 'win32' ? absHit.toLowerCase() : absHit;
        if (seen.has(key)) continue;
        seen.add(key);
        const rel = pathGuard.relOf(absHit);
        if (hasSkippedDirSegment(rel)) continue;
        if (protectSecrets && (isSensitiveRelPath(rel) || isSensitiveRelPath(rawPath) || pathGuard.isSensitivePath(absHit))) {
          skippedSecrets++;
          continue;
        }
        if (matchesExcludePatterns(rel, excludeMatchers)) continue;
        const name = path.posix.basename(rel.replace(/\\/g, '/'));
        const matched = re ? (re.test(rel) || re.test(name)) : rel.toLowerCase().includes(needle);
        if (matched) hits.push(rel);
      }
      return { hits, skippedSecrets };
    };

    // Tier 1: ripgrep (`rg --files`)
    const rgBin = await deps.runner.findSystemBinaryAsync('rg', searchRoot);
    if (rgBin) {
      const rgArgs = ['--files', '--hidden', '--no-messages', '--null', '--glob', '!**/.git/**'];
      for (const d of SKIP_DIRS) {
        if (d !== '.git' && !targetSegments.has(d)) rgArgs.push('--glob', `!**/${d}/**`);
      }
      for (const ex of excludeMatchers) {
        if (ex.re && !ex.raw.startsWith('@') && !ex.raw.startsWith('!')) {
          rgArgs.push('--iglob', `!${ex.raw}`);
        }
      }
      const relFromSearchRoot = targetAbs ? path.relative(searchRoot, targetAbs).split(path.sep).join('/') : '.';
      const rgTarget = (!relFromSearchRoot || relFromSearchRoot === '.' || relFromSearchRoot.startsWith('..')) ? '.' : relFromSearchRoot;
      rgArgs.push(rgTarget);

      const res = await execSearchProcess(rgBin, rgArgs, searchRoot, env, 10000, deps.runner.killJob);
      if (!res.spawnErr && (res.exitCode === 0 || res.exitCode === 1 || res.cappedBuf || res.timedOut)) {
        const rawPaths = res.stdout.split('\0').filter(Boolean);
        const { hits, skippedSecrets } = filterEntries(rawPaths, searchRoot);
        return { hits, skippedSecrets, truncated: false, timedOut: res.timedOut, cappedBuf: res.cappedBuf, backend: 'rg' };
      }
    }

    // Tier 2: `git ls-files --cached --others --exclude-standard -z`
    const nearestGitRoot = await findGitRepoRootAsync(pathGuard, targetAbs || searchRoot, searchRoot);
    if (nearestGitRoot) {
      const gitBin = await deps.runner.findSystemBinaryAsync('git', searchRoot);
      if (gitBin) {
        const repoRoots = [nearestGitRoot];
        const isSuperRoot = (process.platform === 'win32' ? nearestGitRoot.toLowerCase() === searchRoot.toLowerCase() : nearestGitRoot === searchRoot);
        if (isSuperRoot && isPrimaryRoot) {
          const subs = await discoverSubmoduleRootsAsync(pathGuard, searchRoot, targetAbs || searchRoot, gitBin, env, deps.runner.killJob);
          for (const s of subs) {
            const sNorm = process.platform === 'win32' ? s.toLowerCase() : s;
            const nNorm = process.platform === 'win32' ? nearestGitRoot.toLowerCase() : nearestGitRoot;
            if (sNorm !== nNorm) repoRoots.push(s);
          }
        }
        const allHits = [];
        let totalSkippedSecrets = 0;
        let anyTimedOut = false;
        let anyCappedBuf = false;
        let anySucceeded = false;
        for (const repoRoot of repoRoots) {
          const relFromRepo = path.relative(repoRoot, targetAbs || searchRoot).split(path.sep).join('/');
          const subTarget = (!relFromRepo || relFromRepo === '.' || relFromRepo.startsWith('..')) ? '.' : relFromRepo;
          const gArgs = [
            '--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false',
            'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', subTarget
          ];
          const res = await execSearchProcess(gitBin, gArgs, repoRoot, env, 10000, deps.runner.killJob);
          if (res.spawnErr || !(res.exitCode === 0 || res.cappedBuf || res.timedOut)) continue;
          anySucceeded = true;
          if (res.timedOut) anyTimedOut = true;
          if (res.cappedBuf) anyCappedBuf = true;
          const rawPaths = res.stdout.split('\0').filter(Boolean);
          const { hits, skippedSecrets } = filterEntries(rawPaths, repoRoot);
          allHits.push(...hits);
          totalSkippedSecrets += skippedSecrets;
        }
        if (anySucceeded) {
          return { hits: allHits, skippedSecrets: totalSkippedSecrets, truncated: false, timedOut: anyTimedOut, cappedBuf: anyCappedBuf, backend: 'git-ls-files' };
        }
      }
    }

    return null;
  }


const tools = [
    {
      name: 'list_directory',

      friendlyName: "List Directory",

      summary: "List files and subdirectories in a folder with compact sizes.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const p = m.path || a.path || '.';
      return isDot(p) ? 'Listed Folders' : `Listed Folders: ${p}`;

      },
      category: 'File Read',
      description: 'List files and folders in a project directory in compact format (dirs/, files with short sizes). Optionally pass depth (1-4, default 1) for a recursive tree view (skips node_modules/.git/dist/etc.).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional relative folder path (defaults to project root ".").' },
          depth: { type: 'number', description: 'Optional recursion depth from 1 to 4 (default 1).' }
        }
      },
      async run({ path: p, depth }, _ctx, deps) {
        if (depth !== undefined && (!Number.isInteger(depth) || depth < 1 || depth > 4)) {
          throw new Error('depth must be an integer between 1 and 4');
        }
        const abs = deps.pathGuard.resolveInProject(p || '.');
        deps.pathGuard.assertNotSensitive(abs);
        const d = depth !== undefined ? depth : 1;
        const rel = deps.pathGuard.relOf(abs);
        let st;
        try {
          st = await fs.promises.stat(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p || '.'}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
          throw deps.fs.wrapFsErr(err, rel);
        }
        if (!st.isDirectory()) throw new Error(`Not a directory: ${rel}`);
        const extraRoots = getMountedExtraRoots(deps);
        const extraSection = (isRootPathArg(p) && extraRoots.length > 0)
          ? `\n\nMounted extra folders (use path "@<alias>" to inspect):\n` + extraRoots.map(r => `- @${r.alias} -> ${r.path} [${r.readOnly ? 'read-only' : 'read-write'}]`).join('\n')
          : '';
        const protectSecrets = deps.isProtectSecrets();
        if (d === 1) {
          let entries;
          try {
            entries = (await fs.promises.readdir(abs, { withFileTypes: true })).sort((a, b) => {
              const ad = a.isDirectory() ? 0 : 1;
              const bd = b.isDirectory() ? 0 : 1;
              return ad - bd || a.name.localeCompare(b.name);
            });
          } catch (err) {
            throw deps.fs.wrapFsErr(err, rel);
          }
          let skippedSecrets = 0;
          const visibleEntries = [];
          for (const e of entries) {
            const full = path.join(abs, e.name);
            if (protectSecrets && (isSensitiveRelPath(e.name) || deps.pathGuard.isSensitivePath(full))) {
              skippedSecrets++;
              continue;
            }
            visibleEntries.push(e);
          }
          const lines = await Promise.all(visibleEntries.map(async e => {
            if (e.isDirectory()) return `${e.name}/`;
            let size = 0;
            try { size = (await fs.promises.stat(path.join(abs, e.name))).size; } catch {}
            return `${e.name} (${formatBytesShort(size)})`;
          }));
          const secretNote = skippedSecrets > 0
            ? `\n\n[note: skipped ${skippedSecrets} protected secret ${skippedSecrets === 1 ? 'entry' : 'entries'}]`
            : '';
          return {
            text: `Directory: ${rel}\n\n${lines.join('\n') || '(empty)'}${secretNote}${extraSection}`,
            meta: { path: rel, depth: 1, count: visibleEntries.length }
          };
        }
        const lines = await deps.fs.listDirectoryTreeAsync(abs, d, undefined, {
          isSensitive: protectSecrets ? (full) => deps.pathGuard.isSensitivePath(full) : null
        });
        return {
          text: `Directory: ${rel} (depth ${d})\n\n${lines.join('\n') || '(empty)'}${extraSection}`,
          meta: { path: rel, depth: d, count: lines.length }
        };
      }
    },
    {
      name: 'search_files',

      friendlyName: "Search Files",

      summary: "Search file contents across the project with optional regex and filters.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const q = String(m.query ?? a.query ?? '').slice(0, 60);
      const p = m.path || a.path || '.';
      const scopePart = isDot(p) ? '' : ` in ${p}`;
      const cnt = m.matchCount != null ? ` (${m.matchCount} match${m.matchCount === 1 ? '' : 'es'})` : '';
      return `Searched "${q}"${scopePart}${cnt}`;

      },
      category: 'File Read',
      description: 'Search file contents across the project (uses ripgrep or git grep when available, including git submodules, with JS fallback; respects .gitignore and skips build/lock/minified/binary files and protected secrets). Results are grouped by file with per-file caps, pagination (offset), up to 15 context_lines, and optional include_symbol / expand_symbol enrichment.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, description: 'Text or regex pattern to search for.' },
          path: { type: 'string', description: 'Optional relative subdirectory or single file path to scope the search.' },
          case_insensitive: { type: 'boolean', description: 'Match without regard to letter case.' },
          regex: { type: 'boolean', description: 'Treat query as a regular expression (max 200 chars; unsafe backtracking patterns rejected).' },
          file_pattern: { type: 'string', description: 'Optional filename glob (e.g. "*.cs") or path substring filter.' },
          exclude_pattern: {
            oneOf: [
              { type: 'string', minLength: 1 },
              { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 } }
            ],
            description: 'Optional glob or path substring (or array of up to 25) to exclude from results (e.g. "*.test.js", "fixtures/**").'
          },
          context_lines: { type: 'number', description: 'Optional surrounding context lines (integer 0–15, default 0).' },
          files_only: { type: 'boolean', description: 'Return only matching file paths and match counts (mutually exclusive with expand_symbol).' },
          include_symbol: { type: 'boolean', description: 'Optional: annotate each displayed match line with its enclosing symbol name and line span via file_outline (default false).' },
          expand_symbol: { type: 'boolean', description: 'Optional: expand each displayed match to its deduplicated enclosing symbol body (N|line) within the 25 KB search budget (default false; cannot be combined with files_only: true).' },
          max_matches_per_file: { type: 'number', description: 'Optional max matches shown per file (integer 1–200; defaults to 20 when searching a directory).' },
          offset: { type: 'number', description: 'Optional number of matching files to skip for pagination (integer >= 0, default 0).' },
          all_roots: { type: 'boolean', description: 'When true and path is omitted or ".", search primary project root AND all mounted extra folders (default false).' }
        },
        required: ['query']
      },
      async run({ query, path: p, case_insensitive, regex, file_pattern, exclude_pattern, context_lines, files_only, include_symbol, expand_symbol, max_matches_per_file, offset, all_roots }, _ctx, deps) {
        if (typeof query !== 'string' || !query.length) throw new Error('query must be a non-empty string');
        if (context_lines !== undefined && (!Number.isInteger(context_lines) || context_lines < 0 || context_lines > 15)) {
          throw codedError('VALIDATION_ERROR', 'context_lines must be an integer between 0 and 15');
        }
        if (expand_symbol && files_only) {
          throw codedError('VALIDATION_ERROR', 'expand_symbol cannot be combined with files_only: true');
        }
        if (max_matches_per_file !== undefined && (!Number.isInteger(max_matches_per_file) || max_matches_per_file < 1 || max_matches_per_file > 200)) {
          throw new Error('max_matches_per_file must be an integer between 1 and 200');
        }
        if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
          throw new Error('offset must be a non-negative integer');
        }
        let searchRe = null;
        if (regex) {
          if (query.length > 200) throw new Error('Regex query too long (limit 200 chars)');
          // Guard against catastrophic backtracking (nested quantifiers / overlapping alternations under quantifiers)
          if (/\((?:[^()\\]|\\.)*[*+?]\s*\)[*+{]|\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)[*+{]/.test(query)) {
            throw new Error('Unsafe regex pattern rejected (nested quantifiers can cause catastrophic backtracking)');
          }
          try { searchRe = new RegExp(query, case_insensitive ? 'i' : ''); }
          catch (e) { throw new Error(`Invalid regex: ${e.message}`); }
        }
        const needle = case_insensitive ? query.toLowerCase() : query;
        const ctx = context_lines !== undefined ? context_lines : 0;
        let fileRe = null;
        let fileNeedle = '';
        if (file_pattern) {
          const fp = String(file_pattern);
          if (/[*?]/.test(fp)) fileRe = globToRegExp(fp);
          else fileNeedle = fp.toLowerCase();
        }
        const base = deps.pathGuard.resolveInProject(p || '.');
        deps.pathGuard.assertNotSensitive(base);
        let baseStat;
        try {
          baseStat = await fs.promises.stat(base);
        } catch (err) {
          throw deps.fs.wrapFsErr(err, p || '.');
        }
        const isDir = baseStat.isDirectory();
        const protectSecrets = deps.isProtectSecrets();
        const extraRoots = getMountedExtraRoots(deps);
        const searchingAllRoots = !!all_roots && isRootPathArg(p) && extraRoots.length > 0;
        const extraRootsHint = (!all_roots && isRootPathArg(p) && extraRoots.length > 0)
          ? formatExtraRootsNotSearchedHint(extraRoots)
          : '';
        const excludeMatchers = compileExcludePatterns(exclude_pattern);
        const MAX_MATCHES = 200;
        const MAX_SEARCH_OUTPUT_CHARS = 25000;
        const effPerFileCap = max_matches_per_file !== undefined ? max_matches_per_file : (isDir ? 20 : MAX_MATCHES);
        const effOffset = offset !== undefined ? offset : 0;
        if (isDir && !searchingAllRoots) {
          const fastResult = await tryFastSearchAsync(deps, {
            projectRoot: deps.getProjectRoot(),
            targetAbs: base,
            targetRel: deps.pathGuard.relOf(base),
            query,
            case_insensitive: !!case_insensitive,
            regex: !!regex,
            ctx,
            files_only: !!files_only,
            include_symbol: !!include_symbol,
            expand_symbol: !!expand_symbol,
            filePattern: file_pattern ? String(file_pattern) : '',
            fileRe,
            fileNeedle,
            excludeMatchers,
            searchRe,
            needle,
            protectSecrets,
            maxMatches: MAX_MATCHES,
            maxMatchesPerFile: effPerFileCap,
            offset: effOffset,
            maxOutputChars: MAX_SEARCH_OUTPUT_CHARS,
            extraNote: extraRootsHint
          });
          if (fastResult) return fastResult;
        }
        if (isDir && searchingAllRoots) {
          const rootTargets = [{ targetAbs: base, targetRel: deps.pathGuard.relOf(base) }];
          for (const er of extraRoots) {
            if (!er || !er.alias || !er.path) continue;
            try {
              const rawStat = await fs.promises.stat(er.path);
              if (!rawStat.isDirectory()) continue;
              const erAbs = deps.pathGuard.resolveInProject('@' + er.alias);
              const erStat = await fs.promises.stat(erAbs);
              if (!erStat.isDirectory()) continue;
              rootTargets.push({ targetAbs: erAbs, targetRel: deps.pathGuard.relOf(erAbs) });
            } catch {}
          }
          const rootResults = await Promise.all(rootTargets.map(async (rt) => {
            const fast = await collectFastSearchRootAsync(deps, {
              projectRoot: deps.getProjectRoot(),
              targetAbs: rt.targetAbs,
              targetRel: rt.targetRel,
              query,
              case_insensitive: !!case_insensitive,
              regex: !!regex,
              ctx,
              files_only: !!files_only,
              filePattern: file_pattern ? String(file_pattern) : '',
              fileRe,
              fileNeedle,
              excludeMatchers,
              searchRe,
              needle,
              protectSecrets
            });
            if (fast) return fast;
            return { fallbackAbs: rt.targetAbs };
          }));
          if (rootResults.some(r => !r.fallbackAbs)) {
            const mergedMap = new Map();
            let totalSkippedSecrets = 0;
            let anyTimedOut = false;
            let anyCappedBuf = false;
            let anyTruncated = false;
            const backendsUsed = new Set();
            const deadline = Date.now() + 10000;
            for (const rr of rootResults) {
              if (!rr.fallbackAbs) {
                backendsUsed.add(rr.backend);
                totalSkippedSecrets += rr.skippedSecretCount;
                if (rr.timedOut) anyTimedOut = true;
                if (rr.cappedBuf) anyCappedBuf = true;
                for (const [rel, entry] of rr.fileMap.entries()) {
                  if (!mergedMap.has(rel)) mergedMap.set(rel, entry);
                }
              } else {
                backendsUsed.add('js');
                const walk = await deps.fs.walkFiles(rr.fallbackAbs);
                if (walk.truncated) anyTruncated = true;
                for (const f of walk.files) {
                  if (Date.now() > deadline) { anyTimedOut = true; break; }
                  const rel = deps.pathGuard.relOf(f);
                  if (mergedMap.has(rel)) continue;
                  if (protectSecrets && (isSensitiveRelPath(rel) || deps.pathGuard.isSensitivePath(f))) {
                    totalSkippedSecrets++;
                    continue;
                  }
                  if (isNoisySearchFile(rel) || matchesExcludePatterns(rel, excludeMatchers)) continue;
                  if (fileRe || fileNeedle) {
                    const name = path.basename(f);
                    const ok = fileRe ? (fileRe.test(rel) || fileRe.test(name)) : rel.toLowerCase().includes(fileNeedle);
                    if (!ok) continue;
                  }
                  let text;
                  try { text = await readTextFileAsync(f, 2 * 1024 * 1024); } catch { continue; }
                  const quickHit = searchRe
                    ? searchRe.test(text)
                    : (case_insensitive ? text.toLowerCase().includes(needle) : text.includes(needle));
                  if (!quickHit) continue;
                  const lines = text.replace(/\r\n/g, '\n').split('\n');
                  const matchedIdx = [];
                  for (let i = 0; i < lines.length; i++) {
                    if (searchRe && lines[i].length > 10000) continue;
                    const lineHit = searchRe
                      ? searchRe.test(lines[i])
                      : (case_insensitive ? lines[i].toLowerCase().includes(needle) : lines[i].includes(needle));
                    if (lineHit) matchedIdx.push(i);
                  }
                  if (!matchedIdx.length) continue;
                  const matchSet = new Set(matchedIdx);
                  const rows = [];
                  if (ctx === 0) {
                    for (const i of matchedIdx) rows.push({ lineNum: i + 1, text: lines[i], isMatch: true });
                  } else {
                    const visible = new Set();
                    for (const i of matchedIdx) {
                      for (let j = Math.max(0, i - ctx); j <= Math.min(lines.length - 1, i + ctx); j++) visible.add(j);
                    }
                    for (const i of [...visible].sort((a, b) => a - b)) {
                      rows.push({ lineNum: i + 1, text: lines[i], isMatch: matchSet.has(i) });
                    }
                  }
                  mergedMap.set(rel, { abs: f, rawText: text, matchCount: matchedIdx.length, rows });
                }
              }
            }
            const backendName = backendsUsed.size === 1 ? [...backendsUsed][0] : 'mixed';
            return await formatSearchFileGroupsAsync(deps, mergedMap, {
              query,
              targetRel: deps.pathGuard.relOf(base),
              ctx,
              files_only: !!files_only,
              include_symbol: !!include_symbol,
              expand_symbol: !!expand_symbol,
              maxMatches: MAX_MATCHES,
              maxMatchesPerFile: effPerFileCap,
              offset: effOffset,
              maxOutputChars: MAX_SEARCH_OUTPUT_CHARS,
              skippedSecretCount: totalSkippedSecrets,
              timedOut: anyTimedOut,
              cappedBuf: anyCappedBuf,
              truncated: anyTruncated,
              backendName,
              extraNote: extraRootsHint,
              allRoots: true
            });
          }
        }
        let files = [];
        let truncated = false;
        if (searchingAllRoots) {
          const seenFiles = new Set();
          const pushUnique = (list) => {
            for (const f of list) {
              const key = process.platform === 'win32' ? f.toLowerCase() : f;
              if (!seenFiles.has(key)) {
                seenFiles.add(key);
                files.push(f);
              }
            }
          };
          const primaryWalk = await deps.fs.walkFiles(base);
          pushUnique(primaryWalk.files);
          if (primaryWalk.truncated) truncated = true;
          for (const er of extraRoots) {
            if (!er || !er.alias || !er.path) continue;
            let erAbs;
            try {
              const rawStat = await fs.promises.stat(er.path);
              if (!rawStat.isDirectory()) continue;
              erAbs = deps.pathGuard.resolveInProject('@' + er.alias);
              const erStat = await fs.promises.stat(erAbs);
              if (!erStat.isDirectory()) continue;
            } catch {
              continue;
            }
            const erWalk = await deps.fs.walkFiles(erAbs);
            pushUnique(erWalk.files);
            if (erWalk.truncated) truncated = true;
          }
        } else {
          const walkRes = isDir ? await deps.fs.walkFiles(base) : { files: [base], truncated: false };
          files = walkRes.files;
          truncated = walkRes.truncated;
        }
        const jsFileMap = new Map();
        let skippedSecrets = 0;
        const SEARCH_DEADLINE_MS = Date.now() + 10000;
        let timedOut = false;
        for (const f of files) {
          if (Date.now() > SEARCH_DEADLINE_MS) { timedOut = true; break; }
          const rel = deps.pathGuard.relOf(f);
          if (protectSecrets && (isSensitiveRelPath(rel) || deps.pathGuard.isSensitivePath(f))) {
            skippedSecrets++;
            continue;
          }
          if (isDir && (isNoisySearchFile(rel) || matchesExcludePatterns(rel, excludeMatchers))) continue;
          if (fileRe || fileNeedle) {
            const name = path.basename(f);
            const ok = fileRe ? (fileRe.test(rel) || fileRe.test(name)) : rel.toLowerCase().includes(fileNeedle);
            if (!ok) continue;
          }
          let text;
          try { text = await readTextFileAsync(f, 2 * 1024 * 1024); } catch { continue; }
          const quickHit = searchRe
            ? searchRe.test(text)
            : (case_insensitive ? text.toLowerCase().includes(needle) : text.includes(needle));
          if (!quickHit) continue;
          const lines = text.replace(/\r\n/g, '\n').split('\n');
          const matchedIdx = [];
          for (let i = 0; i < lines.length; i++) {
            if (searchRe && lines[i].length > 10000) continue;
            const lineHit = searchRe
              ? searchRe.test(lines[i])
              : (case_insensitive ? lines[i].toLowerCase().includes(needle) : lines[i].includes(needle));
            if (lineHit) matchedIdx.push(i);
          }
          if (!matchedIdx.length) continue;
          const matchSet = new Set(matchedIdx);
          const rows = [];
          if (ctx === 0) {
            for (const i of matchedIdx) rows.push({ lineNum: i + 1, text: lines[i], isMatch: true });
          } else {
            const visible = new Set();
            for (const i of matchedIdx) {
              for (let j = Math.max(0, i - ctx); j <= Math.min(lines.length - 1, i + ctx); j++) visible.add(j);
            }
            for (const i of [...visible].sort((a, b) => a - b)) {
              rows.push({ lineNum: i + 1, text: lines[i], isMatch: matchSet.has(i) });
            }
          }
          jsFileMap.set(rel, { abs: f, rawText: text, matchCount: matchedIdx.length, rows });
        }

        return await formatSearchFileGroupsAsync(deps, jsFileMap, {
          query,
          targetRel: deps.pathGuard.relOf(base),
          ctx,
          files_only: !!files_only,
          include_symbol: !!include_symbol,
          expand_symbol: !!expand_symbol,
          maxMatches: MAX_MATCHES,
          maxMatchesPerFile: effPerFileCap,
          offset: effOffset,
          maxOutputChars: MAX_SEARCH_OUTPUT_CHARS,
          skippedSecretCount: skippedSecrets,
          timedOut,
          cappedBuf: false,
          truncated,
          backendName: 'js',
          extraNote: extraRootsHint,
          allRoots: searchingAllRoots
        });
      }
    },
    {
      name: 'find_files',

      friendlyName: "Find Files by Name",

      summary: "Find files by filename or wildcard path pattern.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const pat = String(m.pattern ?? a.pattern ?? '').slice(0, 60);
      const cnt = m.matchCount != null ? ` (${m.matchCount} match${m.matchCount === 1 ? '' : 'es'})` : '';
      return pat ? `Found Files: ${pat}${cnt}` : `Found Files${cnt}`;

      },
      category: 'File Read',
      description: 'Find files by name or path (unlike search_files, which searches contents; uses ripgrep or git ls-files when available with JS fallback). Supports * and ? wildcards (case-insensitive) and exclude_pattern.',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', minLength: 1, description: 'Filename glob (e.g. "*.test.js") or case-insensitive path substring.' },
          path: { type: 'string', description: 'Optional relative subdirectory to search within (defaults to ".").' },
          exclude_pattern: {
            oneOf: [
              { type: 'string', minLength: 1 },
              { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 } }
            ],
            description: 'Optional glob or path substring (or array of up to 25) to exclude from results (e.g. "*.test.js", "fixtures/**").'
          },
          limit: { type: 'number', description: 'Optional max results to return (integer 1–500, default 200).' },
          all_roots: { type: 'boolean', description: 'When true and path is omitted or ".", search primary project root AND all mounted extra folders (default false).' }
        },
        required: ['pattern']
      },
      async run({ pattern, path: p, exclude_pattern, limit, all_roots }, _ctx, deps) {
        if (!String(pattern).trim()) throw new Error('pattern must be a non-empty string');
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
          throw new Error('limit must be an integer between 1 and 500');
        }
        const base = deps.pathGuard.resolveInProject(p || '.');
        deps.pathGuard.assertNotSensitive(base);
        let st;
        try {
          st = await fs.promises.stat(base);
        } catch (err) {
          throw deps.fs.wrapFsErr(err, p || '.');
        }
        const isDir = st.isDirectory();
        const extraRoots = getMountedExtraRoots(deps);
        const searchingAllRoots = !!all_roots && isRootPathArg(p) && extraRoots.length > 0;
        const extraRootsHint = (!all_roots && isRootPathArg(p) && extraRoots.length > 0)
          ? formatExtraRootsNotSearchedHint(extraRoots)
          : '';
        const cap = limit !== undefined ? limit : 200;
        const wildcard = /[*?]/.test(String(pattern));
        const re = wildcard ? globToRegExp(pattern) : null;
        const needle = String(pattern).toLowerCase();
        const excludeMatchers = compileExcludePatterns(exclude_pattern);
        const protectSecrets = deps.isProtectSecrets();

        if (isDir) {
          const rootTargets = [{ targetAbs: base, targetRel: deps.pathGuard.relOf(base) }];
          if (searchingAllRoots) {
            for (const er of extraRoots) {
              if (!er || !er.alias || !er.path) continue;
              try {
                const rawStat = await fs.promises.stat(er.path);
                if (!rawStat.isDirectory()) continue;
                const erAbs = deps.pathGuard.resolveInProject('@' + er.alias);
                const erStat = await fs.promises.stat(erAbs);
                if (!erStat.isDirectory()) continue;
                rootTargets.push({ targetAbs: erAbs, targetRel: deps.pathGuard.relOf(erAbs) });
              } catch {}
            }
          }
          const rootResults = await Promise.all(rootTargets.map(async (rt) => {
            const fast = await collectFastFindFilesRootAsync(deps, {
              projectRoot: deps.getProjectRoot(),
              targetAbs: rt.targetAbs,
              targetRel: rt.targetRel,
              re,
              needle,
              excludeMatchers,
              protectSecrets
            });
            if (fast) return fast;
            const walk = await deps.fs.walkFiles(rt.targetAbs);
            const hits = [];
            let skippedSecrets = 0;
            for (const f of walk.files) {
              const rel = deps.pathGuard.relOf(f);
              if (protectSecrets && (isSensitiveRelPath(rel) || deps.pathGuard.isSensitivePath(f))) {
                skippedSecrets++;
                continue;
              }
              if (matchesExcludePatterns(rel, excludeMatchers)) continue;
              const name = path.basename(f);
              const matched = re ? re.test(rel) || re.test(name) : rel.toLowerCase().includes(needle);
              if (matched) hits.push(rel);
            }
            return { hits, skippedSecrets, truncated: walk.truncated, timedOut: false, cappedBuf: false, backend: 'js' };
          }));
          const hits = [];
          const seenHits = new Set();
          let skippedSecrets = 0;
          let truncated = false;
          let timedOut = false;
          let cappedBuf = false;
          const backends = new Set();
          for (const rr of rootResults) {
            backends.add(rr.backend);
            skippedSecrets += rr.skippedSecrets;
            if (rr.truncated) truncated = true;
            if (rr.timedOut) timedOut = true;
            if (rr.cappedBuf) cappedBuf = true;
            for (const h of rr.hits) {
              if (hits.length >= cap) break;
              const key = process.platform === 'win32' ? h.toLowerCase() : h;
              if (!seenHits.has(key)) {
                seenHits.add(key);
                hits.push(h);
              }
            }
          }
          const backendName = backends.size === 1 ? [...backends][0] : 'mixed';
          const notes = [];
          if (skippedSecrets > 0) notes.push(`skipped ${skippedSecrets} protected secret file${skippedSecrets === 1 ? '' : 's'}`);
          if (truncated) notes.push(`scan reached ${MAX_WALK_FILES}-file / depth-${MAX_WALK_DEPTH} limit; results may be incomplete`);
          if (cappedBuf) notes.push('file list output buffer capped — pass path or a narrower pattern');
          if (timedOut) notes.push('file search timed out; results may be incomplete');
          if (extraRootsHint) notes.push(extraRootsHint);
          const note = notes.length ? `\n\n[note: ${notes.join('; ')}]` : '';
          return {
            text: (hits.length ? `${hits.length} match(es):\n` + hits.join('\n') : 'No matches.') + note,
            meta: { pattern, path: deps.pathGuard.relOf(base), matchCount: hits.length, matches: hits.slice(0, 200), truncated: !!truncated, backend: backendName, ...(searchingAllRoots ? { allRoots: true } : {}) }
          };
        }

        const rel = deps.pathGuard.relOf(base);
        let skippedSecrets = 0;
        const hits = [];
        if (protectSecrets && (isSensitiveRelPath(rel) || deps.pathGuard.isSensitivePath(base))) {
          skippedSecrets++;
        } else if (!matchesExcludePatterns(rel, excludeMatchers)) {
          const name = path.basename(base);
          const matched = re ? re.test(rel) || re.test(name) : rel.toLowerCase().includes(needle);
          if (matched) hits.push(rel);
        }
        const notes = [];
        if (skippedSecrets > 0) notes.push(`skipped ${skippedSecrets} protected secret file${skippedSecrets === 1 ? '' : 's'}`);
        if (extraRootsHint) notes.push(extraRootsHint);
        const note = notes.length ? `\n\n[note: ${notes.join('; ')}]` : '';
        return {
          text: (hits.length ? `${hits.length} match(es):\n` + hits.join('\n') : 'No matches.') + note,
          meta: { pattern, path: rel, matchCount: hits.length, matches: hits.slice(0, 200), truncated: false, backend: 'js', ...(searchingAllRoots ? { allRoots: true } : {}) }
        };
      }
    },
    {
      name: 'project_summary',

      friendlyName: "Project Summary",

      summary: "Get a one-shot overview: project path, file counts, manifests, tree, and git status.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const p = m.path || a.path || '.';
      return isDot(p) ? 'Checked project summary' : `Checked project summary: ${p}`;

      },
      category: 'File Read',
      description: 'Get a one-shot overview of the project (or a specific subdirectory / @alias root): workspace path, file count, detected manifests, package.json script commands, configured allowlisted presets, 2-level directory tree, common file types, and git status.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional relative subdirectory or mounted @alias root to summarize (defaults to project root ".").' }
        },
        additionalProperties: false
      },
      async run({ path: p } = {}, _ctx, deps) {
        const targetAbs = deps.pathGuard.resolveInProject(p || '.');
        deps.pathGuard.assertNotSensitive(targetAbs);
        const rel = deps.pathGuard.relOf(targetAbs);
        let targetStat;
        try {
          targetStat = await fs.promises.stat(targetAbs);
        } catch (err) {
          throw deps.fs.wrapFsErr(err, p || '.');
        }
        if (!targetStat.isDirectory()) {
          throw codedError('VALIDATION_ERROR', `Not a directory: ${rel}`);
        }
        const { files: rawFiles, truncated } = await deps.fs.walkFiles(targetAbs);
        const protectSecrets = deps.isProtectSecrets();
        const files = protectSecrets
          ? rawFiles.filter(f => !(isSensitiveRelPath(deps.pathGuard.relOf(f)) || deps.pathGuard.isSensitivePath(f)))
          : rawFiles;
        const extCounts = {};
        for (const f of files) {
          const ext = path.extname(f).toLowerCase() || '(none)';
          extCounts[ext] = (extCounts[ext] || 0) + 1;
        }
        const exts = Object.entries(extCounts).sort((a, b) => b[1] - a[1]).slice(0, 12)
          .map(([e, n]) => `${e}: ${n}`).join(', ') || '(none)';
        const treeLines = await deps.fs.listDirectoryTreeAsync(targetAbs, 2, 80, {
          isSensitive: protectSecrets ? (full) => deps.pathGuard.isSensitivePath(full) : null
        });
        const manifests = await deps.fs.detectProjectManifestsAsync(targetAbs);
        const git = await deps.runner.runGit(['status', '--short', '--branch'], 30000, targetAbs);
        const extraRoots = getMountedExtraRoots(deps);
        const sections = [
          isRootPathArg(p) ? `Project: ${targetAbs}` : `Project: ${targetAbs} (scope: ${rel})`
        ];
        if (isRootPathArg(p) && extraRoots.length > 0) {
          sections.push(`Mounted extra folders:\n${extraRoots.map(r => `- @${r.alias}: ${r.path} (${r.readOnly ? 'read-only' : 'read-write'})`).join('\n')}`);
        }
        sections.push(`Files (recursive; respects .gitignore & skips build/vendor dirs): ${files.length}${truncated ? ' (capped)' : ''}`);
        sections.push(`Common file types: ${exts}`);
        if (manifests.length) sections.push(`Detected stack / manifests:\n${manifests.map(m => '- ' + m).join('\n')}`);

        // Inline package.json script commands (up to 15, redacted)
        try {
          const pkg = JSON.parse(await fs.promises.readFile(path.join(targetAbs, 'package.json'), 'utf8'));
          if (pkg && pkg.scripts && typeof pkg.scripts === 'object') {
            const scriptEntries = Object.entries(pkg.scripts).filter(([, cmd]) => typeof cmd === 'string');
            if (scriptEntries.length > 0) {
              const shown = scriptEntries.slice(0, 15).map(([k, cmd]) => {
                const safeCmd = deps.redactSecrets(cmd.replace(/\s+/g, ' ').trim());
                return `- ${k}: ${safeCmd.length > 120 ? safePrefix(safeCmd, 117) + '...' : safeCmd}`;
              });
              if (scriptEntries.length > 15) shown.push(`- (+${scriptEntries.length - 15} more scripts)`);
              sections.push(`Scripts (package.json):\n${shown.join('\n')}`);
            }
          }
        } catch {}

        // Inline visible allowlisted presets (respecting Read-Only Mode)
        try {
          const rawPresets = typeof deps.loadPresets === 'function' ? (deps.loadPresets() || {}) : {};
          const effReadOnly = typeof deps.getEffectivePolicy === 'function' ? deps.getEffectivePolicy().effReadOnly : !!deps.isReadOnly();
          const presetLines = [];
          for (const [name, raw] of Object.entries(rawPresets)) {
            const spec = normalizePresetSpec(raw);
            if (!spec.argv.length) continue;
            if (effReadOnly && !spec.readOnly) continue;
            const tags = [];
            if (spec.readOnly) tags.push('read-only');
            if (spec.cwd) tags.push(`cwd: ${spec.cwd}`);
            const tagStr = tags.length ? ` [${tags.join(', ')}]` : '';
            const descStr = spec.description ? ` — ${spec.description.slice(0, 80)}` : '';
            presetLines.push(`- ${name}${tagStr}${descStr}`);
          }
          if (presetLines.length > 0) {
            sections.push(`Allowlisted presets (run_preset):\n${presetLines.slice(0, 20).join('\n')}${presetLines.length > 20 ? `\n- (+${presetLines.length - 20} more)` : ''}`);
          }
        } catch {}

        sections.push(`Git:\n${git.output.split('\n').slice(0, 20).join('\n') || '(not a git repo / clean)'}`);
        sections.push(`Tree (depth 2, max 80 entries):\n${treeLines.join('\n') || '(empty)'}`);
        return {
          text: sections.join('\n\n'),
          meta: { path: rel, fileCount: files.length, truncated, extraRoots: extraRoots.length }
        };
      }
    },
];

module.exports = {
  tools,
  execSearchProcess,
  findGitRepoRootAsync,
  discoverSubmoduleRootsAsync,
  tryFastSearchAsync,
  compileExcludePatterns,
  discoverMatchingFilesAsync
};
