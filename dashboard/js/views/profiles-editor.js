const PROFILE_NAME_MAX_LEN = 30;
const PROFILE_DESC_MAX_LEN = 150;
const DEFAULT_DISABLE_SHELL_TIP = 'Shell is off by default. The model reasons and searches on its own cloud VM; Easy MCP only syncs files. Turn shell on only for local test runs or builds — the model will ask when it needs it.';
const DEFAULT_READ_ONLY_TIP = 'The AI can read and search files but cannot write, edit, delete, or run shell/preset commands. Good for code review and Q&A sessions.';

function formatCustomProfileIdClient(date){
  const d = date instanceof Date ? date : new Date(date);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms2 = String(d.getMilliseconds()).padStart(3, '0').slice(0, 2);
  return 'ctm' + hh + mm + ss + ms2;
}

function generateCustomProfileId(existingObj, nowDate){
  const existing = existingObj && typeof existingObj === 'object' ? existingObj : {};
  const baseMs = (nowDate instanceof Date ? nowDate : new Date(nowDate || Date.now())).getTime();
  for (let step = 0; step < 10000; step++) {
    const candidate = formatCustomProfileIdClient(new Date(baseMs + step * 10));
    if (!Object.prototype.hasOwnProperty.call(existing, candidate)) return candidate;
  }
  return formatCustomProfileIdClient(new Date(baseMs)) + String(Math.floor(Math.random() * 90 + 10));
}

function isProfileActivatableClient(p){
  if (!p || typeof p !== 'object') return false;
  if (p.builtIn && (p.activatable === false || p.id === 'cli-sandbox')) return false;
  return true;
}

function getProfileEditorSnapshot(){
  if (!profileEditorDraft) return '';
  const copy = JSON.parse(JSON.stringify(profileEditorDraft));
  delete copy.modified;
  delete copy.activatable;
  delete copy._forkKind;
  if (copy.toolPolicy && typeof copy.toolPolicy === 'object') {
    const mode = copy.toolPolicy.mode || 'all_except_disabled';
    copy.toolPolicy = {
      mode,
      tools: mode === 'allowlist' && Array.isArray(copy.toolPolicy.tools)
        ? [...new Set(copy.toolPolicy.tools)].sort()
        : []
    };
  }
  return stableStringify(copy);
}

function isProfileEditorDirty(){
  if (!profileEditorDraft) return false;
  if (profileDetailMode === 'fork') return true;
  if (profileDetailMode !== 'edit' || !profileEditorCleanSnapshot) return false;
  if (profileEditorDraft.builtIn) return false;
  if (typeof syncDraftFromEditorInputs === 'function') syncDraftFromEditorInputs();
  if (cliToolFormOpen) return true;
  return getProfileEditorSnapshot() !== profileEditorCleanSnapshot;
}

function discardUnsavedProfileChanges(opts){
  if (typeof closeCliToolDrawer === 'function') {
    closeCliToolDrawer({ skipRender: true });
  } else {
    cliToolFormOpen = false;
    cliToolEditIndex = -1;
    cliToolDraft = null;
  }
  if (profileDetailMode === 'fork') {
    const srcId = forkSourceProfileId;
    forkSourceProfileId = '';
    if (srcId && lastDashboard) {
      const st = getProfilesState(lastDashboard);
      const srcProf = st.profiles && st.profiles[srcId];
      if (srcProf) {
        profilesSelectorScope = srcProf.builtIn ? 'builtin' : 'custom';
        syncProfilesScopeSwitchUi();
        loadProfileIntoEditor(srcProf);
        if (!(opts && opts.skipRender)) {
          prevProfilesDrawerKey = '';
          renderProfilesDrawer(lastDashboard, { force: true });
        }
        return;
      }
    }
    closeProfileDetailDrawer({ skipRender: !!(opts && opts.skipRender) });
    return;
  }
  if (profileDetailMode === 'edit' && selectedProfileEditId) {
    const st = getProfilesState(lastDashboard);
    const liveMatch = st.profiles && st.profiles[selectedProfileEditId];
    if (liveMatch) {
      loadProfileIntoEditor(liveMatch);
      if (!(opts && opts.skipRender) && lastDashboard) {
        prevProfilesDrawerKey = '';
        renderProfilesDrawer(lastDashboard, { force: true });
      }
      return;
    }
    closeProfileDetailDrawer({ skipRender: !!(opts && opts.skipRender) });
  }
}

async function confirmDiscardUnsavedProfile(){
  if (!isProfileEditorDirty()) return true;
  const ok = await openConfirmModal({
    title: 'Discard Unsaved Changes?',
    body: 'You have unsaved changes to this profile. Discard them and continue?',
    confirmLabel: 'Discard Changes',
    variant: 'warn'
  });
  if (ok) discardUnsavedProfileChanges();
  return ok;
}

function discardCurrentProfileDraft(){
  if (!isProfileEditorDirty()) return;
  discardUnsavedProfileChanges();
  if (typeof showToast === 'function') showToast('Discarded unsaved profile changes.', 'info');
}

function syncProfileDirtyUi(d){
  if (typeof document === 'undefined') return;
  const src = d || (typeof lastDashboard !== 'undefined' ? lastDashboard : null);
  const st = getProfilesState(src);
  const activeId = st.activeProfileId || src?.profilesSummary?.activeProfileId || 'default';
  const saveBtn = document.getElementById('profSaveBtn');
  const discardBtn = document.getElementById('profDiscardBtn');
  const badgesEl = document.getElementById('profileEditorBadges');
  const isEdit = profileDetailMode === 'edit' && !!profileEditorDraft;
  const isFork = profileDetailMode === 'fork' && !!profileEditorDraft;

  if (isFork) {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.classList.add('is-dirty');
      saveBtn.title = 'Save this new custom profile';
    }
    if (discardBtn) {
      discardBtn.style.display = 'none';
      discardBtn.classList.add('is-slot-hidden');
      discardBtn.disabled = true;
      discardBtn.setAttribute('aria-hidden', 'true');
      discardBtn.tabIndex = -1;
    }
    return;
  }

  if (!isEdit || profileEditorDraft.builtIn) {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.classList.remove('is-dirty');
      saveBtn.title = '';
    }
    if (discardBtn) {
      discardBtn.style.display = 'none';
      discardBtn.classList.add('is-slot-hidden');
      discardBtn.disabled = true;
      discardBtn.setAttribute('aria-hidden', 'true');
      discardBtn.tabIndex = -1;
    }
    return;
  }

  const dirty = isProfileEditorDirty();
  const isActive = profileEditorDraft.id === activeId;
  if (saveBtn) {
    saveBtn.disabled = !dirty;
    saveBtn.classList.toggle('is-dirty', dirty);
    saveBtn.title = dirty ? 'Save changes to this profile' : 'No unsaved changes';
  }
  if (discardBtn) {
    discardBtn.style.display = 'inline-flex';
    discardBtn.classList.toggle('is-slot-hidden', !dirty);
    discardBtn.disabled = !dirty;
    discardBtn.setAttribute('aria-hidden', dirty ? 'false' : 'true');
    discardBtn.tabIndex = dirty ? 0 : -1;
  }
  if (badgesEl) {
    badgesEl.innerHTML =
      '<span class="pill custom">Custom</span>' +
      (isActive ? '<span class="pill ok">Active</span>' : '') +
      (dirty ? '<span class="pill warn-unsaved" id="profUnsavedBadge">Unsaved</span>' : '');
  }
}

function syncProfilesScopeSwitchUi(){
  const biBtn = document.getElementById('profTabBuiltIn');
  const cuBtn = document.getElementById('profTabCustom');
  const titleEl = document.getElementById('profilesSelectorTitle');
  const footEl = document.getElementById('profilesSelectorFoot');
  const isCustom = profilesSelectorScope === 'custom';
  if (biBtn) {
    biBtn.classList.toggle('active', !isCustom);
    biBtn.setAttribute('aria-selected', !isCustom ? 'true' : 'false');
  }
  if (cuBtn) {
    cuBtn.classList.toggle('active', isCustom);
    cuBtn.setAttribute('aria-selected', isCustom ? 'true' : 'false');
  }
  if (titleEl) titleEl.textContent = isCustom ? 'Custom' : 'Built In';
  if (footEl) footEl.style.display = isCustom ? 'block' : 'none';
}

function setProfilesSelectorScope(scope){
  const next = scope === 'custom' ? 'custom' : 'builtin';
  profilesSelectorScope = next;
  syncProfilesScopeSwitchUi();
  if (lastDashboard) {
    prevProfilesDrawerKey = '';
    renderProfilesDrawer(lastDashboard, { force: true });
  }
}

