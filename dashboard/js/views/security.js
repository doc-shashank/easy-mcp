const TOKEN_EYE_OPEN_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
const TOKEN_EYE_OFF_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

function setShellWarnVisible(visible){
  if (typeof document === 'undefined') return;
  const show = !!visible;
  const wrap = document.getElementById('shellWarnCollapse');
  const el = document.getElementById('shellWarn');
  if (wrap) {
    wrap.classList.toggle('is-open', show);
    wrap.setAttribute('aria-hidden', show ? 'false' : 'true');
  } else if (el) {
    el.style.display = show ? 'flex' : 'none';
  }
  const navWarn = document.getElementById('navSecurityShellWarn');
  if (navWarn) {
    navWarn.classList.toggle('is-visible', show);
    navWarn.setAttribute('aria-hidden', show ? 'false' : 'true');
  }
}

function setMcpWarnVisible(visible, titleText){
  if (typeof document === 'undefined') return;
  const show = !!visible;
  const navWarn = document.getElementById('navMcpWarnIcon');
  if (navWarn) {
    navWarn.classList.toggle('is-visible', show);
    navWarn.setAttribute('aria-hidden', show ? 'false' : 'true');
    if (titleText) navWarn.title = titleText;
  }
}

function maskTokenDisplay(tok){
  const len = Math.min(36, Math.max(16, String(tok || '').length));
  return '•'.repeat(len);
}

function syncMasterTokenInputDisplay(btn){
  const inp = document.getElementById('secMasterToken');
  const toggleBtn = btn || document.getElementById('secMasterTokenToggleBtn');
  if (inp) {
    if (!currentDisplayedMasterToken) {
      inp.value = '';
    } else {
      inp.value = isMasterTokenRevealed ? currentDisplayedMasterToken : maskTokenDisplay(currentDisplayedMasterToken);
    }
    inp.classList.toggle('is-masked', !isMasterTokenRevealed);
  }
  if (toggleBtn) {
    toggleBtn.innerHTML = isMasterTokenRevealed ? TOKEN_EYE_OPEN_SVG : TOKEN_EYE_OFF_SVG;
    const lbl = isMasterTokenRevealed ? 'Hide token' : 'Show token';
    toggleBtn.setAttribute('aria-label', lbl);
    toggleBtn.setAttribute('aria-pressed', isMasterTokenRevealed ? 'true' : 'false');
    toggleBtn.dataset.revealed = isMasterTokenRevealed ? 'true' : 'false';
    toggleBtn.title = lbl;
  }
}

function toggleMaskMasterToken(btn){
  isMasterTokenRevealed = !isMasterTokenRevealed;
  syncMasterTokenInputDisplay(btn);
}

function openRotateModal(forceMaster = false){
  rotateModalForceMaster = !!forceMaster;
  const isWorkspaceRotate = !rotateModalForceMaster;
  const titleEl = document.getElementById('rotateModalTitle');
  const warnEl = document.getElementById('rotateModalWarn');
  const severRow = document.getElementById('rotSeverRow');
  const confirmBtn = document.getElementById('rotateModalConfirmBtn');
  if (isWorkspaceRotate) {
    const wsName = (lastDashboard && lastDashboard.workspaceName) || selectedWorkspaceId;
    const routeSeg = (lastDashboard && lastDashboard.isDefaultWorkspace) ? 'ws_default' : selectedWorkspaceId;
    if (titleEl) titleEl.textContent = 'Rotate Workspace Token?';
    if (warnEl) warnEl.innerHTML = '<strong>Warning:</strong> Rotating immediately replaces the instant token for workspace <strong>' + esc(wsName) + '</strong>. Direct links for this workspace (<code>/w/' + esc(routeSeg) + '/mcp/&lt;token&gt;</code>) will stop working. Other workspaces are unaffected.';
    if (severRow) severRow.style.display = 'none';
    if (confirmBtn) confirmBtn.textContent = 'Rotate Workspace Token Now';
  } else {
    if (titleEl) titleEl.textContent = 'Rotate Master Token?';
    if (warnEl) warnEl.innerHTML = '<strong>Warning:</strong> Rotating immediately replaces your global Master Token (used by legacy <code>/mcp/&lt;token&gt;</code> links and CLI fallback).';
    if (severRow) severRow.style.display = 'inline-flex';
    if (confirmBtn) confirmBtn.textContent = 'Rotate Master Token Now';
  }
  const cb = document.getElementById('rotSeverAll');
  if (cb) cb.checked = true;
  const msg = document.getElementById('rotateModalMsg');
  if (msg) msg.textContent = '';
  document.getElementById('rotateTokenOverlay').style.display = 'flex';
  syncBodyScrollLock();
}

