const CLI_SHELL_INTERPRETER_BASENAMES = new Set([
  'cmd.exe', 'powershell.exe', 'pwsh.exe', 'pwsh',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'fish',
  'wsl.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe'
]);

function isShellBinaryClientPath(execPath){
  const raw = String(execPath || '').trim();
  if (!raw) return false;
  const parts = raw.replace(/\\/g, '/').split('/');
  const base = (parts[parts.length - 1] || '').toLowerCase();
  return CLI_SHELL_INTERPRETER_BASENAMES.has(base);
}

function cliModeLabel(mode){
  if (mode === 'repl') return 'REPL';
  if (mode === 'auto') return 'Auto';
  return 'One-Shot';
}

function cliModeHelpText(mode){
  if (mode === 'repl') {
    return 'Keeps a persistent interactive process open across execute() calls. Commands are sent verbatim to stdin. Tip: if a CLI buffers stdout on pipes, add unbuffered/interactive flags in Default Arguments (e.g. -u, -i, --unbuffered).';
  }
  if (mode === 'auto') {
    return 'Hybrid mode: fast commands finish immediately as One-Shot; interactive CLIs that stay open with a prompt or quiet startup auto-promote to a live REPL session. Tip: pass -u / -i in Default Arguments if the CLI buffers stdout when piped.';
  }
  return 'Runs each execute() call as a fresh non-interactive process with shell: false, returning exit code and output (auto-detaching to background_job if it runs long).';
}