function syncProfileSelectorMarquees(){
  const listEl = document.getElementById('profilesList');
  if (!listEl || typeof listEl.querySelectorAll !== 'function') return;
  const run = () => {
    const items = listEl.querySelectorAll('.profile-selector-item');
    items.forEach((item) => {
      const box = item.querySelector('.profile-selector-name');
      const txt = item.querySelector('.profile-selector-name-text');
      if (!box || !txt) return;
      const overflow = Math.ceil((txt.scrollWidth || 0) - (box.clientWidth || 0));
      if (overflow > 1) {
        item.classList.add('is-overflowing');
        item.style.setProperty('--marquee-dist', '-' + (overflow + 8) + 'px');
        const dur = Math.max(4.2, Math.min(12, 2.6 + overflow / 24)).toFixed(2) + 's';
        item.style.setProperty('--marquee-dur', dur);
      } else {
        item.classList.remove('is-overflowing');
        item.style.removeProperty('--marquee-dist');
        item.style.removeProperty('--marquee-dur');
      }
    });
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  else run();
}

function ensureActiveProfileLoadedInEditor(d){
  if (!d) return;
  if (selectedProfileEditId || profileDetailMode || profileSelectionClearedByUser) return;
  const st = getProfilesState(d);
  const activeId = st.activeProfileId || d.profilesSummary?.activeProfileId || 'default';
  const activeProf = (st.profiles && st.profiles[activeId])
    || (Array.isArray(st.profilesList) ? st.profilesList.find(p => p.id === activeId) : null)
    || (Array.isArray(st.profilesList) ? st.profilesList[0] : null);
  if (activeProf && typeof loadProfileIntoEditor === 'function') {
    profilesSelectorScope = activeProf.builtIn ? 'builtin' : 'custom';
    syncProfilesScopeSwitchUi();
    loadProfileIntoEditor(activeProf);
    prevProfilesDrawerKey = '';
    renderProfilesDrawer(d, { force: true });
  }
}

async function refreshProfilesMetaFromApi(){
  try {
    const res = await apiFetch(withWsQuery('/api/profiles'));
    if (!res.ok) return;
    const d = await res.json();
    if (d && d.cliPathStatuses && typeof d.cliPathStatuses === 'object') {
      cliPathStatusesCache = d.cliPathStatuses;
    }
    if (lastDashboard && Array.isArray(d.replSessions)) {
      lastDashboard.replSessions = d.replSessions;
    }
    if (profileEditorDraft && profileEditorDraft.kind === 'cli_restricted') {
      const sub = document.getElementById('profCliSubpanel');
      const isRo = !!profileEditorDraft.builtIn && profileDetailMode !== 'fork';
      if (sub && !cliToolFormOpen) sub.innerHTML = renderCliToolsSubpanelInnerHtml(profileEditorDraft, lastDashboard, isRo);
    }
  } catch {}
}

function getProfilesState(d){
  if (d && d.profilesState && typeof d.profilesState === 'object') return d.profilesState;
  return { activeProfileId: 'default', autoSwitchByProject: false, projectDefaults: {}, profiles: {}, profilesList: [] };
}

function getDisableShellControlState(d){
  const sum = (d && d.profilesSummary) || {};
  const activeName = sum.activeProfileName || 'Default';
  const forcedOff = !!sum.activeProfileShellDisabled;
  if (forcedOff) {
    return {
      forcedOff: true,
      checked: true,
      disabled: true,
      badgeText: 'FORCE OFF',
      tip: 'Force General Shell OFF is enforced by active profile "' + activeName + '". Disable Shell Execution is locked ON and cannot be turned off while this profile enforces it.'
    };
  }
  return {
    forcedOff: false,
    checked: !!(d && d.disableShell),
    disabled: false,
    badgeText: '',
    tip: DEFAULT_DISABLE_SHELL_TIP
  };
}

function getReadOnlyControlState(d){
  const sum = (d && d.profilesSummary) || {};
  const activeName = sum.activeProfileName || 'Default';
  const forcedOn = !!sum.activeProfileReadOnly;
  if (forcedOn) {
    return {
      forcedOn: true,
      checked: true,
      disabled: true,
      badgeText: 'Forced ON by profile: ' + activeName,
      tip: 'Force Read-Only Mode is enforced by active profile "' + activeName + '". Read-Only Mode is locked ON and cannot be turned off while this profile enforces it.'
    };
  }
  return {
    forcedOn: false,
    checked: !!(d && d.readOnly),
    disabled: false,
    badgeText: '',
    tip: DEFAULT_READ_ONLY_TIP
  };
}

function renderProfilesBadge(d){
  if (!d) return;
  const shellState = getDisableShellControlState(d);
  const shellBadge = document.getElementById('shellProfileOverrideBadge');
  if (shellBadge) {
    if (shellState.forcedOff) {
      shellBadge.textContent = shellState.badgeText;
      shellBadge.style.display = 'inline-block';
    } else {
      shellBadge.textContent = '';
      shellBadge.style.display = 'none';
    }
  }
  const togShell = document.getElementById('togDisableShell');
  if (togShell) {
    togShell.checked = shellState.checked;
    togShell.disabled = shellState.disabled;
    const sw = document.getElementById('disableShellSwitch') || togShell.closest('.switch');
    if (sw) sw.classList.toggle('is-locked', shellState.disabled);
    const row = document.getElementById('disableShellRow') || togShell.closest('.toggle-item');
    if (row) row.setAttribute('data-tip', shellState.tip);
  }
  const roState = getReadOnlyControlState(d);
  const roBadge = document.getElementById('readOnlyProfileOverrideBadge');
  if (roBadge) {
    if (roState.forcedOn) {
      roBadge.textContent = roState.badgeText;
      roBadge.style.display = 'inline-block';
    } else {
      roBadge.textContent = '';
      roBadge.style.display = 'none';
    }
  }
  const togRo = document.getElementById('togReadOnly');
  if (togRo) {
    togRo.checked = roState.checked;
    togRo.disabled = roState.disabled;
    const sw = document.getElementById('readOnlySwitch') || togRo.closest('.switch');
    if (sw) sw.classList.toggle('is-locked', roState.disabled);
    const row = document.getElementById('readOnlyRow') || togRo.closest('.toggle-item');
    if (row) row.setAttribute('data-tip', roState.tip);
  }
}

function syncProfileHeaderButtons(d){
  const src = d || (typeof lastDashboard !== 'undefined' ? lastDashboard : null);
  const st = getProfilesState(src);
  const activeId = st.activeProfileId || src?.profilesSummary?.activeProfileId || 'default';
  const isEdit = profileDetailMode === 'edit' && !!profileEditorDraft;
  const isFork = profileDetailMode === 'fork' && !!profileEditorDraft;
  const actBtn = document.getElementById('profActivateBtn');
  const modBtn = document.getElementById('profModifyBtn');
  const cancelForkBtn = document.getElementById('profCancelForkBtn');
  const saveGroup = document.getElementById('profSaveGroup');
  const discardBtn = document.getElementById('profDiscardBtn');
  const saveBtn = document.getElementById('profSaveBtn');
  const dupBtn = document.getElementById('profDuplicateBtn');
  const delBtn = document.getElementById('profDeleteBtn');
  const badgesEl = document.getElementById('profileEditorBadges');

  if (!isEdit && !isFork) {
    if (actBtn) { actBtn.style.display = 'none'; actBtn.disabled = false; }
    if (modBtn) modBtn.style.display = 'none';
    if (cancelForkBtn) cancelForkBtn.style.display = 'none';
    if (saveGroup) saveGroup.style.display = 'none';
    if (discardBtn) {
      discardBtn.style.display = 'none';
      discardBtn.classList.add('is-slot-hidden');
      discardBtn.disabled = true;
      discardBtn.setAttribute('aria-hidden', 'true');
      discardBtn.tabIndex = -1;
    }
    if (saveBtn) { saveBtn.style.display = 'none'; saveBtn.disabled = false; saveBtn.classList.remove('is-dirty'); }
    if (dupBtn) dupBtn.style.display = 'none';
    if (delBtn) { delBtn.style.display = 'none'; delBtn.disabled = false; }
    if (badgesEl) badgesEl.innerHTML = '';
    return;
  }

  const p = profileEditorDraft;
  if (isFork) {
    if (actBtn) {
      actBtn.style.display = 'inline-flex';
      actBtn.disabled = false;
      actBtn.textContent = 'Activate';
      actBtn.title = 'Save and activate this custom profile for this workspace';
    }
    if (modBtn) modBtn.style.display = 'none';
    if (cancelForkBtn) cancelForkBtn.style.display = 'inline-flex';
    if (saveGroup) saveGroup.style.display = 'inline-flex';
    if (discardBtn) {
      discardBtn.style.display = 'none';
      discardBtn.classList.add('is-slot-hidden');
      discardBtn.disabled = true;
      discardBtn.setAttribute('aria-hidden', 'true');
      discardBtn.tabIndex = -1;
    }
    if (saveBtn) { saveBtn.style.display = 'inline-flex'; saveBtn.textContent = 'Save'; saveBtn.disabled = false; saveBtn.classList.add('is-dirty'); }
    if (dupBtn) dupBtn.style.display = 'none';
    if (delBtn) delBtn.style.display = 'none';
    if (badgesEl) {
      const forkBadge = p._forkKind === 'duplicate' ? 'New Copy' : 'New Fork';
      badgesEl.innerHTML = '<span class="pill custom">Custom</span><span class="pill info">' + forkBadge + '</span>';
    }
    return;
  }

  const isBuiltIn = !!p.builtIn;
  const isActive = p.id === activeId;
  const activatable = isProfileActivatableClient(p);

  if (actBtn) {
    if (!activatable) {
      actBtn.style.display = 'none';
      actBtn.disabled = true;
    } else {
      actBtn.style.display = 'inline-flex';
      actBtn.disabled = isActive;
      actBtn.textContent = isActive ? 'Active' : 'Activate';
      actBtn.title = isActive ? 'This profile is active for this workspace' : 'Activate this profile for this workspace';
    }
  }
  if (modBtn) {
    modBtn.style.display = isBuiltIn ? 'inline-flex' : 'none';
    modBtn.title = 'Create an editable custom fork from this built-in profile';
  }
  if (cancelForkBtn) cancelForkBtn.style.display = 'none';
  if (saveGroup) saveGroup.style.display = isBuiltIn ? 'none' : 'inline-flex';
  if (saveBtn) {
    saveBtn.style.display = isBuiltIn ? 'none' : 'inline-flex';
    saveBtn.textContent = 'Save';
  }
  if (dupBtn) {
    dupBtn.style.display = isBuiltIn ? 'none' : 'inline-flex';
  }
  if (delBtn) {
    delBtn.style.display = isBuiltIn ? 'none' : 'inline-flex';
    delBtn.disabled = false;
  }
  if (badgesEl) {
    badgesEl.innerHTML =
      (isBuiltIn
        ? '<span class="pill muted-pill">Built-in</span>'
        : '<span class="pill custom">Custom</span>') +
      (isActive ? '<span class="pill ok">Active</span>' : '');
  }
  syncProfileDirtyUi(src);
}

function openProfileDetailDrawer(mode){
  profileDetailMode = mode || '';
  const empty = document.getElementById('profileDetailEmpty');
  if (empty) empty.style.display = 'none';
  syncProfileHeaderButtons();
}

function closeProfileDetailDrawer(opts){
  if (typeof closeCliToolDrawer === 'function') closeCliToolDrawer({ skipRender: true });
  profileDetailMode = '';
  selectedProfileEditId = '';
  profileSelectionClearedByUser = !(opts && opts.allowAutoLoad);
  forkSourceProfileId = '';
  profileToolSearch = '';
  profileEditorDraft = null;
  profileEditorCleanSnapshot = '';
  cliToolFormOpen = false;
  cliToolEditIndex = -1;
  cliToolDraft = null;
  syncProfileHeaderButtons();
  const heading = document.getElementById('profileDetailHeading');
  if (heading) heading.textContent = 'Select a Profile';
  const idTag = document.getElementById('profileEditorIdTag');
  if (idTag) idTag.textContent = '';
  const creator = document.getElementById('newProfileCreator');
  if (creator) creator.style.display = 'none';
  const sec = document.getElementById('profileEditorSection');
  if (sec) sec.style.display = 'none';
  const body = document.getElementById('profileEditorBody');
  if (body) body.innerHTML = '';
  const empty = document.getElementById('profileDetailEmpty');
  if (empty) empty.style.display = 'block';
  if (!(opts && opts.skipRender) && lastDashboard) {
    prevProfilesDrawerKey = '';
    renderProfilesDrawer(lastDashboard, { force: true });
  }
}

function openNewProfilePanel(opts){
  if (!(opts && opts.force) && isProfileEditorDirty()) {
    confirmDiscardUnsavedProfile().then((ok) => {
      if (ok) openNewProfilePanel({ force: true });
    });
    return;
  }
  if (typeof closeCliToolDrawer === 'function') closeCliToolDrawer({ skipRender: true });
  profileSelectionClearedByUser = false;
  profilesSelectorScope = 'custom';
  syncProfilesScopeSwitchUi();
  selectedProfileEditId = '';
  forkSourceProfileId = '';
  profileToolSearch = '';
  profileEditorDraft = null;
  profileEditorCleanSnapshot = '';
  cliToolFormOpen = false;
  cliToolEditIndex = -1;
  cliToolDraft = null;
  const sec = document.getElementById('profileEditorSection');
  if (sec) sec.style.display = 'none';
  const body = document.getElementById('profileEditorBody');
  if (body) body.innerHTML = '';
  const heading = document.getElementById('profileDetailHeading');
  if (heading) heading.textContent = 'New Profile';
  const idTag = document.getElementById('profileEditorIdTag');
  if (idTag) idTag.textContent = '';
  const el = document.getElementById('newProfileCreator');
  if (el) el.style.display = 'flex';
  const inp = document.getElementById('newProfileNameInput');
  if (inp) inp.value = '';
  const cnt = document.getElementById('newProfileNameCount');
  if (cnt) cnt.textContent = '0/' + PROFILE_NAME_MAX_LEN;
  const descInp = document.getElementById('newProfileDescInput');
  if (descInp) descInp.value = '';
  const descCnt = document.getElementById('newProfileDescCount');
  if (descCnt) descCnt.textContent = '0/' + PROFILE_DESC_MAX_LEN;
  const kindSel = document.getElementById('newProfileKindSelect');
  if (kindSel) {
    kindSel.value = 'standard';
    if (typeof syncAppDropdownUi === 'function') syncAppDropdownUi(kindSel, 'standard');
  }
  openProfileDetailDrawer('create');
  if (lastDashboard) {
    prevProfilesDrawerKey = '';
    renderProfilesDrawer(lastDashboard, { force: true });
  }
  if (inp) inp.focus();
}

function startForkBuiltInProfile(){
  if (!profileEditorDraft || !profileEditorDraft.builtIn) return;
  if (typeof closeCliToolDrawer === 'function') closeCliToolDrawer({ skipRender: true });
  profileSelectionClearedByUser = false;
  const source = JSON.parse(JSON.stringify(profileEditorDraft));
  const st = getProfilesState(lastDashboard);
  const existing = st.profiles || {};
  const newId = generateCustomProfileId(existing);
  const forkName = (String(source.name || source.id) + ' - Fork').slice(0, PROFILE_NAME_MAX_LEN);
  const forkDesc = ('Modified from ' + String(source.name || source.id) + ' profile').slice(0, PROFILE_DESC_MAX_LEN);

  forkSourceProfileId = source.id;
  selectedProfileEditId = '';
  profileToolSearch = '';
  cliToolFormOpen = false;
  cliToolEditIndex = -1;
  cliToolDraft = null;

  profileEditorDraft = {
    ...source,
    id: newId,
    name: forkName,
    description: forkDesc,
    builtIn: false,
    modified: false,
    activatable: true
  };
  profileEditorCleanSnapshot = '';
  profilesSelectorScope = 'custom';
  syncProfilesScopeSwitchUi();
  profileDetailMode = 'fork';
  renderProfileEditor();
  if (lastDashboard) {
    prevProfilesDrawerKey = '';
    renderProfilesDrawer(lastDashboard, { force: true });
  }
  const nameInp = document.getElementById('profEditName');
  if (nameInp && typeof nameInp.focus === 'function') nameInp.focus();
}

function duplicateSelectedCustomProfile(opts){
  if (!profileEditorDraft || profileEditorDraft.builtIn || profileDetailMode !== 'edit') return;
  if (!(opts && opts.force) && isProfileEditorDirty()) {
    confirmDiscardUnsavedProfile().then((ok) => {
      if (ok) duplicateSelectedCustomProfile({ force: true });
    });
    return;
  }
  if (typeof closeCliToolDrawer === 'function') closeCliToolDrawer({ skipRender: true });
  profileSelectionClearedByUser = false;
  const source = JSON.parse(JSON.stringify(profileEditorDraft));
  const st = getProfilesState(lastDashboard);
  const existing = st.profiles || {};
  const newId = generateCustomProfileId(existing);
  const baseName = String(source.name || source.id).trim();
  const suffix = ' - Copy';
  const copyName = (baseName.slice(0, Math.max(1, PROFILE_NAME_MAX_LEN - suffix.length)) + suffix).slice(0, PROFILE_NAME_MAX_LEN);

  forkSourceProfileId = source.id;
  selectedProfileEditId = '';
  profileToolSearch = '';
  cliToolFormOpen = false;
  cliToolEditIndex = -1;
  cliToolDraft = null;

  profileEditorDraft = {
    ...source,
    id: newId,
    name: copyName,
    builtIn: false,
    modified: false,
    activatable: true,
    _forkKind: 'duplicate'
  };
  profileEditorCleanSnapshot = '';
  profilesSelectorScope = 'custom';
  syncProfilesScopeSwitchUi();
  profileDetailMode = 'fork';
  renderProfileEditor();
  if (lastDashboard) {
    prevProfilesDrawerKey = '';
    renderProfilesDrawer(lastDashboard, { force: true });
  }
  const nameInp = document.getElementById('profEditName');
  if (nameInp && typeof nameInp.focus === 'function') {
    nameInp.focus();
    if (typeof nameInp.select === 'function') nameInp.select();
  }
}

function cancelForkBuiltInProfile(){
  if (typeof closeCliToolDrawer === 'function') closeCliToolDrawer({ skipRender: true });
  const srcId = forkSourceProfileId;
  forkSourceProfileId = '';
  if (srcId && lastDashboard) {
    const st = getProfilesState(lastDashboard);
    const srcProf = st.profiles && st.profiles[srcId];
    if (srcProf) {
      profilesSelectorScope = srcProf.builtIn ? 'builtin' : 'custom';
      syncProfilesScopeSwitchUi();
      loadProfileIntoEditor(srcProf);
      prevProfilesDrawerKey = '';
      renderProfilesDrawer(lastDashboard, { force: true });
      return;
    }
  }
  closeProfileDetailDrawer();
}

function setProfileEditorMsg(text, isOk){
  if (!text) return;
  const kind = isOk === 'warn' ? 'warn' : (isOk === 'info' ? 'info' : (isOk ? 'ok' : 'err'));
  if (typeof showToast === 'function') showToast(String(text), kind);
}

function renderProfilesDrawer(d, opts){
  if (!d) return;
  const st = getProfilesState(d);
  const sum = d.profilesSummary || {};
  const allList = Array.isArray(st.profilesList) && st.profilesList.length
    ? st.profilesList
    : Object.values(st.profiles || {});
  const isCustomTab = profilesSelectorScope === 'custom';
  const filteredList = allList.filter(p => (isCustomTab ? !p.builtIn : !!p.builtIn));
  const activeId = st.activeProfileId || sum.activeProfileId || 'default';

  syncProfilesScopeSwitchUi();

  const replList = Array.isArray(d.replSessions) ? d.replSessions : [];
  const disabledToolNames = (Array.isArray(d.allTools) ? d.allTools : []).filter(t => t && t.disabled).map(t => t.name);
  const key = JSON.stringify([profilesSelectorScope, activeId, d.toolsCount, d.disableShell, d.readOnly, filteredList, selectedProfileEditId, profileDetailMode, replList, disabledToolNames]);
  if (!(opts && opts.force) && key === prevProfilesDrawerKey) return;
  prevProfilesDrawerKey = key;

  const cntEl = document.getElementById('profilesMetaCount');
  if (cntEl) cntEl.textContent = String(filteredList.length);

  const checkSvg = '<span class="profile-active-check" aria-label="Active"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg></span>';

  const listEl = document.getElementById('profilesList');
  if (listEl) {
    if (!filteredList.length) {
      listEl.innerHTML = '<div class="profile-selector-empty">' +
        (isCustomTab
          ? 'No custom profiles yet. Click <strong>+ New Profile</strong> below or <strong>Modify</strong> a built-in profile.'
          : 'No built-in profiles found.') +
        '</div>';
    } else {
      listEl.innerHTML = filteredList.map(p => {
        const isActive = p.id === activeId;
        const isSelected = profileDetailMode === 'edit' && p.id === selectedProfileEditId;
        return '<button type="button" role="option" aria-selected="' + (isSelected ? 'true' : 'false') + '" class="profile-selector-item' + (isActive ? ' is-active' : '') + (isSelected ? ' is-selected' : '') + '" data-profile-select="' + esc(p.id) + '" title="' + esc(p.name) + '">' +
          '<span class="profile-selector-name"><span class="profile-selector-name-text">' + esc(p.name) + '</span></span>' +
          (isActive ? checkSvg : '') +
          '</button>';
      }).join('');
      syncProfileSelectorMarquees();
    }
    syncProfileScrollBlurs(listEl);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => syncProfileScrollBlurs(listEl));
  }

  if (profileDetailMode === 'fork') {
    syncProfileHeaderButtons(d);
    refreshProfileToolMatrixOnly();
    return;
  }

  if (selectedProfileEditId) {
    const liveMatch = (st.profiles && st.profiles[selectedProfileEditId]) || null;
    if (!liveMatch) {
      closeProfileDetailDrawer({ skipRender: true });
    } else if (!profileEditorDraft || profileEditorDraft.id !== selectedProfileEditId) {
      loadProfileIntoEditor(liveMatch);
    } else {
      profileEditorDraft.modified = false;
      profileEditorDraft.activatable = liveMatch.activatable;
      syncProfileHeaderButtons(d);
      refreshProfileToolMatrixOnly();
      if (profileEditorDraft.kind === 'cli_restricted') {
        const sub = document.getElementById('profCliSubpanel');
        if (sub && !cliToolFormOpen) {
          sub.innerHTML = renderCliToolsSubpanelInnerHtml(profileEditorDraft, d, !!profileEditorDraft.builtIn);
        }
      }
    }
  } else {
    syncProfileHeaderButtons(d);
  }
}