function closeRotateModal(){
  const ov = document.getElementById('rotateTokenOverlay');
  if (ov) ov.style.display = 'none';
  syncBodyScrollLock();
}

async function confirmRotateToken(btn){
  const isWorkspaceRotate = !rotateModalForceMaster;
  const sever = !!document.getElementById('rotSeverAll')?.checked;
  if (btn) { btn.disabled = true; btn.textContent = 'Rotating…'; }
  try {
    const url = isWorkspaceRotate ? '/api/workspaces/rotate-token' : '/api/keys/rotate';
    const body = isWorkspaceRotate
      ? { workspaceId: selectedWorkspaceId }
      : { revokeOAuthAndSessions: sever, saveToActiveKey: true };
    const res = await apiFetch(url, {
      method: 'POST',
      json: body
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.success) {
      const msg = document.getElementById('rotateModalMsg');
      if (msg) msg.textContent = d.error || ('Rotation failed (HTTP ' + res.status + ')');
      showToast(d.error || 'Token rotation failed.', 'err');
      return;
    }
    closeRotateModal();
    if (isWorkspaceRotate) {
      showToast('Rotated workspace token.', 'ok');
    } else {
      showToast(sever ? 'Master token rotated; all workspace sessions & OAuth clients severed.' : 'Master token rotated.', 'ok');
    }
    tick();
  } catch (e) {
    const msg = document.getElementById('rotateModalMsg');
    if (msg) msg.textContent = 'Rotation failed: ' + (e && e.message ? e.message : 'network error');
    showToast('Token rotation failed: ' + (e && e.message ? e.message : 'network error'), 'err');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = isWorkspaceRotate ? 'Rotate Workspace Token Now' : 'Rotate Master Token Now';
    }
  }
}

function renderSecurity(d){
  if (!d) return;
  const headEl = document.getElementById('secActiveTokenHeading');
  if (headEl) headEl.textContent = 'Active Workspace Token';

  const srcEl = document.getElementById('secTokenSource');
  if (srcEl) {
    srcEl.innerHTML = '<span class="pill ok">Workspace Token</span>';
    srcEl.style.display = '';
  }
  const activeTokenVal = d.workspaceToken || '';
  currentDisplayedMasterToken = activeTokenVal;
  syncMasterTokenInputDisplay();
}

function formatOAuthCountdown(expiresAtIso, extraQueued){
  const expMs = new Date(expiresAtIso).getTime();
  if (!isFinite(expMs)) return '';
  if (expMs <= Date.now()) return 'Expired — refreshing…';
  const remSec = Math.max(0, Math.floor((expMs - Date.now()) / 1000));
  const extra = Number(extraQueued) || 0;
  return 'Expires in ' + Math.floor(remSec / 60) + 'm ' + (remSec % 60) + 's' + (extra > 0 ? ' · +' + extra + ' more queued' : '');
}

