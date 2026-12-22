function parsePresetCommand(raw){
  const src = String(raw ?? '').trim();
  if (!src) throw new Error('Command cannot be empty');
  if (/[\r\n\0]/.test(src)) throw new Error('Preset commands must be a single line');
  const tokens = [];
  let cur = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < src.length && (src[i + 1] === '"' || src[i + 1] === '\\')) {
        cur += src[++i];
      } else if (ch === '"') {
        inDouble = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      hasToken = true;
      if (ch === "'") inSingle = true;
      else inDouble = true;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<' || ch === '`') {
      throw new Error('Shell operators (&&, ||, ;, |, >, <, `) are not allowed because presets run without a shell (shell: false).');
    }
    if (ch === '$' && src[i + 1] === '(') {
      throw new Error('Command substitution $() is not allowed because presets run without a shell (shell: false).');
    }
    cur += ch;
    hasToken = true;
  }
  if (inSingle || inDouble) throw new Error('Unclosed quote in preset command');
  if (hasToken) tokens.push(cur);
  if (!tokens.length) throw new Error('Command cannot be empty');
  if (tokens.some(t => !t.length)) throw new Error('Preset arguments cannot be empty strings');
  return tokens;
}

function quotePresetArg(a){
  const s = String(a ?? '');
  if (!s || /[\s"']/.test(s)) return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  return s;
}

const PRESET_SHELL_BINS = new Set([
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'fish',
  'wsl', 'wsl.exe', 'wscript', 'wscript.exe', 'cscript', 'cscript.exe', 'mshta', 'mshta.exe'
]);

function isPresetShellBinary(bin){
  const raw = String(bin || '').trim();
  if (!raw) return false;
  const parts = raw.replace(/\\/g, '/').split('/');
  const base = (parts[parts.length - 1] || '').toLowerCase();
  return PRESET_SHELL_BINS.has(base);
}

function normalizePresetItem(raw){
  if (Array.isArray(raw)) {
    return { argv: raw, description: '', cwd: '', readOnly: false, allowShellBinary: false };
  }
  if (raw && typeof raw === 'object') {
    return {
      argv: Array.isArray(raw.argv) ? raw.argv : [],
      description: typeof raw.description === 'string' ? raw.description : '',
      cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
      readOnly: !!raw.readOnly,
      allowShellBinary: !!raw.allowShellBinary
    };
  }
  return { argv: [], description: '', cwd: '', readOnly: false, allowShellBinary: false };
}

function setPresetFormScope(scope){
  presetFormScope = scope === 'global' ? 'global' : 'workspace';
  const bw = document.getElementById('presetScopeWorkspace');
  const bg = document.getElementById('presetScopeGlobal');
  if (bw) bw.classList.toggle('active', presetFormScope !== 'global');
  if (bg) bg.classList.toggle('active', presetFormScope === 'global');
}

function setPresetFormMsg(text, isOk){
  const el = document.getElementById('presetFormMsg');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = isOk ? 'var(--ok)' : 'var(--err)';
}

function updatePresetPreview(){
  const inp = document.getElementById('presetCmdInput');
  const prev = document.getElementById('presetPreview');
  const warnBox = document.getElementById('presetShellWarnBox');
  const warnBin = document.getElementById('presetShellBinName');
  const allowCb = document.getElementById('presetAllowShellCb');
  if (!inp || !prev) return;
  const raw = inp.value.trim();
  if (!raw) {
    prev.innerHTML = '';
    if (warnBox) warnBox.style.display = 'none';
    if (allowCb) allowCb.checked = false;
    return;
  }
  try {
    const argv = parsePresetCommand(raw);
    prev.innerHTML = '<div class="preset-argv-chips">' +
      argv.map((tok, i) => '<span class="preset-chip' + (i === 0 ? ' bin' : '') + '">' + esc(tok) + '</span>').join('') +
      '</div>';
    const isShell = isPresetShellBinary(argv[0]);
    if (warnBox) warnBox.style.display = isShell ? 'block' : 'none';
    if (warnBin && isShell) warnBin.textContent = argv[0];
    if (!isShell && allowCb) allowCb.checked = false;
  } catch (e) {
    prev.innerHTML = '<div class="preset-preview-err">' + esc(e.message) + '</div>';
    if (warnBox) warnBox.style.display = 'none';
  }
}

function resetPresetForm(){
  presetEditingOrig = null;
  const title = document.getElementById('presetFormTitle');
  const cancelBtn = document.getElementById('presetCancelEditBtn');
  const saveBtn = document.getElementById('presetSaveBtn');
  const nameEl = document.getElementById('presetNameInput');
  const cmdEl = document.getElementById('presetCmdInput');
  const descEl = document.getElementById('presetDescInput');
  const cwdEl = document.getElementById('presetCwdInput');
  const roCb = document.getElementById('presetReadOnlyCb');
  const allowCb = document.getElementById('presetAllowShellCb');
  const warnBox = document.getElementById('presetShellWarnBox');
  if (title) title.textContent = 'Add Preset';
  if (cancelBtn) cancelBtn.style.display = 'none';
  if (saveBtn) saveBtn.textContent = 'Save Preset';
  if (nameEl) nameEl.value = '';
  if (cmdEl) cmdEl.value = '';
  if (descEl) descEl.value = '';
  if (cwdEl) cwdEl.value = '';
  if (roCb) roCb.checked = false;
  if (allowCb) allowCb.checked = false;
  if (warnBox) warnBox.style.display = 'none';
  setPresetFormScope('workspace');
  setPresetFormMsg('');
  updatePresetPreview();
}

function renderPresetsDrawer(d, opts){
  if (!d) return;
  const wsMap = d.workspacePresets || {};
  const glob = d.globalPresets || {};
  const effCount = Object.keys(d.effectivePresets || {}).length;
  const curWsKey = String(d.workspaceId || 'default') + '|' + String(d.project || '');
  if (lastPresetsProject && curWsKey !== lastPresetsProject) {
    lastPresetsProject = curWsKey;
    resetPresetForm();
    if (!(opts && opts.skipSuggestions)) loadPresetSuggestions();
  } else {
    lastPresetsProject = curWsKey;
  }

  const extras = Array.isArray(d.extraRoots) ? d.extraRoots.filter(r => r && r.alias && !r.missing) : [];
  const extraAliases = extras.map(r => r.alias);
  const key = JSON.stringify([curWsKey, wsMap, glob, extraAliases]);
  if (key === prevPresetsKey) return;
  prevPresetsKey = key;

  const cwdListEl = document.getElementById('presetCwdRootsList');
  if (cwdListEl) {
    cwdListEl.innerHTML = '<option value="."></option>' + extras.map(r => '<option value="@' + esc(r.alias) + '"></option>').join('');
  }

  const wsCount = Object.keys(wsMap).length;
  const metaEl = document.getElementById('presetsDrawerMeta');
  if (metaEl) metaEl.textContent = effCount + ' active (' + wsCount + ' workspace · ' + Object.keys(glob).length + ' global)';

  const listEl = document.getElementById('presetsList');
  if (!listEl) return;
  const rows = [];
  for (const name of Object.keys(wsMap).sort()) {
    rows.push({ scope: 'workspace', name, spec: normalizePresetItem(wsMap[name]), shadowed: false });
  }
  for (const name of Object.keys(glob).sort()) {
    const shadowed = Object.prototype.hasOwnProperty.call(wsMap, name);
    rows.push({ scope: 'global', name, spec: normalizePresetItem(glob[name]), shadowed });
  }
  if (!rows.length) {
    listEl.innerHTML = '<div class="muted" style="font-size:12px;">No presets configured yet. Add one below or pick a suggestion from your project manifests.</div>';
    return;
  }
  listEl.innerHTML = rows.map(r => {
    const scopePill = r.scope === 'global'
      ? '<span class="pill info">Global</span>'
      : '<span class="pill ok">This Workspace</span>';
    const roPill = r.spec.readOnly ? '<span class="pill custom" title="Allowed when Read-Only Mode is ON">Read-Only</span>' : '';
    const shadowPill = r.shadowed ? '<span class="pill err" title="Overridden by a higher-precedence workspace preset">shadowed</span>' : '';
    const cwdHtml = r.spec.cwd ? '<div class="preset-meta-row"><span>Folder:</span><span class="preset-cwd-chip">' + esc(r.spec.cwd) + '</span></div>' : '';
    const descHtml = r.spec.description ? '<div class="preset-card-desc">' + esc(r.spec.description) + '</div>' : '';
    const chips = (r.spec.argv || []).map((a, idx) => '<span class="preset-chip' + (idx === 0 ? ' bin' : '') + '">' + esc(a) + '</span>').join('');
    return '<div class="preset-card' + (r.shadowed ? ' shadowed' : '') + '">' +
      '<div class="preset-card-head">' +
      '<div class="preset-card-title"><span>' + esc(r.name) + '</span>' + scopePill + roPill + shadowPill + '</div>' +
      '<div class="preset-card-actions">' +
      '<button type="button" class="btn" style="padding:3px 9px;font-size:11px;" data-preset-test="' + esc(r.scope) + ':' + esc(r.name) + '">Test</button>' +
      '<button type="button" class="btn" style="padding:3px 9px;font-size:11px;" data-preset-edit="' + esc(r.scope) + ':' + esc(r.name) + '">Edit</button>' +
      '<button type="button" class="btn btn-danger-ghost" style="padding:3px 9px;font-size:11px;" data-preset-delete="' + esc(r.scope) + ':' + esc(r.name) + '">Delete</button>' +
      '</div></div>' +
      descHtml +
      cwdHtml +
      '<div class="preset-argv-chips">' + chips + '</div>' +
      '</div>';
  }).join('');
}

async function loadPresetSuggestions(){
  const box = document.getElementById('presetSuggestions');
  if (!box) return;
  box.innerHTML = '<div class="muted" style="font-size:11.5px;">Scanning project manifests…</div>';
  try {
    const res = await apiFetch(withWsQuery('/api/presets/suggestions'));
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Failed to scan');
    lastPresetSuggestions = Array.isArray(d.suggestions) ? d.suggestions : [];
    if (!lastPresetSuggestions.length) {
      box.innerHTML = '<div class="muted" style="font-size:11.5px;">No scripts or test targets detected in this workspace.</div>';
      return;
    }
    const eff = (lastDashboard && lastDashboard.effectivePresets) || {};
    box.innerHTML = lastPresetSuggestions.map((s, idx) => {
      const cmdStr = (s.argv || []).map(quotePresetArg).join(' ');
      const exists = Object.prototype.hasOwnProperty.call(eff, s.name);
      const cwdTag = s.cwd ? '<span class="preset-cwd-chip">' + esc(s.cwd) + '</span>' : '';
      const roTag = s.readOnly ? '<span class="pill custom">Read-Only</span>' : '';
      return '<div class="preset-sugg-row">' +
        '<div class="preset-sugg-meta">' +
        '<div class="preset-sugg-name"><span>' + esc(s.name) + '</span><span class="pill info">' + esc(s.source) + '</span>' + cwdTag + roTag + (exists ? '<span class="pill ok">added</span>' : '') + '</div>' +
        '<div class="preset-sugg-cmd" title="' + esc(cmdStr) + '">' + esc(cmdStr) + '</div>' +
        '</div>' +
        '<button type="button" class="btn" style="padding:4px 10px;font-size:11px;flex-shrink:0;" data-preset-suggest="' + idx + '">' + (exists ? 'Update' : '+ Add') + '</button>' +
        '</div>';
    }).join('');
  } catch (e) {
    box.innerHTML = '<div class="preset-preview-err">' + esc(e.message) + '</div>';
  }
}

function openPresetsDrawer(){
  prevPresetsKey = '';
  renderPresetsDrawer(lastDashboard, { skipSuggestions: true });
  const testBox = document.getElementById('presetTestResult');
  if (testBox) testBox.style.display = 'none';
  const drawer = document.getElementById('presetsDrawer');
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  document.getElementById('presetsDrawerOverlay').style.display = 'block';
  syncBodyScrollLock();
  loadPresetSuggestions();
}

function closePresetsDrawer(){
  const drawer = document.getElementById('presetsDrawer');
  if (!drawer) return;
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  const ov = document.getElementById('presetsDrawerOverlay');
  if (ov) ov.style.display = 'none';
  syncBodyScrollLock();
}

async function savePresetForm(btn){
  const saveBtn = btn || document.getElementById('presetSaveBtn');
  if (saveBtn && saveBtn.disabled) return;
  const nameEl = document.getElementById('presetNameInput');
  const cmdEl = document.getElementById('presetCmdInput');
  const descEl = document.getElementById('presetDescInput');
  const cwdEl = document.getElementById('presetCwdInput');
  const roCb = document.getElementById('presetReadOnlyCb');
  const allowCb = document.getElementById('presetAllowShellCb');
  const name = (nameEl?.value || '').trim();
  const command = (cmdEl?.value || '').trim();
  const description = (descEl?.value || '').trim();
  const cwd = (cwdEl?.value || '').trim();
  const readOnly = !!(roCb && roCb.checked);
  const allowShellBinary = !!(allowCb && allowCb.checked);
  if (!name) return setPresetFormMsg('Enter a preset name first.');
  let argv;
  try {
    argv = parsePresetCommand(command);
  } catch (e) {
    return setPresetFormMsg(e.message);
  }
  if (isPresetShellBinary(argv[0]) && !allowShellBinary) {
    const warnBox = document.getElementById('presetShellWarnBox');
    const warnBin = document.getElementById('presetShellBinName');
    if (warnBox) warnBox.style.display = 'block';
    if (warnBin) warnBin.textContent = argv[0];
    return setPresetFormMsg('Confirm the shell interpreter warning checkbox before saving this preset.');
  }
  if (saveBtn) saveBtn.disabled = true;
  setPresetFormMsg('');
  try {
    const scope = presetFormScope === 'global' ? 'global' : 'workspace';
    const prevOrig = presetEditingOrig ? { ...presetEditingOrig } : null;
    const payload = {
      workspaceId: selectedWorkspaceId,
      scope,
      name,
      argv,
      ...(description ? { description } : {}),
      ...(cwd ? { cwd } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      ...(allowShellBinary ? { allowShellBinary: true } : {}),
      ...(prevOrig && prevOrig.scope === scope ? { originalName: prevOrig.name } : {})
    };
    const res = await apiFetch('/api/presets/save', {
      method: 'POST',
      json: payload
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.success) {
      if (d && d.code === 'SHELL_BINARY_UNCONFIRMED') {
        const warnBox = document.getElementById('presetShellWarnBox');
        if (warnBox) warnBox.style.display = 'block';
      }
      return setPresetFormMsg(d.error || 'Failed to save preset');
    }
    if (prevOrig && prevOrig.scope !== scope) {
      try {
        await apiFetch('/api/presets/delete', {
          method: 'POST',
          json: { workspaceId: selectedWorkspaceId, scope: prevOrig.scope, name: prevOrig.name }
        });
      } catch {}
    }
    const savedName = (d.saved && d.saved.name) || name;
    resetPresetForm();
    setPresetFormMsg('Saved "' + savedName + '" (' + (scope === 'global' ? 'Global' : 'This Workspace') + ').', true);
    prevPresetsKey = '';
    await tick();
    loadPresetSuggestions();
  } catch (e) {
    setPresetFormMsg('Error: ' + e.message);
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

function editPreset(scope, name){
  if (!lastDashboard) return;
  const map = scope === 'global'
    ? (lastDashboard.globalPresets || {})
    : (lastDashboard.workspacePresets || {});
  const raw = map[name];
  if (!raw) return;
  const spec = normalizePresetItem(raw);
  presetEditingOrig = { scope, name };
  setPresetFormScope(scope);
  const nameEl = document.getElementById('presetNameInput');
  const cmdEl = document.getElementById('presetCmdInput');
  const descEl = document.getElementById('presetDescInput');
  const cwdEl = document.getElementById('presetCwdInput');
  const roCb = document.getElementById('presetReadOnlyCb');
  const allowCb = document.getElementById('presetAllowShellCb');
  const title = document.getElementById('presetFormTitle');
  const cancelBtn = document.getElementById('presetCancelEditBtn');
  const saveBtn = document.getElementById('presetSaveBtn');
  if (nameEl) nameEl.value = name;
  if (cmdEl) cmdEl.value = spec.argv.map(quotePresetArg).join(' ');
  if (descEl) descEl.value = spec.description || '';
  if (cwdEl) cwdEl.value = spec.cwd || '';
  if (roCb) roCb.checked = !!spec.readOnly;
  if (allowCb) allowCb.checked = !!spec.allowShellBinary;
  if (title) title.textContent = 'Edit Preset';
  if (cancelBtn) cancelBtn.style.display = 'inline-flex';
  if (saveBtn) saveBtn.textContent = 'Update Preset';
  setPresetFormMsg('');
  updatePresetPreview();
  if (allowCb && spec.allowShellBinary) allowCb.checked = true;
}

async function deletePreset(scope, name, btn){
  const yes = await openConfirmModal({
    title: 'Delete Preset?',
    body: 'Delete ' + scope + ' preset "' + name + '"? Connected AI clients will no longer be able to invoke it via run_preset.',
    confirmLabel: 'Delete Preset',
    variant: 'danger'
  });
  if (!yes) return;
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/presets/delete', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, scope, name }
    });
    const d = await res.json();
    if (!res.ok || !d.success) return setPresetFormMsg(d.error || 'Failed to delete preset');
    if (presetEditingOrig && presetEditingOrig.scope === scope && presetEditingOrig.name === name) {
      resetPresetForm();
    }
    prevPresetsKey = '';
    await tick();
    loadPresetSuggestions();
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function testPreset(scope, name, btn){
  const box = document.getElementById('presetTestResult');
  if (btn) { btn.disabled = true; btn.textContent = 'Running…'; }
  if (box) {
    box.style.display = 'block';
    box.innerHTML = '<div class="preset-test-out"><div class="preset-test-head"><span>Running ' + esc(name) + '…</span></div></div>';
  }
  try {
    const res = await apiFetch('/api/presets/test', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, scope, name }
    });
    const d = await res.json();
    if (!res.ok || !d.success) {
      if (box) box.innerHTML = '<div class="preset-test-out"><div class="preset-test-head"><span class="pill err">Failed</span></div><pre class="preset-test-pre">' + esc(d.error || 'Test failed') + '</pre></div>';
      return;
    }
    const ok = !d.timedOut && d.exitCode === 0;
    const statusLabel = d.timedOut ? 'Timed Out' : ('Exit ' + (d.exitCode != null ? d.exitCode : '?'));
    if (box) {
      box.innerHTML = '<div class="preset-test-out">' +
        '<div class="preset-test-head"><span><strong>' + esc(d.name) + '</strong> · ' + d.ms + ' ms</span>' +
        '<span class="pill ' + (ok ? 'ok' : 'err') + '">' + esc(statusLabel) + '</span></div>' +
        '<pre class="preset-test-pre">' + esc(d.output || '(no output)') + '</pre></div>';
    }
  } catch (e) {
    if (box) box.innerHTML = '<div class="preset-test-out"><pre class="preset-test-pre">' + esc(e.message) + '</pre></div>';
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Test'; }
  }
}

async function addSuggestedPreset(idx, btn){
  const s = lastPresetSuggestions[idx];
  if (!s) return;
  if (btn) btn.disabled = true;
  try {
    const existingRaw = (lastDashboard && lastDashboard.workspacePresets && lastDashboard.workspacePresets[s.name])
      || (lastDashboard && lastDashboard.globalPresets && lastDashboard.globalPresets[s.name])
      || null;
    const existingSpec = existingRaw ? normalizePresetItem(existingRaw) : null;
    const preservedDesc = (existingSpec && existingSpec.description) || s.description || '';
    const res = await apiFetch('/api/presets/save', {
      method: 'POST',
      json: {
        workspaceId: selectedWorkspaceId,
        scope: 'workspace',
        name: s.name,
        argv: s.argv,
        ...(preservedDesc ? { description: preservedDesc } : {}),
        ...(s.cwd ? { cwd: s.cwd } : {}),
        ...(s.readOnly ? { readOnly: true } : {})
      }
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.success) return setPresetFormMsg(d.error || 'Failed to add suggestion');
    setPresetFormMsg('Added "' + s.name + '" to This Workspace.', true);
    prevPresetsKey = '';
    await tick();
    loadPresetSuggestions();
  } catch (e) {
    setPresetFormMsg('Error: ' + e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}