function loadProfileIntoEditor(profile){
  if (!profile) return;
  if (typeof closeCliToolDrawer === 'function') closeCliToolDrawer({ skipRender: true });
  profileSelectionClearedByUser = false;
  selectedProfileEditId = profile.id;
  forkSourceProfileId = '';
  profileToolSearch = '';
  profileEditorDraft = JSON.parse(JSON.stringify(profile));
  cliToolFormOpen = false;
  cliToolEditIndex = -1;
  cliToolDraft = null;
  if (!profileEditorDraft.toolPolicy) profileEditorDraft.toolPolicy = { mode: 'all_except_disabled', tools: [] };
  if (profileEditorDraft.kind === 'csharp' && !profileEditorDraft.csharpConfig) {
    profileEditorDraft.csharpConfig = { dotnetPath: 'dotnet', defaultConfiguration: 'Debug', defaultTarget: '' };
  }
  if (profileEditorDraft.kind === 'rust' && !profileEditorDraft.rustConfig) {
    profileEditorDraft.rustConfig = { cargoPath: 'cargo', defaultRelease: false, defaultManifestPath: '', allTargets: false };
  }
  if (profileEditorDraft.kind === 'node' && !profileEditorDraft.nodeConfig) {
    profileEditorDraft.nodeConfig = { packageManager: 'npm', pmPath: '', nodePath: 'node', defaultWorkspaceDir: '' };
  }
  if (profileEditorDraft.kind === 'python' && !profileEditorDraft.pythonConfig) {
    profileEditorDraft.pythonConfig = { pythonPath: 'python', defaultTestPath: '', typechecker: 'pyright' };
  }
  if (profileEditorDraft.kind === 'cli_restricted' && !Array.isArray(profileEditorDraft.cliTools)) {
    profileEditorDraft.cliTools = [];
  }
  profileDetailMode = 'edit';
  profileEditorCleanSnapshot = getProfileEditorSnapshot();
  renderProfileEditor();
  if (profileEditorDraft.kind === 'cli_restricted') {
    refreshProfilesMetaFromApi();
  }
}