function renderPendingOAuth(d){
  const list = (Array.isArray(d && d.allPendingOAuthRequests) && d.allPendingOAuthRequests.length)
    ? d.allPendingOAuthRequests
    : ((d && d.pendingOAuthRequests) || []);
  const ov = document.getElementById('oauthApprovalOverlay');
  if (!ov) return;
  const baseTitle = typeof computeViewDocumentTitle === 'function'
    ? computeViewDocumentTitle(d, typeof window !== 'undefined' ? window.location : null)
    : computeDashboardTitle(d, typeof window !== 'undefined' ? window.location : null);
  const timerEl = document.getElementById('oauthPopTimer');
  if (!list.length) {
    if (ov.style.display !== 'none') ov.style.display = 'none';
    if (timerEl) {
      timerEl.removeAttribute('data-expires-at');
      timerEl.removeAttribute('data-extra-queued');
      timerEl.removeAttribute('data-req-id');
      timerEl.textContent = '';
    }
    prevPendingOAuthKey = '';
    expiredOAuthTickReqId = '';
    if (document.title !== baseTitle) document.title = baseTitle;
    syncBodyScrollLock();
    return;
  }
  const req = list[0];
  document.title = 'Approval Needed (' + req.verifyCode + ') — ' + baseTitle;
  const extraQueued = Math.max(0, list.length - 1);
  if (timerEl) {
    timerEl.dataset.expiresAt = req.expiresAt || '';
    timerEl.dataset.extraQueued = String(extraQueued);
    timerEl.dataset.reqId = req.reqId || '';
    timerEl.textContent = formatOAuthCountdown(req.expiresAt, extraQueued);
  }
  const reqWsId = req.workspaceId || '';
  const key = req.reqId + '|' + req.verifyCode + '|' + list.length + '|' + reqWsId;
  if (key !== prevPendingOAuthKey) {
    prevPendingOAuthKey = key;
    document.getElementById('oauthPopCode').textContent = req.verifyCode || '------';
    document.getElementById('oauthPopClient').textContent = req.clientName || req.redirectHost || 'Unnamed MCP Client';
    const scopeEl = document.getElementById('oauthPopScope');
    if (scopeEl) scopeEl.textContent = req.scope || 'mcp';
    document.getElementById('oauthPopHost').textContent = req.redirectHost || '';
    document.getElementById('oauthPopUri').textContent = req.redirectUri || '';
    const warnEl = document.getElementById('oauthPopLoopback');
    if (warnEl) warnEl.style.display = req.isLoopback ? 'block' : 'none';
    const yesBtn = document.getElementById('oauthPopYes');
    const noBtn = document.getElementById('oauthPopNo');
    if (yesBtn) { yesBtn.dataset.reqId = req.reqId; yesBtn.dataset.wsId = reqWsId; yesBtn.disabled = false; yesBtn.textContent = 'Yes — Approve Access'; }
    if (noBtn) { noBtn.dataset.reqId = req.reqId; noBtn.dataset.wsId = reqWsId; noBtn.disabled = false; noBtn.textContent = 'No — Deny'; }
  }
  ov.style.display = 'flex';
  syncBodyScrollLock();
}

