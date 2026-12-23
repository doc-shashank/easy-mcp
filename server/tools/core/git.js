'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { isSensitiveRelPath, buildSafeChildEnv, codedError } = require('../../security');
const { LOCKFILE_EXCLUDES } = require('../shared/fs-helpers');
const { safePrefix } = require('../shared/output');

function runGit(deps, gitArgs, timeoutMs = 30000, cwd = deps.getProjectRoot()) {
  const safeArgs = ['--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', ...gitArgs];
  const env = buildSafeChildEnv();
  const projectRoot = deps.getProjectRoot();
  if (!deps.isSkipJail()) {
    const owning = typeof deps.pathGuard.rootOf === 'function' ? deps.pathGuard.rootOf(cwd) : null;
    const ceilingRoot = owning ? owning.canonicalPath : deps.pathGuard.realpathOrAncestor(projectRoot);
    env.GIT_CEILING_DIRECTORIES = path.dirname(ceilingRoot);
  }
  return new Promise((resolve) => {
    execFile('git', safeArgs, { cwd, shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, env }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return resolve({ exitCode: -1, output: 'git not found on this machine', stdout: '' });
      resolve({
        exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        output: ((stdout || '') + (stderr || '')).trim(),
        stdout: stdout || ''
      });
    });
  });
}

/**
 * Parses `git ... --name-status -z` output and returns any unique touched
 * file paths (including rename/copy source and destination) matching Secret Guard.
 */
function findSensitiveGitPaths(nameStatusOutput) {
  const tokens = String(nameStatusOutput || '').split('\0');
  const sensitive = new Set();
  for (let i = 0; i < tokens.length; i++) {
    let tok = tokens[i];
    if (!tok) continue;
    if (tok.includes('\n')) tok = tok.split(/\r?\n/).pop();
    tok = tok.trim();
    if (!tok) continue;
    if (/^[RC]\d*$/.test(tok)) {
      const p1 = tokens[++i] || '';
      const p2 = tokens[++i] || '';
      if ((p1 && isSensitiveRelPath(p1)) || (p2 && isSensitiveRelPath(p2))) {
        if (p1) sensitive.add(p1);
        if (p2) sensitive.add(p2);
      }
    } else if (/^[MADTUX]\d*$/.test(tok)) {
      const p = tokens[++i] || '';
      if (p && isSensitiveRelPath(p)) sensitive.add(p);
    }
  }
  return [...sensitive];
}

function unquoteGitPath(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  return raw.slice(1, -1).replace(/\\(.)/g, '$1');
}

function parseDiffGitPaths(headerLine) {
  const rest = headerLine.slice('diff --git '.length);
  const quoted = rest.match(/^"a\/((?:[^"\\]|\\.)+)"\s+"b\/((?:[^"\\]|\\.)+)"$/);
  if (quoted) {
    return [unquoteGitPath('"' + quoted[1] + '"'), unquoteGitPath('"' + quoted[2] + '"')];
  }
  const plain = rest.match(/^a\/(.+?)\s+b\/(.+)$/);
  if (plain) return [plain[1], plain[2]];
  return [];
}

/**
 * Defense-in-depth redactor that removes any `diff --git` patch section touching
 * a Secret-Guard-protected file path.
 */
function redactSensitiveDiffOutput(diffText, extraPaths = []) {
  const extraSet = new Set(extraPaths);
  const lines = String(diffText || '').split('\n');
  const out = [];
  let skipping = false;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const paths = parseDiffGitPaths(line);
      skipping = paths.some(p => extraSet.has(p) || isSensitiveRelPath(p));
    }
    if (!skipping) out.push(line);
  }
  return out.join('\n').trim();
}

function extractRevPathSpec(rev) {
  const s = String(rev || '');
  const stageMatch = s.match(/^:[0-3]:(.*)$/);
  if (stageMatch) return { hasExplicitPath: true, rawPath: stageMatch[1] };
  // `:/msg` is git commit-message search syntax, not `<rev>:<path>`
  if (s.startsWith(':/')) return { hasExplicitPath: false, rawPath: '' };
  const colonIdx = s.indexOf(':');
  if (colonIdx >= 0) {
    return { hasExplicitPath: true, rawPath: s.slice(colonIdx + 1) };
  }
  return { hasExplicitPath: false, rawPath: '' };
}