function getEligibleToolsForDraft(draft, d){
  const allTools = (d && Array.isArray(d.allTools)) ? d.allTools : [];
  return allTools.filter(t => !Array.isArray(t.profileKinds) || t.profileKinds.includes(draft.kind));
}

function getEffectiveAllowSet(draft, eligible){
  const mode = draft.toolPolicy?.mode || 'all_except_disabled';
  if (mode !== 'allowlist') {
    return new Set(eligible.map(t => t.name));
  }
  return new Set(Array.isArray(draft.toolPolicy?.tools) ? draft.toolPolicy.tools : []);
}

function getSortedEligibleTools(draft, d){
  const eligible = getEligibleToolsForDraft(draft, d);
  const cats = (d && Array.isArray(d.toolCategories))
    ? d.toolCategories
    : ['File Read', 'File Write', 'Git', 'Web', 'Shell', 'C# / .NET', 'Rust / Cargo', 'Node.js / TS', 'Python', 'CLI', 'Workflow'];
  const catRank = new Map();
  cats.forEach((c, idx) => catRank.set(c, idx));
  return eligible
    .map((t, idx) => ({ t, idx, rank: catRank.has(t.category) ? catRank.get(t.category) : cats.length }))
    .sort((a, b) => (a.rank - b.rank) || (a.idx - b.idx))
    .map(x => x.t);
}