async function decideOAuth(decision, btn){
  const reqId = btn && btn.dataset ? btn.dataset.reqId : '';
  const workspaceId = (btn && btn.dataset && btn.dataset.wsId) ? btn.dataset.wsId : selectedWorkspaceId;
  if (!reqId) return;
  const yesBtn = document.getElementById('oauthPopYes');
  const noBtn = document.getElementById('oauthPopNo');
  if (yesBtn) yesBtn.disabled = true;
  if (noBtn) noBtn.disabled = true;
  try {
    const res = await apiFetch('/api/oauth/decide', {
      method: 'POST',
      json: { reqId, decision, workspaceId }
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(out.error || ('OAuth decision failed (HTTP ' + res.status + ')'), 'err');
      if (yesBtn) yesBtn.disabled = false;
      if (noBtn) noBtn.disabled = false;
      await tick();
      return;
    }
    prevPendingOAuthKey = '';
    await tick();
  } catch (e) {
    showToast('OAuth decision failed: ' + (e && e.message ? e.message : 'network error'), 'err');
    if (yesBtn) yesBtn.disabled = false;
    if (noBtn) noBtn.disabled = false;
  }
}

function formatAccessExpiryRemaining(remMs){
  const mins = Math.max(1, Math.round(remMs / 60000));
  if (mins < 60) return mins + 'm';
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 && hrs < 6 ? (hrs + 'h ' + remMins + 'm') : (Math.round(remMs / 3600000) + 'h');
}

function renderOAuthDrawer(d, focusClientId){
  const body = document.getElementById('oauthDrawerBody');
  if (!body) return;
  const effFocusId = focusClientId !== undefined ? (focusClientId || '') : (activeOAuthFocusClientId || '');
  const isGlobal = oauthDrawerScope === 'global';
  const g = (d && d.globalOAuth) || null;
  const list = isGlobal ? ((g && g.clients) || []) : ((d && d.oauthClients) || []);
  const oc = isGlobal ? ((g && g.approvedClients) || list.length) : ((d && d.oauthApprovedClients) || list.length);
  const at = isGlobal ? ((g && g.activeAccessTokens) ?? 0) : ((d && d.oauthActiveAccessTokens) ?? 0);
  const rt = isGlobal ? ((g && g.activeRefreshTokens) ?? 0) : ((d && d.oauthActiveRefreshTokens) ?? 0);
  const summaryHtml = '<div class="muted mono" style="margin-bottom:12px;">' +
    oc + ' approved client' + (oc === 1 ? '' : 's') + (isGlobal ? ' (all workspaces)' : '') + ' · ' + at + ' access · ' + rt + ' refresh</div>';
  if (!list.length) {
    body.innerHTML = summaryHtml + '<div class="muted" style="font-size:12px;">No approved OAuth clients.</div>';
    return;
  }
  const itemsHtml = list.map(c => {
    const hosts = Array.isArray(c.redirectHosts) ? c.redirectHosts.filter(Boolean) : [];
    const hostsHtml = hosts.length
      ? '<div class="oauth-client-hosts">' + hosts.map(h => '<span class="oauth-host-chip">' + esc(h) + '</span>').join('') + '</div>'
      : '';
    const statsHtml = [
      '<span>Approved <span data-time-ago="' + esc(c.authorizedAt) + '">' + esc(timeAgo(c.authorizedAt)) + '</span></span>'
    ];
    if (c.lastUsedAt) {
      statsHtml.push('<span>Used <span data-time-ago="' + esc(c.lastUsedAt) + '">' + esc(timeAgo(c.lastUsedAt)) + '</span></span>');
    }
    if (c.accessTokenExpiresAt) {
      const remMs = new Date(c.accessTokenExpiresAt).getTime() - Date.now();
      if (remMs > 0) statsHtml.push('<span>' + esc('Access expires in ' + formatAccessExpiryRemaining(remMs)) + '</span>');
    }
    if (c.hasRefreshToken) {
      statsHtml.push('<span>Refresh active</span>');
    }
    const isFocused = effFocusId && c.id === effFocusId;
    const wsBadge = (isGlobal && c.workspaceName)
      ? '<span class="pill info" style="font-size:10px;padding:1px 6px;">' + esc(c.workspaceName) + '</span>'
      : '';
    return '<div class="oauth-client-item' + (isFocused ? ' focused' : '') + '" data-oauth-drawer-id="' + esc(c.id) + '">' +
      '<div class="oauth-client-head">' +
      '<div class="oauth-client-title"><span class="oauth-client-name" title="' + esc(c.name) + '">' + esc(c.name) + '</span>' +
      wsBadge +
      '<span class="oauth-client-id" title="' + esc(c.id) + '">' + esc(c.id.slice(0, 12) + '…') + '</span></div>' +
      '<button type="button" class="btn btn-danger-ghost" style="padding:4px 9px;font-size:10.5px;flex-shrink:0;" data-revoke-client="' + esc(c.id) + '" data-revoke-client-ws="' + esc(c.workspaceId || '') + '">Revoke</button>' +
      '</div>' +
      hostsHtml +
      '<div class="oauth-client-stats">' + statsHtml.join('<span>·</span>') + '</div>' +
      '</div>';
  }).join('');
  body.innerHTML = summaryHtml + '<div class="oauth-drawer-list">' + itemsHtml + '</div>';
  if (focusClientId) {
    const focusedEl = [...body.querySelectorAll('[data-oauth-drawer-id]')].find(el => el.dataset.oauthDrawerId === focusClientId);
    if (focusedEl && focusedEl.scrollIntoView) focusedEl.scrollIntoView({ block: 'nearest' });
  }
}

function openOAuthDrawer(focusClientId, opts){
  oauthDrawerScope = (opts && opts.scope === 'global') ? 'global' : 'workspace';
  activeOAuthFocusClientId = focusClientId || '';
  renderOAuthDrawer(lastDashboard, activeOAuthFocusClientId);
  const drawer = document.getElementById('oauthDrawer');
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  document.getElementById('oauthDrawerOverlay').style.display = 'block';
  syncBodyScrollLock();
}

function revokeOAuthFromDrawer(btn){
  if (oauthDrawerScope === 'global' && typeof revokeAllGlobalOAuth === 'function') {
    return revokeAllGlobalOAuth(btn);
  }
  return revokeOAuth(btn);
}

function closeOAuthDrawer(){
  activeOAuthFocusClientId = '';
  const drawer = document.getElementById('oauthDrawer');
  if (!drawer) return;
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  const ov = document.getElementById('oauthDrawerOverlay');
  if (ov) ov.style.display = 'none';
  syncBodyScrollLock();
}

async function saveSetting(key, value){
  try {
    const body = { workspaceId: selectedWorkspaceId };
    body[key] = value;
    const res = await apiFetch('/api/settings', {
      method: 'POST',
      json: body
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(out.error || ('Failed to update setting (HTTP ' + res.status + ')'), 'err');
      tick();
      return;
    }
    if (key === 'cloudflareProtocol') {
      const label = value === 'http2' ? 'HTTP/2 (TCP)' : 'Auto (QUIC)';
      const wsMode = lastDashboard && (lastDashboard.workspaceTunnelMode || lastDashboard.tunnelMode);
      showToast('Cloudflare transport set to ' + label + (wsMode === 'cloudflare' ? ' — reconnecting tunnel…' : '.'), 'ok');
    }
    tick();
  } catch (e) {
    console.error('Settings update failed', e);
    showToast('Settings update failed: ' + (e && e.message ? e.message : 'network error'), 'err');
    tick();
  }
}

async function toggleReadOnly(checked){
  if (lastDashboard && lastDashboard.profilesSummary && lastDashboard.profilesSummary.activeProfileReadOnly) {
    const el = document.getElementById('togReadOnly');
    if (el) { el.checked = true; el.disabled = true; }
    return;
  }
  await saveSetting('readOnly', !!checked);
}

async function toggleDisableShell(checked){
  if (lastDashboard && lastDashboard.profilesSummary && lastDashboard.profilesSummary.activeProfileShellDisabled) {
    const el = document.getElementById('togDisableShell');
    if (el) { el.checked = true; el.disabled = true; }
    return;
  }
  if (!checked) {
    const yes = await openConfirmModal({
      title: 'Enable Shell Execution?',
      body: 'Only turn Shell on temporarily for local tests or builds. Turn it off again when you are done.',
      warning: 'Connected AI clients will be able to run arbitrary OS commands on this machine, bypassing Workspace Jail, Secret Guard, and Undo Snapshots.',
      confirmLabel: 'Enable Shell',
      variant: 'warn'
    });
    if (!yes) {
      const el = document.getElementById('togDisableShell');
      if (el) el.checked = true;
      return;
    }
  }
  await saveSetting('disableShell', checked);
}

async function toggleProtectSecrets(checked){
  if (!checked) {
    const yes = await openConfirmModal({
      title: 'Disable Secret Guard?',
      body: 'Connected AI clients will be able to read, search, and modify sensitive files inside your workspace.',
      warning: 'Disabling Secret Guard exposes .env files, private keys (.pem/.key), certificates, and credentials.',
      confirmLabel: 'Disable Secret Guard',
      variant: 'danger'
    });
    if (!yes) {
      const el = document.getElementById('togProtectSecrets');
      if (el) el.checked = true;
      return;
    }
  }
  await saveSetting('protectSecrets', checked);
}

async function toggleJail(checked){
  if (checked) {
    const yes = await openConfirmModal({
      title: 'Disable Workspace Jail?',
      body: 'Only disable Workspace Jail inside an isolated VM or disposable environment.',
      warning: 'DANGEROUS: Connected AI clients will be able to read, write, and execute commands anywhere on this machine — not just inside your workspace folders.',
      confirmLabel: 'Disable Workspace Jail',
      variant: 'danger'
    });
    if (!yes) {
      const el = document.getElementById('togSkipJail');
      if (el) el.checked = false;
      return;
    }
  }
  await saveSetting('skipJail', checked);
}

async function copyMasterToken(btn, forceMaster = false){
  const tok = forceMaster
    ? (lastDashboard && lastDashboard.masterToken)
    : (lastDashboard && (lastDashboard.workspaceToken || lastDashboard.masterToken));
  if (!tok) return;
  if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
    showToast('Copy failed — clipboard API unavailable.', 'err');
    return;
  }
  try {
    await navigator.clipboard.writeText(tok);
    if (btn && btn.classList && btn.classList.contains('btn-icon')) {
      const checkSvg = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
      flashButtonLabel(btn, checkSvg, 1400, true);
      btn.classList.add('is-copied');
      setTimeout(() => btn.classList.remove('is-copied'), 1400);
    } else {
      flashButtonLabel(btn, 'Copied!', 1400, false);
    }
    showToast(forceMaster ? 'Master token copied.' : 'Workspace token copied.', 'ok', { durationMs: 2000 });
  } catch (e) {
    showToast('Copy failed — clipboard permission denied.', 'err');
  }
}

async function revokeOAuth(btn){
  const isDefault = !lastDashboard || !!lastDashboard.isDefaultWorkspace;
  const wsName = (lastDashboard && lastDashboard.workspaceName) || selectedWorkspaceId;
  const msg = isDefault
    ? 'Revoke all OAuth clients and access/refresh tokens for this workspace only (Default)? Connected OAuth clients will need to re-authorize.'
    : 'Revoke all OAuth clients and access/refresh tokens for workspace "' + wsName + '" only? Connected OAuth clients will need to re-authorize.';
  const yes = await openConfirmModal({
    title: 'Revoke Workspace Access?',
    body: msg,
    confirmLabel: 'Revoke Access',
    variant: 'danger'
  });
  if (!yes) return;
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/revoke-oauth', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId }
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(out.error || ('Failed to revoke OAuth access (HTTP ' + res.status + ')'), 'err');
    } else {
      showToast('Revoked OAuth access for this workspace.', 'ok');
    }
    tick();
  } catch (e) {
    showToast('Failed to revoke OAuth access: ' + (e && e.message ? e.message : 'network error'), 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function revokeOAuthClient(clientId, btn, targetWsId){
  const wsId = (typeof targetWsId === 'string' && targetWsId.trim()) ? targetWsId.trim() : selectedWorkspaceId;
  const yes = await openConfirmModal({
    title: 'Revoke OAuth Client?',
    body: 'Revoke this OAuth client and its access/refresh tokens? The client will need to re-authorize.',
    confirmLabel: 'Revoke Client',
    variant: 'danger'
  });
  if (!yes) return;
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/revoke-oauth-client', {
      method: 'POST',
      json: { clientId, workspaceId: wsId }
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(out.error || ('Failed to revoke OAuth client (HTTP ' + res.status + ')'), 'err');
    } else {
      showToast('Revoked OAuth client.', 'ok');
    }
    tick();
  } catch (e) {
    showToast('Failed to revoke OAuth client: ' + (e && e.message ? e.message : 'network error'), 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}