function formatArgsArrayToInput(arr){
  if (!Array.isArray(arr) || !arr.length) return '';
  return arr.map(tok => {
    const s = String(tok);
    if (/[\s"']/.test(s)) return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    return s;
  }).join(' ');
}

function defaultCliToolDraft(){
  return {
    identifier: '',
    executablePath: '',
    mode: 'oneshot',
    defaultArgsText: '',
    description: '',
    promptPattern: '',
    idleTimeoutMs: 500,
    noOutputSettleMs: 1200,
    probeMs: 1500,
    exitCommand: 'exit',
    timeoutMs: 60000,
    maxSessionIdleMin: 10,
    enabled: true,
    allowShellBinary: false
  };
}

function renderCliArgsPreviewHtml(rawText){
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return '<span class="muted" style="font-size:10.5px;">No default arguments (AI passes args/command per call)</span>';
  try {
    const tokens = parsePresetCommand(trimmed);
    return tokens.map(tok => '<span class="preset-chip">' + esc(tok) + '</span>').join('');
  } catch (e) {
    return '<span style="color:var(--err-text);font-size:10.5px;">' + esc(e.message) + '</span>';
  }
}

function renderCliToolDrawerBodyHtml(){
  const c = cliToolDraft || defaultCliToolDraft();
  const isShell = isShellBinaryClientPath(c.executablePath);
  const baseName = c.executablePath ? c.executablePath.replace(/\\/g, '/').split('/').pop() : '';
  const shellWarnHtml = isShell
    ? '<div class="cli-shell-warn">' +
        '<div><strong>Warning:</strong> <code>' + esc(baseName) + '</code> is a general shell interpreter. Allowlisting it bypasses CLI Sandbox restrictions and grants arbitrary command execution.</div>' +
        '<label class="check-pill" style="color:var(--err-text);font-size:11px;">' +
          '<input type="checkbox" id="cliFormAllowShell"' + (c.allowShellBinary ? ' checked' : '') + '>' +
          '<span>I understand the risk and explicitly allow this shell interpreter</span>' +
        '</label>' +
      '</div>'
    : '';

  return '<div id="cliToolFormMsg" class="profile-form-msg"></div>' +
    '<div>' +
      '<label class="profile-field-label" for="cliFormId">Identifier</label>' +
      '<input type="text" class="input-text mono" id="cliFormId" maxlength="64" value="' + esc(c.identifier) + '" placeholder="e.g. mby, melomg">' +
    '</div>' +
    '<div>' +
      '<label class="profile-field-label" for="cliFormPath">Executable Path</label>' +
      '<div class="input-row">' +
        '<input type="text" class="input-text mono" id="cliFormPath" maxlength="1024" value="' + esc(c.executablePath) + '" placeholder="Full path to .exe or CLI binary">' +
        '<button type="button" class="btn" style="padding:0 12px;font-size:11.5px;" data-cli-browse="1">Browse</button>' +
      '</div>' +
    '</div>' +
    '<div id="cliShellWarnSlot">' + shellWarnHtml + '</div>' +
    '<div>' +
      '<label class="profile-field-label">Execution Mode</label>' +
      '<div class="tun-group" style="margin-bottom:6px;">' +
        '<button type="button" class="tun-btn' + (c.mode === 'oneshot' ? ' active' : '') + '" data-cli-mode="oneshot">One-Shot</button>' +
        '<button type="button" class="tun-btn' + (c.mode === 'repl' ? ' active' : '') + '" data-cli-mode="repl">REPL</button>' +
        '<button type="button" class="tun-btn' + (c.mode === 'auto' ? ' active' : '') + '" data-cli-mode="auto">Auto</button>' +
      '</div>' +
      '<div class="cli-mode-hint" id="cliModeHint">' + esc(cliModeHelpText(c.mode)) + '</div>' +
    '</div>' +
    '<div>' +
      '<label class="profile-field-label" for="cliFormDefaultArgs">Default Arguments (optional, prepended on every launch)</label>' +
      '<input type="text" class="input-text mono" id="cliFormDefaultArgs" maxlength="1000" value="' + esc(c.defaultArgsText || '') + '" placeholder="e.g. -u -i or --no-ansi">' +
      '<div class="preset-argv-chips" id="cliFormArgsPreview" style="margin-top:6px;">' + renderCliArgsPreviewHtml(c.defaultArgsText) + '</div>' +
    '</div>' +
    '<div>' +
      '<label class="profile-field-label" for="cliFormDesc">Description (shown to AI in available_paths)</label>' +
      '<input type="text" class="input-text" id="cliFormDesc" maxlength="200" value="' + esc(c.description || '') + '" placeholder="What this CLI tool does">' +
    '</div>' +
    '<div class="cli-drawer-divider"></div>' +
    '<div class="cli-drawer-adv-title">Advanced REPL / Timeout Options</div>' +
    '<div class="cli-adv-grid">' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormPrompt">Prompt Regex (optional)</label>' +
        '<input type="text" class="input-text mono" id="cliFormPrompt" maxlength="200" value="' + esc(c.promptPattern || '') + '" placeholder="e.g. ^>>>\\s*$">' +
      '</div>' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormExitCmd">Exit Command</label>' +
        '<input type="text" class="input-text mono" id="cliFormExitCmd" maxlength="64" value="' + esc(c.exitCommand ?? 'exit') + '" placeholder="exit">' +
      '</div>' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormIdleMs">Idle Settle (ms)</label>' +
        '<input type="number" class="input-text mono" id="cliFormIdleMs" min="100" max="10000" value="' + esc(c.idleTimeoutMs ?? 500) + '">' +
      '</div>' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormNoOutMs">No-Output Settle (ms)</label>' +
        '<input type="number" class="input-text mono" id="cliFormNoOutMs" min="300" max="15000" value="' + esc(c.noOutputSettleMs ?? 1200) + '">' +
      '</div>' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormProbeMs">Auto Probe Window (ms)</label>' +
        '<input type="number" class="input-text mono" id="cliFormProbeMs" min="300" max="10000" value="' + esc(c.probeMs ?? 1500) + '">' +
      '</div>' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormTimeoutMs">Hard Timeout (ms)</label>' +
        '<input type="number" class="input-text mono" id="cliFormTimeoutMs" min="1000" max="300000" value="' + esc(c.timeoutMs ?? 60000) + '">' +
      '</div>' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormMaxIdleMin">Max Idle Session (min)</label>' +
        '<input type="number" class="input-text mono" id="cliFormMaxIdleMin" min="1" max="60" value="' + esc(c.maxSessionIdleMin ?? 10) + '">' +
      '</div>' +
    '</div>';
}

function openCliToolDrawer(editIndex){
  if (!profileEditorDraft || (profileEditorDraft.builtIn && profileDetailMode !== 'fork')) return;
  const idx = Number.isInteger(editIndex) ? editIndex : -1;
  if (idx >= 0) {
    const entry = (profileEditorDraft.cliTools || [])[idx];
    if (!entry) return;
    cliToolEditIndex = idx;
    cliToolDraft = {
      identifier: entry.identifier || '',
      executablePath: entry.executablePath || '',
      mode: entry.mode || 'oneshot',
      defaultArgsText: formatArgsArrayToInput(entry.defaultArgs),
      description: entry.description || '',
      promptPattern: entry.promptPattern || '',
      idleTimeoutMs: entry.idleTimeoutMs ?? 500,
      noOutputSettleMs: entry.noOutputSettleMs ?? 1200,
      probeMs: entry.probeMs ?? 1500,
      exitCommand: entry.exitCommand ?? 'exit',
      timeoutMs: entry.timeoutMs ?? 60000,
      maxSessionIdleMin: Math.max(1, Math.round((Number(entry.maxSessionIdleMs) || 600000) / 60000)),
      enabled: entry.enabled !== false,
      allowShellBinary: !!entry.allowShellBinary
    };
  } else {
    cliToolEditIndex = -1;
    cliToolDraft = defaultCliToolDraft();
  }
  cliToolFormOpen = true;
  const titleEl = document.getElementById('cliToolDrawerTitle');
  if (titleEl) titleEl.textContent = cliToolEditIndex >= 0 ? 'Edit CLI Tool' : 'Add CLI Tool';
  const bodyEl = document.getElementById('cliToolDrawerBody');
  if (bodyEl) {
    bodyEl.innerHTML = renderCliToolDrawerBodyHtml();
    bodyEl.scrollTop = 0;
  }
  const drawer = document.getElementById('cliToolDrawer');
  const ov = document.getElementById('cliToolDrawerOverlay');
  if (drawer) {
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
  }
  if (ov) ov.style.display = 'block';
  syncBodyScrollLock();
  const idInp = document.getElementById('cliFormId');
  if (idInp && typeof idInp.focus === 'function') idInp.focus();
}

function closeCliToolDrawer(){
  cliToolFormOpen = false;
  cliToolEditIndex = -1;
  cliToolDraft = null;
  const drawer = document.getElementById('cliToolDrawer');
  if (drawer) {
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
  }
  const ov = document.getElementById('cliToolDrawerOverlay');
  if (ov) ov.style.display = 'none';
  const bodyEl = document.getElementById('cliToolDrawerBody');
  if (bodyEl) bodyEl.innerHTML = '';
  syncBodyScrollLock();
}

function renderCliToolsSubpanelInnerHtml(p, d, isReadOnly){
  const list = Array.isArray(p.cliTools) ? p.cliTools : [];
  const repls = Array.isArray(d && d.replSessions) ? d.replSessions : [];
  const replByKey = new Map(repls.map(r => [String(r.key || '').toLowerCase(), r]));
  const readOnly = !!isReadOnly;

  const cardsHtml = list.length
    ? '<div class="cli-tool-list">' + list.map((entry, idx) => {
        const key = (p.id + '::' + String(entry.identifier || '').toLowerCase()).toLowerCase();
        const repl = replByKey.get(key) || null;
        const diskStatus = cliPathStatusesCache[key];
        const statusPill = diskStatus === 'ready'
          ? '<span class="pill ok">Ready</span>'
          : (diskStatus === 'missing on disk'
            ? '<span class="pill err">File Not Found</span>'
            : '');
        const replPill = repl
          ? '<span class="cli-repl-pill">REPL Running · PID ' + esc(repl.pid) +
              '<button type="button" class="btn" style="padding:1px 6px;font-size:9.5px;margin-left:3px;" data-cli-repl-logs="' + esc(repl.key) + '">Logs</button>' +
              '<button type="button" class="btn btn-danger-ghost" style="padding:1px 6px;font-size:9.5px;margin-left:2px;" data-cli-repl-stop="' + esc(repl.key) + '">Stop</button>' +
            '</span>'
          : '';
        const enabled = entry.enabled !== false;
        const argsChip = (Array.isArray(entry.defaultArgs) && entry.defaultArgs.length)
          ? '<span class="mono muted" style="font-size:10px;">args: ' + esc(entry.defaultArgs.join(' ')) + '</span>'
          : '';
        return '<div class="cli-tool-card' + (enabled ? '' : ' is-muted') + (readOnly ? ' is-readonly' : '') + '">' +
          '<div class="cli-tool-head">' +
            '<div class="cli-tool-title">' +
              '<span class="mono">' + esc(entry.identifier) + '</span>' +
              '<span class="pill info">' + esc(cliModeLabel(entry.mode)) + '</span>' +
              statusPill +
              (!enabled ? '<span class="pill err">Disabled</span>' : '') +
              replPill +
            '</div>' +
            (!readOnly
              ? '<div class="cli-tool-actions">' +
                  '<button type="button" class="btn" style="padding:2px 8px;font-size:10.5px;" data-cli-edit="' + idx + '">Edit</button>' +
                  '<button type="button" class="btn" style="padding:2px 8px;font-size:10.5px;" data-cli-toggle="' + idx + '">' + (enabled ? 'Disable' : 'Enable') + '</button>' +
                  '<button type="button" class="btn btn-danger-ghost" style="padding:2px 8px;font-size:10.5px;" data-cli-delete="' + idx + '">Delete</button>' +
                '</div>'
              : '') +
          '</div>' +
          '<div class="cli-tool-path" title="' + esc(entry.executablePath) + '">' + esc(entry.executablePath) + '</div>' +
          (entry.description || argsChip
            ? '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;font-size:11px;color:var(--muted);">' +
                (entry.description ? '<span>' + esc(entry.description) + '</span>' : '') +
                argsChip +
              '</div>'
            : '') +
        '</div>';
      }).join('') + '</div>'
    : (readOnly
        ? '<input type="text" class="input-text" value="No CLI executables configured" disabled aria-label="Allowed CLI Tools">'
        : '<div class="muted" style="font-size:11.5px;line-height:1.45;">No CLI executables configured yet. Click <strong>+ Add CLI</strong> to allowlist a local executable for <code>available_paths</code> and <code>execute</code>.</div>');

  return '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
      '<div class="profile-subpanel-title">Allowed CLI Tools (' + list.length + ')</div>' +
      (!readOnly
        ? '<button type="button" class="btn btn-primary" style="padding:3px 9px;font-size:11px;" data-cli-add="1">+ Add CLI</button>'
        : '') +
    '</div>' +
    cardsHtml;
}

function syncCliToolDraftFromInputs(){
  if (!cliToolDraft) return;
  const g = (id) => document.getElementById(id);
  if (g('cliFormId')) cliToolDraft.identifier = g('cliFormId').value.trim();
  if (g('cliFormPath')) cliToolDraft.executablePath = g('cliFormPath').value.trim();
  if (g('cliFormDefaultArgs')) cliToolDraft.defaultArgsText = g('cliFormDefaultArgs').value;
  if (g('cliFormDesc')) cliToolDraft.description = g('cliFormDesc').value.trim();
  if (g('cliFormPrompt')) cliToolDraft.promptPattern = g('cliFormPrompt').value.trim();
  if (g('cliFormExitCmd')) cliToolDraft.exitCommand = g('cliFormExitCmd').value.trim();
  if (g('cliFormIdleMs')) cliToolDraft.idleTimeoutMs = Number(g('cliFormIdleMs').value) || 500;
  if (g('cliFormNoOutMs')) cliToolDraft.noOutputSettleMs = Number(g('cliFormNoOutMs').value) || 1200;
  if (g('cliFormProbeMs')) cliToolDraft.probeMs = Number(g('cliFormProbeMs').value) || 1500;
  if (g('cliFormTimeoutMs')) cliToolDraft.timeoutMs = Number(g('cliFormTimeoutMs').value) || 60000;
  if (g('cliFormMaxIdleMin')) cliToolDraft.maxSessionIdleMin = Number(g('cliFormMaxIdleMin').value) || 10;
  if (g('cliFormAllowShell')) cliToolDraft.allowShellBinary = !!g('cliFormAllowShell').checked;
}

const CLI_UNSAFE_REGEX_RE = /\((?:[^()\\]|\\.)*[*+?]\s*\)[*+{]|\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)[*+{]/;

function validateCliPromptPatternClient(pattern){
  const raw = String(pattern ?? '').trim();
  if (!raw) return '';
  if (raw.length > 200) throw new Error('Prompt regex is too long (limit 200 chars).');
  if (/[\r\n\0]/.test(raw)) throw new Error('Prompt regex must be a single line.');
  if (CLI_UNSAFE_REGEX_RE.test(raw)) {
    throw new Error('Unsafe prompt regex rejected (nested quantifiers can cause catastrophic backtracking).');
  }
  try {
    new RegExp(raw);
  } catch (err) {
    throw new Error('Invalid prompt regex: ' + err.message);
  }
  return raw;
}

function applyCliToolFormToDraft(){
  if (!profileEditorDraft || !cliToolDraft || (profileEditorDraft.builtIn && profileDetailMode !== 'fork')) return;
  syncCliToolDraftFromInputs();
  const msgEl = document.getElementById('cliToolFormMsg');
  const setErr = (m) => { if (msgEl) { msgEl.textContent = m; msgEl.style.color = 'var(--err)'; } };

  const id = cliToolDraft.identifier;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(id)) {
    return setErr('Identifier must start with a letter/digit and use only letters, digits, ., _, :, - (max 64 chars).');
  }
  const execPath = cliToolDraft.executablePath;
  if (!execPath || !(/^([A-Za-z]:[\\/]|\\\\|\/)/.test(execPath))) {
    return setErr('Executable path must be an absolute path (use Browse or paste a full path).');
  }
  if (isShellBinaryClientPath(execPath) && !cliToolDraft.allowShellBinary) {
    return setErr('Check the warning confirmation box to explicitly allow a shell interpreter binary.');
  }
  let defaultArgs = [];
  if (cliToolDraft.defaultArgsText && cliToolDraft.defaultArgsText.trim()) {
    try {
      defaultArgs = parsePresetCommand(cliToolDraft.defaultArgsText);
    } catch (e) {
      return setErr('Default arguments error: ' + e.message);
    }
  }
  let validPromptPattern = '';
  if (cliToolDraft.promptPattern && cliToolDraft.promptPattern.trim()) {
    try {
      validPromptPattern = validateCliPromptPatternClient(cliToolDraft.promptPattern);
    } catch (e) {
      return setErr(e.message);
    }
  }
  const list = Array.isArray(profileEditorDraft.cliTools) ? profileEditorDraft.cliTools : [];
  const dupIdx = list.findIndex((it, idx) => idx !== cliToolEditIndex && String(it.identifier || '').toLowerCase() === id.toLowerCase());
  if (dupIdx >= 0) {
    return setErr('Identifier "' + id + '" is already used in this profile.');
  }

  const maxIdleMin = Math.min(60, Math.max(1, Math.round(Number(cliToolDraft.maxSessionIdleMin) || 10)));
  const entry = {
    identifier: id,
    executablePath: execPath,
    mode: cliToolDraft.mode || 'oneshot',
    defaultArgs,
    promptPattern: validPromptPattern,
    idleTimeoutMs: Math.min(10000, Math.max(100, Math.round(Number(cliToolDraft.idleTimeoutMs) || 500))),
    noOutputSettleMs: Math.min(15000, Math.max(300, Math.round(Number(cliToolDraft.noOutputSettleMs) || 1200))),
    probeMs: Math.min(10000, Math.max(300, Math.round(Number(cliToolDraft.probeMs) || 1500))),
    exitCommand: cliToolDraft.exitCommand ?? 'exit',
    timeoutMs: Math.min(300000, Math.max(1000, Math.round(Number(cliToolDraft.timeoutMs) || 60000))),
    maxSessionIdleMs: maxIdleMin * 60000,
    description: cliToolDraft.description || '',
    enabled: cliToolDraft.enabled !== false,
    ...(cliToolDraft.allowShellBinary ? { allowShellBinary: true } : {})
  };

  if (cliToolEditIndex >= 0 && cliToolEditIndex < list.length) {
    list[cliToolEditIndex] = entry;
  } else {
    list.push(entry);
  }
  profileEditorDraft.cliTools = list;
  closeCliToolDrawer();
  const sub = document.getElementById('profCliSubpanel');
  if (sub) sub.innerHTML = renderCliToolsSubpanelInnerHtml(profileEditorDraft, lastDashboard);
  if (typeof syncProfileDirtyUi === 'function') syncProfileDirtyUi();
  setProfileEditorMsg('CLI list updated in draft — click "Save" to persist.', true);
}

async function browseCliExecutablePath(btn){
  if (btn) btn.disabled = true;
  try {
    const curPath = (document.getElementById('cliFormPath')?.value || '').trim();
    const res = await apiFetch('/api/pick-file', {
      method: 'POST',
      json: curPath ? { workspaceId: selectedWorkspaceId, initialDir: curPath } : { workspaceId: selectedWorkspaceId }
    });
    const d = await res.json().catch(() => ({}));
    const msgEl = document.getElementById('cliToolFormMsg');
    const setMsg = (m) => { if (msgEl) { msgEl.textContent = m; msgEl.style.color = 'var(--err)'; } };
    if (d && d.status === 'cancelled') return;
    if (d && d.status === 'busy') return setMsg('A file picker dialog is already open — check your taskbar.');
    if (d && d.status === 'timeout') return setMsg('File picker timed out.');
    if (!res.ok || (d && d.status && d.status !== 'ok')) {
      return setMsg((d && d.error) || 'Native file picker is unavailable — paste the executable path manually.');
    }
    if (d && d.status === 'ok' && d.path) {
      if (msgEl) msgEl.textContent = '';
      const inp = document.getElementById('cliFormPath');
      if (inp) inp.value = d.path;
      const idInp = document.getElementById('cliFormId');
      if (idInp && !idInp.value.trim()) {
        const base = d.path.replace(/\\/g, '/').split('/').pop() || '';
        const stem = base.replace(/\.(exe|cmd|bat|com|sh|ps1)$/i, '').replace(/[^A-Za-z0-9._:-]+/g, '-').slice(0, 40);
        if (stem && /^[A-Za-z0-9]/.test(stem)) idInp.value = stem.toLowerCase();
      }
      syncCliToolDraftFromInputs();
      const warnSlot = document.getElementById('cliShellWarnSlot');
      if (warnSlot && cliToolDraft) {
        const isShell = isShellBinaryClientPath(cliToolDraft.executablePath);
        const bn = cliToolDraft.executablePath.replace(/\\/g, '/').split('/').pop() || '';
        warnSlot.innerHTML = isShell
          ? '<div class="cli-shell-warn">' +
              '<div><strong>Warning:</strong> <code>' + esc(bn) + '</code> is a general shell interpreter. Allowlisting it bypasses CLI Sandbox restrictions and grants arbitrary command execution.</div>' +
              '<label class="check-pill" style="color:var(--err-text);font-size:11px;">' +
                '<input type="checkbox" id="cliFormAllowShell"' + (cliToolDraft.allowShellBinary ? ' checked' : '') + '>' +
                '<span>I understand the risk and explicitly allow this shell interpreter</span>' +
              '</label>' +
            '</div>'
          : '';
      }
    }
  } catch (e) {
    const msgEl = document.getElementById('cliToolFormMsg');
    if (msgEl) { msgEl.textContent = 'File picker failed: ' + e.message; msgEl.style.color = 'var(--err)'; }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function stopCliReplSession(key, btn){
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/cli/repl-stop', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, key }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Failed to stop REPL');
    showToast('Stopped REPL session.', 'ok');
    prevProfilesDrawerKey = '';
    await tick();
    renderProfilesDrawer(lastDashboard, { force: true });
    if (profileEditorDraft && profileEditorDraft.kind === 'cli_restricted') {
      const sub = document.getElementById('profCliSubpanel');
      const isRo = !!profileEditorDraft.builtIn && profileDetailMode !== 'fork';
      if (sub && !cliToolFormOpen) sub.innerHTML = renderCliToolsSubpanelInnerHtml(profileEditorDraft, lastDashboard, isRo);
    }
  } catch (e) {
    showToast('Failed to stop REPL session: ' + e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}