function renderProfileToolMatrixGridHtml(draft, d, isReadOnly){
  const eligible = getSortedEligibleTools(draft, d);
  const cats = (d && Array.isArray(d.toolCategories)) ? d.toolCategories : ['File Read', 'File Write', 'Git', 'Web', 'Shell', 'C# / .NET', 'Rust / Cargo', 'Node.js / TS', 'Python', 'CLI', 'Workflow'];
  const allowSet = getEffectiveAllowSet(draft, eligible);
  const readOnly = !!isReadOnly;
  const disAttr = readOnly ? ' disabled' : '';

  const usedCats = [];
  for (const c of cats) if (eligible.some(t => t.category === c)) usedCats.push(c);
  for (const t of eligible) if (!usedCats.includes(t.category || 'Other')) usedCats.push(t.category || 'Other');

  const labels = (d && d.toolLabels) || {};
  const friendlyOf = (t) => (t && (t.friendlyName || labels[t.name])) || '';
  const q = String(profileToolSearch || '').trim();
  const isMatch = (t) => !q || matchesToolSearch(t, friendlyOf(t), q);

  const forceReadOnly = draft.readOnlyOverride === 'force_read_only';
  const hasDetachableTool = eligible.some(x => (x.profileExec || x.name === 'run_preset' || x.name === 'execute') && allowSet.has(x.name));

  const renderToolItem = (t) => {
    const isChecked = allowSet.has(t.name);
    const matched = isMatch(t);
    const roBlocked = forceReadOnly && !!(t.write || t.shell || t.profileExec);
    const shellBlocked = draft.shellPolicy === 'disabled' && (t.name === 'execute_command' || (t.name === 'background_job' && !hasDetachableTool));
    const statusBadge = t.disabled
      ? '<span class="pill err" title="Currently disabled globally in Registered Tools">global off</span>'
      : (roBlocked
        ? '<span class="pill muted-pill" title="Blocked by Force Read-Only Mode">read-only</span>'
        : (shellBlocked ? '<span class="pill muted-pill" title="Blocked by Force General Shell OFF">shell off</span>' : ''));
    const itemCls = 'profile-tool-item' +
      (isChecked ? ' is-checked' : '') +
      (t.disabled ? ' is-disabled' : '') +
      (readOnly ? ' is-readonly' : '') +
      (!matched ? ' is-filter-muted' : '');
    const fn = friendlyOf(t);
    const primaryLabel = (fn && fn !== t.name) ? fn : t.name;
    const showRawSub = !!(fn && fn !== t.name);
    const tip = fn ? (fn + (t.summary ? ' — ' + t.summary : '')) : (t.summary ? (t.name + ' — ' + t.summary) : t.name);
    return '<label class="' + itemCls + '" title="' + esc(tip) + '">' +
      '<span class="profile-tool-item-left">' +
        toolIconSvg(t.name) +
        '<span class="profile-tool-item-text">' +
          '<span class="profile-tool-item-title">' + esc(primaryLabel) + '</span>' +
          (showRawSub ? '<span class="profile-tool-item-name">' + esc(t.name) + '</span>' : '') +
        '</span>' +
      '</span>' +
      '<span class="profile-tool-item-right">' +
        statusBadge +
        '<input type="checkbox" data-prof-matrix-tool="' + esc(t.name) + '"' + (isChecked ? ' checked' : '') + disAttr + '>' +
      '</span>' +
      '</label>';
  };

  const catEntries = usedCats.map(cat => {
    const inCatAll = eligible.filter(t => (t.category || 'Other') === cat);
    const matchedInCat = q ? inCatAll.filter(isMatch) : inCatAll;
    const orderedInCat = q ? [...matchedInCat, ...inCatAll.filter(t => !isMatch(t))] : inCatAll;
    return { cat, inCatAll, orderedInCat, hasMatch: matchedInCat.length > 0 };
  });
  const orderedCats = q
    ? [...catEntries.filter(c => c.hasMatch), ...catEntries.filter(c => !c.hasMatch)]
    : catEntries;

  const groupsHtml = orderedCats.map(({ cat, inCatAll, orderedInCat, hasMatch }) => {
    if (!inCatAll.length) return '';
    const checkedCnt = inCatAll.filter(t => allowSet.has(t.name)).length;
    const allOn = inCatAll.length > 0 && checkedCnt === inCatAll.length;
    const catCls = CATEGORY_ICON_CLASS[cat] ? ' cat-' + CATEGORY_ICON_CLASS[cat] : '';
    const grpCls = 'profile-tool-group' + (q && !hasMatch ? ' is-filter-muted' : '');
    const toggleBtn = !readOnly
      ? '<button type="button" class="profile-tool-group-toggle' + (allOn ? ' is-all' : '') + '" data-prof-matrix-cat="' + esc(cat) + '" data-prof-matrix-next="' + (allOn ? '0' : '1') + '" title="' + (allOn ? 'Disable all ' : 'Enable all ') + esc(cat) + ' tools">' + (allOn ? 'Clear' : 'Enable all') + '</button>'
      : '';
    return '<div class="' + grpCls + '" data-tool-group="' + esc(cat) + '">' +
      '<div class="profile-tool-group-hdr' + catCls + '">' +
        '<div class="profile-tool-group-title">' +
          '<span>' + esc(cat) + '</span>' +
          '<span class="profile-tool-group-cnt">' + checkedCnt + '/' + inCatAll.length + '</span>' +
        '</div>' +
        toggleBtn +
      '</div>' +
      '<div class="profile-tool-grid">' + orderedInCat.map(renderToolItem).join('') + '</div>' +
    '</div>';
  }).filter(Boolean).join('');

  if (!groupsHtml) {
    return '<div class="muted" style="padding:18px 8px;text-align:center;font-size:12px;">No tools match "' + esc(q) + '".</div>';
  }
  return '<div class="profile-tool-groups">' + groupsHtml + '</div>';
}

function clearProfileToolSearch(){
  profileToolSearch = '';
  if (typeof document !== 'undefined') {
    const inp = document.getElementById('profToolSearchInput');
    if (inp) {
      inp.value = '';
      if (typeof inp.focus === 'function') inp.focus();
    }
    const clearBtn = document.getElementById('profToolSearchClearBtn');
    if (clearBtn) clearBtn.style.display = 'none';
  }
  refreshProfileToolMatrixOnly();
}

function renderProfileToolMatrixHtml(draft, d, isReadOnly){
  const mode = draft.toolPolicy?.mode || 'all_except_disabled';
  const readOnly = !!isReadOnly;
  const disAttr = readOnly ? ' disabled' : '';
  const allEligibleChecked = mode !== 'allowlist';
  const hasSearch = !!String(profileToolSearch || '').length;

  return '<div class="tool-access-toolbar">' +
      '<div class="tool-access-toolbar-left">' +
        '<label class="check-pill prof-all-eligible-check">' +
          '<input type="checkbox" id="profToolAllEligibleCb"' + (allEligibleChecked ? ' checked' : '') + disAttr + '>' +
          '<span>All Eligible</span>' +
        '</label>' +
        (!readOnly
          ? '<button type="button" class="btn" style="padding:4px 9px;font-size:11px;" data-prof-matrix-clear="1">Clear</button>'
          : '') +
      '</div>' +
      '<div class="tool-access-toolbar-right">' +
        '<div class="search-input-wrap">' +
          '<input type="search" id="profToolSearchInput" class="input-text tool-access-search" placeholder="Filter tools…" value="' + esc(profileToolSearch) + '">' +
          '<button type="button" id="profToolSearchClearBtn" class="search-clear-btn" aria-label="Clear tool filter" title="Clear filter" style="display:' + (hasSearch ? 'inline-flex' : 'none') + ';" onclick="clearProfileToolSearch()">' +
            '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>' +
          '</button>' +
        '</div>' +
      '</div>' +
    '</div>' +
    '<div id="profToolMatrixInner">' + renderProfileToolMatrixGridHtml(draft, d, readOnly) + '</div>';
}

function refreshProfileToolMatrixOnly(){
  if (!profileEditorDraft) return;
  const isReadOnly = !!profileEditorDraft.builtIn && profileDetailMode !== 'fork';
  const mode = profileEditorDraft.toolPolicy?.mode || 'all_except_disabled';
  const allCb = document.getElementById('profToolAllEligibleCb');
  if (allCb) allCb.checked = mode !== 'allowlist';
  const inner = document.getElementById('profToolMatrixInner');
  if (inner) {
    inner.innerHTML = renderProfileToolMatrixGridHtml(profileEditorDraft, lastDashboard, isReadOnly);
  }
  syncProfileDirtyUi();
  syncProfileScrollBlurs();
}