const tools = [
    {
      name: 'git',

      friendlyName: "Git",

      summary: "Run read-only git operations (status, diff, log, show, blame, branches).",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const act = m.action || a.action || '';
      if (act === 'status') return 'Checked Git status';
      if (act === 'branches') return 'Listed Git branches';
      if (act === 'diff') {
        const p = m.path || a.path || '';
        const base = m.base || a.base || '';
        const ref = m.ref || a.ref || '';
        const range = base && ref ? `${base}..${ref}` : (base || ref);
        const flags = [range, ((m.staged ?? a.staged) ? 'staged' : ''), ((m.stat_only ?? a.stat_only) ? 'stat' : '')].filter(Boolean);
        return `Checked Git diff${!isDot(p) && p ? ': ' + fileNameOf(p) : ''}${flags.length ? ` (${flags.join(', ')})` : ''}`;
      }
      if (act === 'log') {
        const p = m.path || a.path || '';
        const lim = m.limit ?? a.limit ?? 20;
        const filt = [((m.grep || a.grep) ? `grep: "${String(m.grep || a.grep).slice(0, 30)}"` : ''), ((m.search || a.search) ? `-S "${String(m.search || a.search).slice(0, 30)}"` : '')].filter(Boolean).join(', ');
        return `Checked Git log for last ${lim} entries${!isDot(p) && p ? ' (' + fileNameOf(p) + ')' : ''}${filt ? ` [${filt}]` : ''}`;
      }
      if (act === 'blame') {
        const p = m.path || a.path || '';
        const s = m.startLine ?? a.start_line;
        const e = m.endLine ?? a.end_line;
        const span = s != null ? ` #${s}${e != null ? '-' + e : ''}` : '';
        return `Checked Git blame${!isDot(p) && p ? ': ' + fileNameOf(p) : ''}${span}`;
      }
      if (act === 'show') {
        const cnt = m.commitCount != null ? Number(m.commitCount) : 1;
        return `Checked recent git commits : ${cnt} ${cnt === 1 ? 'entry' : 'entries'}`;
      }
      return `Git${act ? ': ' + act : ''}`;

      },
      category: 'Git',
      description: 'Run read-only git inspection in the project folder or a nested submodule (via repo_path). action: "status", "diff" (optional base, ref, path, staged, stat_only; capped at 25 KB), "log" (optional limit 1-100, path, grep, search), "show" (optional ref, patch; capped at 25 KB), "blame" (path, optional start_line, end_line, ref; capped at 25 KB), or "branches".',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'diff', 'log', 'show', 'blame', 'branches'], description: 'Git subcommand: status, diff, log, show, blame, or branches.' },
          repo_path: { type: 'string', description: 'Optional relative path to a git submodule or nested repository inside the project folder (defaults to project root).' },
          path: { type: 'string', description: 'Optional relative file or folder path filter (for diff and log; required for blame; relative to repo_path when repo_path is set).' },
          staged: { type: 'boolean', description: 'Show staged (--cached) changes (for action="diff"; cannot be combined with base/ref).' },
          stat_only: { type: 'boolean', description: 'Show compact --stat summary instead of full patch (for action="diff").' },
          base: { type: 'string', description: 'Optional base commit, branch, or range (e.g. "main" or "main...HEAD") for action="diff". When combined with ref, diffs base against ref.' },
          limit: { type: 'number', description: 'Number of commits to return, 1–100, default 20 (for action="log").' },
          grep: { type: 'string', description: 'Optional commit-message filter (--grep, case-insensitive) for action="log".' },
          search: { type: 'string', description: 'Optional pickaxe string filter (-S) matching commits that added/removed this text (for action="log").' },
          ref: { type: 'string', description: 'Commit hash, branch, tag, or rev spec (defaults to HEAD for action="show"; optional target ref or range for action="diff"; optional commit ref for action="blame").' },
          patch: { type: 'boolean', description: 'Include full commit patch in addition to diffstat (for action="show").' },
          start_line: { type: 'number', description: 'Optional 1-based starting line number for action="blame" (-L).' },
          end_line: { type: 'number', description: 'Optional 1-based ending line number for action="blame" (-L; must be >= start_line).' }
        },
        required: ['action']
      },
      async run({ action, repo_path, path: p, staged, stat_only, base, limit, grep, search, ref, patch, start_line, end_line }, _ctx, deps) {
        let repoAbs = deps.getProjectRoot();
        let repoRel = '.';
        if (repo_path !== undefined && String(repo_path).trim()) {
          repoAbs = deps.pathGuard.resolveInProject(repo_path);
          let st;
          try {
            st = await fs.promises.stat(repoAbs);
          } catch (err) {
            throw deps.fs.wrapFsErr(err, repo_path);
          }
          if (!st.isDirectory()) throw new Error(`repo_path is not a directory: ${repo_path}`);
          repoRel = deps.pathGuard.relOf(repoAbs);
        }
        const repoCanon = deps.pathGuard.realpathOrAncestor(repoAbs);
        const resolveRepoFilterPath = (rawP) => {
          if (String(rawP).includes('\0')) throw new Error('Invalid path');
          const cand = path.isAbsolute(String(rawP))
            ? deps.pathGuard.resolveInProject(rawP)
            : deps.pathGuard.resolveInProject(path.join(repoAbs, String(rawP)));
          const relRepo = path.relative(repoCanon, cand).split(path.sep).join('/');
          if (relRepo === '..' || relRepo.startsWith('../') || path.isAbsolute(relRepo) || relRepo.startsWith(':')) {
            throw new Error(`Path escapes repository "${repoRel}": ${rawP}`);
          }
          return { abs: cand, relRepo: (relRepo === '' || relRepo === '.') ? '.' : relRepo, relProj: deps.pathGuard.relOf(cand) };
        };

        const validateGitRef = (raw, fieldName = 'ref') => {
          const s = String(raw ?? '').trim();
          if (!s || s.startsWith('-') || s.includes('\0') || /[\r\n]/.test(s)) {
            throw codedError('VALIDATION_ERROR', `Invalid git ${fieldName}`);
          }
          return s;
        };

        if (action === 'status') {
          const res = await runGit(deps, ['status', '--short', '--branch'], 30000, repoAbs);
          if (res.exitCode !== 0) throw new Error(res.output || 'git status failed');
          return { text: res.output || '(clean)', meta: { action: 'status', repoPath: repoRel } };
        }
        if (action === 'branches') {
          const res = await runGit(deps, ['branch', '-a', '--no-color'], 30000, repoAbs);
          if (res.exitCode !== 0) throw new Error(res.output || 'git branch failed');
          return { text: res.output || '(no branches)', meta: { action: 'branches', repoPath: repoRel } };
        }
        if (action === 'diff') {
          const cleanBase = (base !== undefined && String(base).trim()) ? validateGitRef(base, 'base') : '';
          const cleanRef = (ref !== undefined && String(ref).trim()) ? validateGitRef(ref, 'ref') : '';
          if (staged && (cleanBase || cleanRef)) {
            throw codedError('VALIDATION_ERROR', 'staged cannot be combined with base or ref');
          }
          const diffRefArgs = [];
          if (cleanBase && cleanRef) diffRefArgs.push(cleanBase, cleanRef);
          else if (cleanBase) diffRefArgs.push(cleanBase);
          else if (cleanRef) diffRefArgs.push(cleanRef);

          const resolvedP = p ? resolveRepoFilterPath(p) : null;
          const rel = resolvedP ? resolvedP.relRepo : '';
          if (resolvedP) {
            deps.pathGuard.assertNotSensitive(resolvedP.abs);
            if (deps.isProtectSecrets() && (isSensitiveRelPath(resolvedP.relRepo) || isSensitiveRelPath(resolvedP.relProj))) {
              throw codedError('SECRET_GUARD', `Access to sensitive file "${resolvedP.relProj}" is blocked by Secret Guard. Ask the user to disable "Protect Secrets" in the Easy MCP dashboard if needed.`);
            }
          }
          const gargs = ['diff', '--no-ext-diff', '--no-textconv'];
          if (staged) gargs.push('--cached');
          if (stat_only) gargs.push('--stat');
          gargs.push(...diffRefArgs);

          let sensitivePaths = [];
          if (deps.isProtectSecrets()) {
            const scanArgs = ['diff', '--name-status', '-z'];
            if (staged) scanArgs.push('--cached');
            scanArgs.push(...diffRefArgs, '--', '.');
            const scanRes = await runGit(deps, scanArgs, 30000, repoAbs);
            if (scanRes.exitCode === 0) {
              sensitivePaths = findSensitiveGitPaths(scanRes.stdout);
            }
          }

          const secretExcludes = sensitivePaths.map(sp => `:(literal,exclude)${sp}`);
          if (rel) {
            gargs.push('--', rel, ...secretExcludes);
          } else {
            gargs.push('--', '.', ...LOCKFILE_EXCLUDES, ...secretExcludes);
          }

          const diffRes = await runGit(deps, gargs, 30000, repoAbs);
          if (diffRes.exitCode !== 0) throw new Error(diffRes.output || 'git diff failed');
          let out = diffRes.output;
          if (deps.isProtectSecrets()) {
            out = redactSensitiveDiffOutput(out, sensitivePaths);
          }
          if (!out) out = '(no diff)';
          const secretNote = sensitivePaths.length > 0
            ? `\n\n[note: omitted ${sensitivePaths.length} protected secret file(s)]`
            : '';
          const truncNote = '\n\n[output truncated at 25,000 chars — pass path or stat_only:true to narrow down]';
          if (out.length + secretNote.length > 25000) {
            out = safePrefix(out, Math.max(0, 25000 - secretNote.length - truncNote.length)) + secretNote + truncNote;
          } else {
            out = out + secretNote;
          }
          return {
            text: out,
            meta: {
              action: 'diff',
              repoPath: repoRel,
              path: rel || '',
              staged: !!staged,
              stat_only: !!stat_only,
              ...(cleanBase ? { base: cleanBase } : {}),
              ...(cleanRef ? { ref: cleanRef } : {})
            }
          };
        }
        if (action === 'log') {
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
            throw new Error('limit must be an integer between 1 and 100');
          }
          let cleanGrep = '';
          if (grep !== undefined && String(grep).trim()) {
            const g = String(grep);
            if (/[\r\n\0]/.test(g) || g.length > 200) throw codedError('VALIDATION_ERROR', 'grep must be a single-line string <= 200 chars');
            cleanGrep = g.trim();
          }
          let cleanSearch = '';
          if (search !== undefined && String(search).length > 0) {
            const s = String(search);
            if (/[\r\n\0]/.test(s) || s.length > 200) throw codedError('VALIDATION_ERROR', 'search must be a single-line string <= 200 chars');
            cleanSearch = s;
          }
          const n = limit !== undefined ? limit : 20;
          const gargs = ['log', '--oneline', '--decorate', '-n', String(n)];
          if (cleanGrep) gargs.push('--regexp-ignore-case', `--grep=${cleanGrep}`);
          if (cleanSearch) gargs.push('-S', cleanSearch);
          const resolvedP = p ? resolveRepoFilterPath(p) : null;
          const rel = resolvedP ? resolvedP.relRepo : '';
          if (resolvedP && cleanSearch) {
            deps.pathGuard.assertNotSensitive(resolvedP.abs);
            if (deps.isProtectSecrets() && (isSensitiveRelPath(resolvedP.relRepo) || isSensitiveRelPath(resolvedP.relProj))) {
              throw codedError('SECRET_GUARD', `Access to sensitive file "${resolvedP.relProj}" is blocked by Secret Guard. Ask the user to disable "Protect Secrets" in the Easy MCP dashboard if needed.`);
            }
          }
          if (rel) gargs.push('--', rel);
          const logRes = await runGit(deps, gargs, 30000, repoAbs);
          if (logRes.exitCode !== 0) throw new Error(logRes.output || 'git log failed');
          return {
            text: logRes.output || '(no commits yet)',
            meta: {
              action: 'log',
              repoPath: repoRel,
              limit: n,
              path: rel || '',
              ...(cleanGrep ? { grep: cleanGrep } : {}),
              ...(cleanSearch ? { search: cleanSearch } : {})
            }
          };
        }
        if (action === 'blame') {
          if (!p || !String(p).trim()) {
            throw codedError('VALIDATION_ERROR', 'path is required for action="blame"');
          }
          const resolvedP = resolveRepoFilterPath(p);
          deps.pathGuard.assertNotSensitive(resolvedP.abs);
          if (deps.isProtectSecrets() && (isSensitiveRelPath(resolvedP.relRepo) || isSensitiveRelPath(resolvedP.relProj))) {
            throw codedError('SECRET_GUARD', `Access to sensitive file "${resolvedP.relProj}" is blocked by Secret Guard. Ask the user to disable "Protect Secrets" in the Easy MCP dashboard if needed.`);
          }
          const cleanRef = (ref !== undefined && String(ref).trim()) ? validateGitRef(ref, 'ref') : '';
          let sLine = null;
          let eLine = null;
          if (start_line !== undefined) {
            if (!Number.isInteger(start_line) || start_line < 1) {
              throw codedError('VALIDATION_ERROR', 'start_line must be a positive integer');
            }
            sLine = start_line;
          }
          if (end_line !== undefined) {
            if (!Number.isInteger(end_line) || end_line < 1) {
              throw codedError('VALIDATION_ERROR', 'end_line must be a positive integer');
            }
            eLine = end_line;
          }
          if (sLine !== null && eLine !== null && eLine < sLine) {
            throw codedError('VALIDATION_ERROR', 'end_line must be >= start_line');
          }
          const gargs = ['blame', '--date=short'];
          if (sLine !== null || eLine !== null) {
            gargs.push('-L', `${sLine ?? 1},${eLine ?? ''}`);
          }
          if (cleanRef) gargs.push(cleanRef);
          gargs.push('--', resolvedP.relRepo);
          const blameRes = await runGit(deps, gargs, 30000, repoAbs);
          if (blameRes.exitCode !== 0) throw new Error(blameRes.output || `git blame failed for "${resolvedP.relRepo}"`);
          let out = blameRes.output || '(empty)';
          const truncNote = '\n\n[output truncated at 25,000 chars — pass start_line/end_line to narrow down]';
          if (out.length > 25000) {
            out = safePrefix(out, Math.max(0, 25000 - truncNote.length)) + truncNote;
          }
          return {
            text: out,
            meta: {
              action: 'blame',
              repoPath: repoRel,
              path: resolvedP.relRepo,
              ...(cleanRef ? { ref: cleanRef } : {}),
              ...(sLine !== null ? { startLine: sLine } : {}),
              ...(eLine !== null ? { endLine: eLine } : {})
            }
          };
        }
        if (action === 'show') {
          const rev = (ref === undefined ? 'HEAD' : String(ref)).trim();
          if (!rev || rev.startsWith('-') || rev.includes('\0') || /[\r\n]/.test(rev)) throw new Error('Invalid git ref');

          let sensitivePaths = [];
          if (deps.isProtectSecrets()) {
            const { hasExplicitPath, rawPath } = extractRevPathSpec(rev);
            const typeRes = await runGit(deps, ['cat-file', '-t', rev], 30000, repoAbs);
            const objType = typeRes.exitCode === 0 ? typeRes.stdout.trim() : '';
            if (hasExplicitPath && objType !== 'commit' && objType !== 'tag') {
              const normPath = rawPath.replace(/^(\.\/|\/)+/, '');
              const projNorm = normPath ? deps.pathGuard.relOf(path.resolve(repoAbs, normPath)) : '';
              if (normPath && (isSensitiveRelPath(normPath) || (projNorm && isSensitiveRelPath(projNorm)))) {
                throw codedError('SECRET_GUARD', `Access to sensitive file "${normPath}" is blocked by Secret Guard. Ask the user to disable "Protect Secrets" in the Easy MCP dashboard if needed.`);
              }
            }
            if ((objType === 'blob' || objType === 'tree') && !hasExplicitPath) {
              throw codedError('SECRET_GUARD', `Viewing raw git ${objType} object "${rev}" without a path is blocked by Secret Guard.`);
            }
            if (objType === 'tree') {
              const treeRes = await runGit(deps, ['ls-tree', '-r', '--name-only', '-z', rev], 30000, repoAbs);
              if (treeRes.exitCode === 0) {
                const entries = treeRes.stdout.split('\0').filter(Boolean);
                const basePrefix = hasExplicitPath ? rawPath.replace(/^(\.\/|\/)+/, '').replace(/\/+$/, '') : '';
                for (const entry of entries) {
                  const fullRel = basePrefix ? `${basePrefix}/${entry}` : entry;
                  const projRel = deps.pathGuard.relOf(path.resolve(repoAbs, fullRel));
                  if (isSensitiveRelPath(fullRel) || isSensitiveRelPath(projRel)) {
                    throw codedError('SECRET_GUARD', `Viewing git tree "${rev}" containing protected secret file "${fullRel}" is blocked by Secret Guard.`);
                  }
                }
              }
            }
            // Always scan commits/tags regardless of hasExplicitPath (e.g. HEAD@{2026-01-01 00:00:00} or HEAD^{/fix:})
            if (!objType || objType === 'commit' || objType === 'tag') {
              const scanRes = await runGit(deps, ['show', '--format=', '--name-status', '-m', '-z', rev], 30000, repoAbs);
              if (scanRes.exitCode === 0) {
                sensitivePaths = findSensitiveGitPaths(scanRes.stdout);
              }
            }
          }

          const gargs = ['show', '--no-ext-diff', '--no-textconv', '--format=fuller', '--stat'];
          if (patch) gargs.push('-p');
          gargs.push(rev);
          if (sensitivePaths.length > 0) {
            gargs.push('--', '.', ...sensitivePaths.map(sp => `:(literal,exclude)${sp}`));
          }
          const showRes = await runGit(deps, gargs, 30000, repoAbs);
          if (showRes.exitCode !== 0) {
            throw new Error(showRes.output || `git show failed for ref "${rev}"`);
          }
          const commitMatches = showRes.stdout.match(/^commit [0-9a-f]{40,}/gm);
          const commitCount = (commitMatches && commitMatches.length) || 1;
          let out = showRes.output;
          if (deps.isProtectSecrets()) {
            out = redactSensitiveDiffOutput(out, sensitivePaths);
          }
          if (!out) out = '(no output)';
          const secretNote = sensitivePaths.length > 0
            ? `\n\n[note: omitted ${sensitivePaths.length} protected secret file(s)]`
            : '';
          const truncNote = '\n\n[output truncated at 25,000 chars — pass patch:false to see diffstat only]';
          if (out.length + secretNote.length > 25000) {
            out = safePrefix(out, Math.max(0, 25000 - secretNote.length - truncNote.length)) + secretNote + truncNote;
          } else {
            out = out + secretNote;
          }
          return {
            text: out,
            meta: { action: 'show', repoPath: repoRel, ref: rev, patch: !!patch, commitCount }
          };
        }
        throw new Error(`Invalid action: ${action}`);
      }
    },
];

module.exports = {
  tools,
  runGit,
  findSensitiveGitPaths,
  unquoteGitPath,
  parseDiffGitPaths,
  redactSensitiveDiffOutput,
  extractRevPathSpec
};