function renderProfileEditor(){
  const sec = document.getElementById('profileEditorSection');
  const body = document.getElementById('profileEditorBody');
  const heading = document.getElementById('profileDetailHeading');
  const idTag = document.getElementById('profileEditorIdTag');
  const creator = document.getElementById('newProfileCreator');
  if (!sec || !body) return;
  if (!profileEditorDraft) {
    sec.style.display = 'none';
    body.innerHTML = '';
    syncProfileHeaderButtons();
    return;
  }
  const p = profileEditorDraft;
  const isFork = profileDetailMode === 'fork';
  const isReadOnly = !!p.builtIn && !isFork;
  const disAttr = isReadOnly ? ' disabled' : '';

  if (creator) creator.style.display = 'none';
  sec.style.display = 'block';
  sec.classList.toggle('profile-editor-readonly', isReadOnly);
  if (heading) heading.textContent = p.name || 'Untitled Profile';
  if (idTag) idTag.textContent = p.id;

  let kindSettingsHtml = '';
  if (p.kind === 'csharp') {
    kindSettingsHtml =
      '<div class="sec-section">' +
        '<div class="sec-title"><span style="color:var(--gold);">C# / .NET Settings</span></div>' +
        '<div class="profile-editor-fields">' +
          '<div>' +
            '<label class="profile-field-label" for="profEditDotnetPath">dotnet Executable Path</label>' +
            '<div class="input-row">' +
              '<input type="text" class="input-text mono" id="profEditDotnetPath" maxlength="500" value="' + esc(p.csharpConfig?.dotnetPath || 'dotnet') + '" placeholder="dotnet or full path to dotnet.exe"' + disAttr + '>' +
              (!isReadOnly ? '<button type="button" class="btn" style="padding:0 12px;font-size:11.5px;" onclick="browseProfileDotnetPath(this)">Browse</button>' : '') +
            '</div>' +
          '</div>' +
          '<div class="preset-form-row">' +
            '<div style="flex:0 0 150px;">' +
              '<label class="profile-field-label" for="profEditDotnetCfg">Default Configuration</label>' +
              renderAppDropdownHtml({
                id: 'profEditDotnetCfg',
                value: p.csharpConfig?.defaultConfiguration || 'Debug',
                disabled: isReadOnly,
                ariaLabel: 'Default Configuration',
                options: [
                  { value: 'Debug', label: 'Debug' },
                  { value: 'Release', label: 'Release' }
                ]
              }) +
            '</div>' +
            '<div style="flex:1;min-width:170px;">' +
              '<label class="profile-field-label" for="profEditDotnetTarget">Default .sln / .csproj (optional)</label>' +
              '<input type="text" class="input-text mono" id="profEditDotnetTarget" maxlength="300" value="' + esc(p.csharpConfig?.defaultTarget || '') + '" placeholder="e.g. App.sln or src/App.csproj"' + disAttr + '>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
  } else if (p.kind === 'rust') {
    kindSettingsHtml =
      '<div class="sec-section">' +
        '<div class="sec-title"><span style="color:var(--ico-rust);">Rust / Cargo Settings</span></div>' +
        '<div class="profile-editor-fields">' +
          '<div>' +
            '<label class="profile-field-label" for="profEditCargoPath">cargo Executable Path</label>' +
            '<div class="input-row">' +
              '<input type="text" class="input-text mono" id="profEditCargoPath" maxlength="500" value="' + esc(p.rustConfig?.cargoPath || 'cargo') + '" placeholder="cargo or full path to cargo.exe"' + disAttr + '>' +
              (!isReadOnly ? '<button type="button" class="btn" style="padding:0 12px;font-size:11.5px;" onclick="browseProfilePathInput(\'profEditCargoPath\', this, \'cargo\')">Browse</button>' : '') +
            '</div>' +
          '</div>' +
          '<div>' +
            '<label class="profile-field-label" for="profEditRustManifest">Default Cargo.toml (optional)</label>' +
            '<input type="text" class="input-text mono" id="profEditRustManifest" maxlength="300" value="' + esc(p.rustConfig?.defaultManifestPath || '') + '" placeholder="e.g. Cargo.toml or crates/app/Cargo.toml"' + disAttr + '>' +
          '</div>' +
          '<div class="toggle-group">' +
            '<div class="toggle-item" style="padding:6px 0;">' +
              '<div class="toggle-meta">' +
                '<div class="t-title">Default to --release</div>' +
                '<div class="t-desc">Run cargo check, build, and test in release mode unless overridden per call</div>' +
              '</div>' +
              '<label class="switch"><input type="checkbox" id="profEditRustRelease"' + (p.rustConfig?.defaultRelease ? ' checked' : '') + disAttr + '><span class="slider"></span></label>' +
            '</div>' +
            '<div class="toggle-item" style="padding:6px 0;">' +
              '<div class="toggle-meta">' +
                '<div class="t-title">Default to --all-targets</div>' +
                '<div class="t-desc">Include tests, benches, and examples in cargo check and cargo clippy</div>' +
              '</div>' +
              '<label class="switch"><input type="checkbox" id="profEditRustAllTargets"' + (p.rustConfig?.allTargets ? ' checked' : '') + disAttr + '><span class="slider"></span></label>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
  } else if (p.kind === 'node') {
    const pm = p.nodeConfig?.packageManager || 'npm';
    kindSettingsHtml =
      '<div class="sec-section">' +
        '<div class="sec-title"><span style="color:var(--ico-node);">Node.js / TS Settings</span></div>' +
        '<div class="profile-editor-fields">' +
          '<div class="preset-form-row">' +
            '<div style="flex:0 0 150px;">' +
              '<label class="profile-field-label" for="profEditNodePm">Package Manager</label>' +
              renderAppDropdownHtml({
                id: 'profEditNodePm',
                value: pm,
                disabled: isReadOnly,
                ariaLabel: 'Package Manager',
                options: [
                  { value: 'npm', label: 'npm' },
                  { value: 'pnpm', label: 'pnpm' },
                  { value: 'yarn', label: 'yarn' },
                  { value: 'bun', label: 'bun' }
                ]
              }) +
            '</div>' +
            '<div style="flex:1;min-width:170px;">' +
              '<label class="profile-field-label" for="profEditNodeDir">Default Workspace Subdir (optional)</label>' +
              '<input type="text" class="input-text mono" id="profEditNodeDir" maxlength="300" value="' + esc(p.nodeConfig?.defaultWorkspaceDir || '') + '" placeholder="e.g. packages/web"' + disAttr + '>' +
            '</div>' +
          '</div>' +
          '<div>' +
            '<label class="profile-field-label" for="profEditNodePath">Node Executable Path</label>' +
            '<div class="input-row">' +
              '<input type="text" class="input-text mono" id="profEditNodePath" maxlength="500" value="' + esc(p.nodeConfig?.nodePath || 'node') + '" placeholder="node or full path to node.exe"' + disAttr + '>' +
              (!isReadOnly ? '<button type="button" class="btn" style="padding:0 12px;font-size:11.5px;" onclick="browseProfilePathInput(\'profEditNodePath\', this, \'node\')">Browse</button>' : '') +
            '</div>' +
          '</div>' +
          '<div>' +
            '<label class="profile-field-label" for="profEditNodePmPath">Package Manager Path Override (optional)</label>' +
            '<div class="input-row">' +
              '<input type="text" class="input-text mono" id="profEditNodePmPath" maxlength="500" value="' + esc(p.nodeConfig?.pmPath || '') + '" placeholder="Leave blank to resolve from PATH"' + disAttr + '>' +
              (!isReadOnly ? '<button type="button" class="btn" style="padding:0 12px;font-size:11.5px;" onclick="browseProfilePathInput(\'profEditNodePmPath\', this, \'package manager\')">Browse</button>' : '') +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
  } else if (p.kind === 'python') {
    const tc = p.pythonConfig?.typechecker || 'pyright';
    kindSettingsHtml =
      '<div class="sec-section">' +
        '<div class="sec-title"><span style="color:var(--ico-python);">Python Settings</span></div>' +
        '<div class="profile-editor-fields">' +
          '<div>' +
            '<label class="profile-field-label" for="profEditPythonPath">Python Executable Path (system or .venv)</label>' +
            '<div class="input-row">' +
              '<input type="text" class="input-text mono" id="profEditPythonPath" maxlength="500" value="' + esc(p.pythonConfig?.pythonPath || 'python') + '" placeholder="python or full path to .venv python"' + disAttr + '>' +
              (!isReadOnly ? '<button type="button" class="btn" style="padding:0 12px;font-size:11.5px;" onclick="browseProfilePathInput(\'profEditPythonPath\', this, \'python\')">Browse</button>' : '') +
            '</div>' +
          '</div>' +
          '<div class="preset-form-row">' +
            '<div style="flex:0 0 150px;">' +
              '<label class="profile-field-label" for="profEditPythonTc">Default Typechecker</label>' +
              renderAppDropdownHtml({
                id: 'profEditPythonTc',
                value: tc,
                disabled: isReadOnly,
                ariaLabel: 'Default Typechecker',
                options: [
                  { value: 'pyright', label: 'pyright' },
                  { value: 'mypy', label: 'mypy' }
                ]
              }) +
            '</div>' +
            '<div style="flex:1;min-width:170px;">' +
              '<label class="profile-field-label" for="profEditPythonTestPath">Default Test Path (optional)</label>' +
              '<input type="text" class="input-text mono" id="profEditPythonTestPath" maxlength="300" value="' + esc(p.pythonConfig?.defaultTestPath || '') + '" placeholder="e.g. tests"' + disAttr + '>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
  } else if (p.kind === 'cli_restricted') {
    kindSettingsHtml =
      '<div class="sec-section">' +
        '<div class="sec-title"><span style="color:var(--ico-cli);">CLI Sandbox Settings</span></div>' +
        '<div class="profile-editor-fields' + (isReadOnly ? ' is-readonly' : '') + '" id="profCliSubpanel">' + renderCliToolsSubpanelInnerHtml(p, lastDashboard, isReadOnly) + '</div>' +
      '</div>';
  }

  const topBannerHtml = (isReadOnly && (p.id === 'cli-sandbox' || p.kind === 'cli_restricted'))
    ? '<div class="profile-readonly-note profile-top-banner">Built-in <strong>CLI Sandbox</strong> is a read-only template with no executables and cannot be activated directly. Click <strong>Modify</strong> above to fork it into a custom profile and add local CLI tools.</div>'
    : '';

  body.innerHTML =
    topBannerHtml +
    '<div class="sec-section">' +
      '<div class="sec-title"><span>Profile Details</span></div>' +
      '<div class="profile-editor-fields">' +
        '<div>' +
          '<div class="profile-field-head">' +
            '<label class="profile-field-label" for="profEditName" style="margin-bottom:0;">Name</label>' +
            '<span class="mono muted" id="profEditNameCount" style="font-size:10.5px;">' + String(p.name || '').length + '/' + PROFILE_NAME_MAX_LEN + '</span>' +
          '</div>' +
          '<input type="text" class="input-text" id="profEditName" maxlength="' + PROFILE_NAME_MAX_LEN + '" value="' + esc(p.name) + '"' + disAttr + '>' +
        '</div>' +
        '<div>' +
          '<div class="profile-field-head">' +
            '<label class="profile-field-label" for="profEditDesc" style="margin-bottom:0;">Description</label>' +
            '<span class="mono muted" id="profEditDescCount" style="font-size:10.5px;">' + String(p.description || '').length + '/' + PROFILE_DESC_MAX_LEN + '</span>' +
          '</div>' +
          '<textarea class="input-text profile-desc-textarea" id="profEditDesc" maxlength="' + PROFILE_DESC_MAX_LEN + '" rows="3" placeholder="Describe when to use this profile"' + disAttr + '>' + esc(p.description || '') + '</textarea>' +
        '</div>' +
      '</div>' +
    '</div>' +
    '<div class="sec-section">' +
      '<div class="sec-title"><span>General Settings</span></div>' +
      '<div class="toggle-group">' +
        '<div class="toggle-item" style="padding:6px 0;">' +
          '<div class="toggle-meta">' +
            '<div class="t-title">Force General Shell OFF</div>' +
            '<div class="t-desc">Blocks execute_command &amp; background_job(start) even when Dashboard Shell is ON</div>' +
          '</div>' +
          '<label class="switch"><input type="checkbox" id="profEditShellDisabled"' + (p.shellPolicy === 'disabled' ? ' checked' : '') + disAttr + '><span class="slider"></span></label>' +
        '</div>' +
        '<div class="toggle-item" style="padding:6px 0;">' +
          '<div class="toggle-meta">' +
            '<div class="t-title">Force Read-Only Mode</div>' +
            '<div class="t-desc">Blocks all file writes and command execution while this profile is active</div>' +
          '</div>' +
          '<label class="switch"><input type="checkbox" id="profEditReadOnly"' + (p.readOnlyOverride === 'force_read_only' ? ' checked' : '') + disAttr + '><span class="slider"></span></label>' +
        '</div>' +
      '</div>' +
    '</div>' +
    kindSettingsHtml +
    '<div class="sec-section">' +
      '<div class="sec-title"><span>Tool Access</span></div>' +
      '<div class="profile-editor-fields" id="profToolMatrixBody">' + renderProfileToolMatrixHtml(p, lastDashboard, isReadOnly) + '</div>' +
    '</div>';
  openProfileDetailDrawer(isFork ? 'fork' : 'edit');
  syncProfileScrollBlurs();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => syncProfileScrollBlurs());
}

function syncDraftFromEditorInputs(){
  if (!profileEditorDraft) return;
  if (profileEditorDraft.builtIn && profileDetailMode !== 'fork') return;
  const nameEl = document.getElementById('profEditName');
  const descEl = document.getElementById('profEditDesc');
  const shellEl = document.getElementById('profEditShellDisabled');
  const roEl = document.getElementById('profEditReadOnly');
  if (nameEl) profileEditorDraft.name = nameEl.value.trim();
  if (descEl) profileEditorDraft.description = descEl.value.trim();
  if (shellEl) profileEditorDraft.shellPolicy = shellEl.checked ? 'disabled' : 'inherit';
  if (roEl) profileEditorDraft.readOnlyOverride = roEl.checked ? 'force_read_only' : 'inherit';
  if (profileEditorDraft.kind === 'csharp') {
    const dp = document.getElementById('profEditDotnetPath');
    const dc = document.getElementById('profEditDotnetCfg');
    const dt = document.getElementById('profEditDotnetTarget');
    profileEditorDraft.csharpConfig = {
      dotnetPath: dp ? dp.value.trim() : 'dotnet',
      defaultConfiguration: dc ? dc.value : 'Debug',
      defaultTarget: dt ? dt.value.trim() : ''
    };
  } else if (profileEditorDraft.kind === 'rust') {
    const cp = document.getElementById('profEditCargoPath');
    const rm = document.getElementById('profEditRustManifest');
    const rr = document.getElementById('profEditRustRelease');
    const ra = document.getElementById('profEditRustAllTargets');
    profileEditorDraft.rustConfig = {
      cargoPath: cp ? cp.value.trim() : 'cargo',
      defaultRelease: !!(rr && rr.checked),
      defaultManifestPath: rm ? rm.value.trim() : '',
      allTargets: !!(ra && ra.checked)
    };
  } else if (profileEditorDraft.kind === 'node') {
    const pm = document.getElementById('profEditNodePm');
    const pmp = document.getElementById('profEditNodePmPath');
    const np = document.getElementById('profEditNodePath');
    const nd = document.getElementById('profEditNodeDir');
    profileEditorDraft.nodeConfig = {
      packageManager: pm ? pm.value : 'npm',
      pmPath: pmp ? pmp.value.trim() : '',
      nodePath: np ? np.value.trim() : 'node',
      defaultWorkspaceDir: nd ? nd.value.trim() : ''
    };
  } else if (profileEditorDraft.kind === 'python') {
    const pp = document.getElementById('profEditPythonPath');
    const pt = document.getElementById('profEditPythonTestPath');
    const tc = document.getElementById('profEditPythonTc');
    profileEditorDraft.pythonConfig = {
      pythonPath: pp ? pp.value.trim() : 'python',
      defaultTestPath: pt ? pt.value.trim() : '',
      typechecker: tc ? tc.value : 'pyright'
    };
  }
  if (cliToolFormOpen) syncCliToolDraftFromInputs();
}

async function browseProfileDotnetPath(btn){
  return browseProfilePathInput('profEditDotnetPath', btn, 'dotnet');
}

async function browseProfilePathInput(inputId, btn, label){
  if (btn) btn.disabled = true;
  setProfileEditorMsg('');
  try {
    const curPath = (document.getElementById(inputId)?.value || '').trim();
    const res = await apiFetch('/api/pick-file', {
      method: 'POST',
      json: curPath && /[\\/]/.test(curPath) ? { workspaceId: selectedWorkspaceId, initialDir: curPath } : { workspaceId: selectedWorkspaceId }
    });
    const d = await res.json();
    if (res.ok && d && d.status === 'cancelled') return;
    if (res.ok && d && d.status === 'busy') {
      setProfileEditorMsg('A file picker dialog is already open.');
      return;
    }
    if (res.ok && d && d.status === 'timeout') {
      setProfileEditorMsg('File picker timed out.');
      return;
    }
    if (!res.ok || !d.success) {
      setProfileEditorMsg(d.error || 'Native file picker is not available yet — enter the ' + (label || 'executable') + ' path manually.');
      return;
    }
    if (d.status === 'ok' && d.path) {
      const inp = document.getElementById(inputId);
      if (inp) inp.value = d.path;
      syncDraftFromEditorInputs();
      syncProfileDirtyUi();
    }
  } catch (e) {
    setProfileEditorMsg('Enter the ' + (label || 'executable') + ' path manually (picker unavailable: ' + e.message + ').');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function activateProfileById(id, btn, opts){
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/profiles/activate', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, id }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Failed to activate profile');
    const msgPrefix = (opts && opts.savedFirst) ? 'Saved and activated' : 'Activated';
    showToast(msgPrefix + ' profile "' + (d.profile?.name || id) + '".', 'ok');
    prevProfilesDrawerKey = '';
    await tick();
    renderProfilesDrawer(lastDashboard, { force: true });
    syncProfileHeaderButtons(lastDashboard);
    const toolDrawer = document.getElementById('toolDrawer');
    if (toolDrawer && toolDrawer.classList.contains('open')) renderToolList(lastDashboard);
  } catch (e) {
    showToast('Profile activation failed: ' + e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
    syncProfileHeaderButtons(lastDashboard);
  }
}

async function activateSelectedProfile(btn){
  if (!profileEditorDraft) return;
  const st = getProfilesState(lastDashboard);
  const activeId = st.activeProfileId || lastDashboard?.profilesSummary?.activeProfileId || 'default';
  const isFork = profileDetailMode === 'fork';
  const isUnsavedInactive = isFork || (!profileEditorDraft.builtIn && selectedProfileEditId && selectedProfileEditId !== activeId && isProfileEditorDirty());
  if (isUnsavedInactive) {
    const saved = await saveProfileEditor(btn, { silent: true });
    if (!saved || !saved.ok || !saved.profile) return;
    return activateProfileById(saved.profile.id, btn, { savedFirst: true });
  }
  if (!selectedProfileEditId) return;
  return activateProfileById(selectedProfileEditId, btn);
}

async function saveProfileEditor(btn, opts){
  if (!profileEditorDraft) return { ok: false };
  if (profileEditorDraft.builtIn && profileDetailMode !== 'fork') {
    showToast('Built-in profiles are read-only. Click Modify to create a custom fork.', 'warn');
    return { ok: false };
  }
  syncDraftFromEditorInputs();
  if (!profileEditorDraft.name) { showToast('Profile name is required.', 'err'); return { ok: false }; }
  if (profileEditorDraft.name.length > PROFILE_NAME_MAX_LEN) { showToast('Profile name must be ' + PROFILE_NAME_MAX_LEN + ' characters or fewer.', 'err'); return { ok: false }; }
  if ((profileEditorDraft.description || '').length > PROFILE_DESC_MAX_LEN) { showToast('Description must be ' + PROFILE_DESC_MAX_LEN + ' characters or fewer.', 'err'); return { ok: false }; }
  const wasFork = profileDetailMode === 'fork';
  if (wasFork) {
    const st = getProfilesState(lastDashboard);
    const existing = st.profiles || {};
    if (!profileEditorDraft.id || Object.prototype.hasOwnProperty.call(existing, profileEditorDraft.id)) {
      profileEditorDraft.id = generateCustomProfileId(existing);
    }
    profileEditorDraft.builtIn = false;
  }
  const payloadProfile = JSON.parse(JSON.stringify(profileEditorDraft));
  delete payloadProfile._forkKind;
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/profiles/save', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, profile: payloadProfile }
    });
    const d = await res.json();
    if (!res.ok || !d.success) {
      showToast(d.error || 'Failed to save profile', 'err');
      return { ok: false };
    }
    if (d.cliPathStatuses && typeof d.cliPathStatuses === 'object') {
      Object.assign(cliPathStatusesCache, d.cliPathStatuses);
    }
    forkSourceProfileId = '';
    selectedProfileEditId = d.profile.id;
    profileDetailMode = 'edit';
    profilesSelectorScope = d.profile.builtIn ? 'builtin' : 'custom';
    syncProfilesScopeSwitchUi();
    profileEditorDraft = JSON.parse(JSON.stringify(d.profile));
    profileEditorCleanSnapshot = getProfileEditorSnapshot();
    prevProfilesDrawerKey = '';
    await tick();
    renderProfilesDrawer(lastDashboard, { force: true });
    renderProfileEditor();
    if (!(opts && opts.silent)) {
      const warnNote = Array.isArray(d.warnings) && d.warnings.length ? (' Warning: ' + d.warnings[0]) : '';
      const verb = wasFork ? 'Created' : 'Saved';
      showToast(verb + ' "' + d.profile.name + '".' + warnNote, warnNote ? 'warn' : 'ok');
    } else if (Array.isArray(d.warnings) && d.warnings.length) {
      showToast('Warning: ' + d.warnings[0], 'warn');
    }
    const toolDrawer = document.getElementById('toolDrawer');
    if (toolDrawer && toolDrawer.classList.contains('open')) renderToolList(lastDashboard);
    return { ok: true, profile: d.profile };
  } catch (e) {
    showToast('Error: ' + e.message, 'err');
    return { ok: false };
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function createNewProfileFromTemplate(btn){
  const nameEl = document.getElementById('newProfileNameInput');
  const descEl = document.getElementById('newProfileDescInput');
  const kindEl = document.getElementById('newProfileKindSelect');
  const name = (nameEl?.value || '').trim();
  const description = (descEl?.value || '').trim();
  const kind = kindEl ? kindEl.value : 'standard';
  if (!name) return showToast('Enter a profile name first.', 'err');
  if (name.length > PROFILE_NAME_MAX_LEN) return showToast('Profile name must be ' + PROFILE_NAME_MAX_LEN + ' characters or fewer.', 'err');
  if (description.length > PROFILE_DESC_MAX_LEN) return showToast('Description must be ' + PROFILE_DESC_MAX_LEN + ' characters or fewer.', 'err');

  const st = getProfilesState(lastDashboard);
  const existing = st.profiles || {};
  const id = generateCustomProfileId(existing);

  const shellOffKinds = new Set(['csharp', 'rust', 'node', 'python', 'cli_restricted']);
  const profile = {
    id,
    name,
    description,
    kind,
    shellPolicy: shellOffKinds.has(kind) ? 'disabled' : 'inherit',
    readOnlyOverride: 'inherit',
    toolPolicy: kind === 'custom'
      ? { mode: 'allowlist', tools: [] }
      : { mode: 'all_except_disabled', tools: [] },
    ...(kind === 'csharp' ? { csharpConfig: { dotnetPath: 'dotnet', defaultConfiguration: 'Debug', defaultTarget: '' } } : {}),
    ...(kind === 'rust' ? { rustConfig: { cargoPath: 'cargo', defaultRelease: false, defaultManifestPath: '', allTargets: false } } : {}),
    ...(kind === 'node' ? { nodeConfig: { packageManager: 'npm', pmPath: '', nodePath: 'node', defaultWorkspaceDir: '' } } : {}),
    ...(kind === 'python' ? { pythonConfig: { pythonPath: 'python', defaultTestPath: '', typechecker: 'pyright' } } : {}),
    ...(kind === 'cli_restricted' ? { cliTools: [] } : {})
  };

  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/profiles/save', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, profile }
    });
    const d = await res.json();
    if (!res.ok || !d.success) return showToast(d.error || 'Failed to create profile', 'err');
    profilesSelectorScope = 'custom';
    syncProfilesScopeSwitchUi();
    loadProfileIntoEditor(d.profile);
    showToast('Created "' + d.profile.name + '".', 'ok');
    prevProfilesDrawerKey = '';
    await tick();
    renderProfilesDrawer(lastDashboard, { force: true });
  } catch (e) {
    showToast('Error: ' + e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteProfileById(id, btn){
  const st = getProfilesState(lastDashboard);
  const targetProf = st.profiles && st.profiles[id];
  const targetName = (targetProf && targetProf.name) || id;
  const wasCustomScope = profilesSelectorScope === 'custom' || !!(targetProf && !targetProf.builtIn);
  const yes = await openConfirmModal({
    title: 'Delete Custom Profile?',
    body: 'Permanently delete profile "' + targetName + '"? If it is currently active, this workspace will revert to Default.',
    confirmLabel: 'Delete Profile',
    variant: 'danger'
  });
  if (!yes) return;
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/profiles/delete', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, id }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Delete failed');
    showToast('Deleted profile "' + targetName + '".', 'ok');
    if (selectedProfileEditId === id) {
      closeProfileDetailDrawer({ skipRender: true });
    }
    prevProfilesDrawerKey = '';
    await tick();
    if (lastDashboard) {
      if (wasCustomScope) {
        profilesSelectorScope = 'custom';
        syncProfilesScopeSwitchUi();
        const nextSt = getProfilesState(lastDashboard);
        const allNext = Array.isArray(nextSt.profilesList) && nextSt.profilesList.length
          ? nextSt.profilesList
          : Object.values(nextSt.profiles || {});
        const remainingCustom = allNext.filter(p => p && !p.builtIn);
        if (remainingCustom.length) {
          loadProfileIntoEditor(remainingCustom[0]);
        } else {
          profileSelectionClearedByUser = true;
        }
      } else {
        profileSelectionClearedByUser = false;
        ensureActiveProfileLoadedInEditor(lastDashboard);
      }
      renderProfilesDrawer(lastDashboard, { force: true });
    }
  } catch (e) {
    showToast('Delete failed: ' + e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
    syncProfileHeaderButtons(lastDashboard);
  }
}

async function deleteSelectedProfile(btn){
  if (!selectedProfileEditId) return;
  return deleteProfileById(selectedProfileEditId, btn);
}
