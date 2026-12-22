function computeGlobalTunnelRowState(provider, d){
  const tunnels = (d && d.tunnels) || {};
  const enabledMap = (d && d.enabledTunnels) || {};
  const slot = tunnels[provider] || {};
  const isFunnel = provider === 'funnel';
  const installed = isFunnel ? (d && d.tailscaleInstalled !== false && slot.installed !== false) : true;
  const enabled = typeof slot.enabled === 'boolean' ? slot.enabled : !!enabledMap[provider];
  const active = !!slot.active;
  const url = (active && slot.url) ? String(slot.url).replace(/\/+$/, '') : '';
  const err = slot.error ? String(slot.error) : '';
  const sev = slot.severity || (err ? 'error' : '');

  if (isFunnel && !installed) {
    return {
      provider,
      installed: false,
      enabled: false,
      active: false,
      value: 'Tailscale not installed.',
      copyable: false,
      showDownload: true,
      statusText: 'CLI not found on this machine',
      statusKind: 'muted',
      error: '',
      severity: ''
    };
  }
  if (url) {
    return {
      provider,
      installed: true,
      enabled: true,
      active: true,
      value: url,
      copyable: true,
      showDownload: false,
      statusText: isFunnel ? 'Funnel active' : 'Connected',
      statusKind: 'ok',
      error: err,
      severity: sev
    };
  }
  if (err && sev !== 'warn') {
    return {
      provider,
      installed: true,
      enabled,
      active,
      value: isFunnel ? '(Tailscale Funnel unavailable)' : '(Cloudflare tunnel unavailable)',
      copyable: false,
      showDownload: false,
      statusText: 'Error',
      statusKind: 'err',
      error: err,
      severity: sev
    };
  }
  if (!enabled) {
    return {
      provider,
      installed: true,
      enabled: false,
      active: false,
      value: d && d.noTunnelBoot ? '(disabled at startup — --no-tunnel)' : '(disabled — enable in settings)',
      copyable: false,
      showDownload: false,
      statusText: 'Disabled',
      statusKind: 'muted',
      error: '',
      severity: ''
    };
  }
  return {
    provider,
    installed: true,
    enabled: true,
    active,
    value: isFunnel ? '(starting Tailscale Funnel...)' : '(starting Cloudflare tunnel...)',
    copyable: false,
    showDownload: false,
    statusText: 'Starting…',
    statusKind: 'warn',
    error: err,
    severity: sev
  };
}

function setLandingGlobalTab(tab){
  const valid = new Set(['links', 'security', 'server']);
  const next = valid.has(tab) ? tab : 'links';
  currentLandingTab = next;
  closeTunnelSettingsDropdown();
  if (typeof document === 'undefined') return;
  const map = [
    ['links', 'landingRailLinks', 'landingPanelLinks'],
    ['security', 'landingRailSecurity', 'landingPanelSecurity'],
    ['server', 'landingRailServer', 'landingPanelServer']
  ];
  for (const [key, btnId, panelId] of map) {
    const isAct = key === next;
    const btn = document.getElementById(btnId);
    if (btn) {
      btn.classList.toggle('is-active', isAct);
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
    }
    const panel = document.getElementById(panelId);
    if (panel) {
      panel.classList.toggle('is-active', isAct);
      panel.hidden = !isAct;
    }
  }
  if (lastDashboard) renderLandingGlobal(lastDashboard);
}

function closeTunnelSettingsDropdown(){
  openTunnelDropdown = '';
  if (typeof document === 'undefined') return;
  for (const [menuId, btnId] of [
    ['globalCfSettingsMenu', 'globalCfSettingsBtn'],
    ['globalTsSettingsMenu', 'globalTsSettingsBtn']
  ]) {
    const menu = document.getElementById(menuId);
    const btn = document.getElementById(btnId);
    if (menu) {
      menu.style.display = 'none';
      menu.setAttribute('aria-hidden', 'true');
    }
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      btn.classList.remove('is-open');
    }
  }
}

function toggleTunnelSettingsDropdown(provider, ev){
  if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
  if (typeof document === 'undefined') return;
  const target = provider === 'funnel' ? 'funnel' : 'cloudflare';
  if (openTunnelDropdown === target) {
    closeTunnelSettingsDropdown();
    return;
  }
  closeTunnelSettingsDropdown();
  openTunnelDropdown = target;
  const menuId = target === 'funnel' ? 'globalTsSettingsMenu' : 'globalCfSettingsMenu';
  const btnId = target === 'funnel' ? 'globalTsSettingsBtn' : 'globalCfSettingsBtn';
  const menu = document.getElementById(menuId);
  const btn = document.getElementById(btnId);
  if (menu) {
    menu.style.display = 'flex';
    menu.setAttribute('aria-hidden', 'false');
  }
  if (btn) {
    btn.setAttribute('aria-expanded', 'true');
    btn.classList.add('is-open');
  }
}

function renderGlobalTunnels(d){
  if (typeof document === 'undefined' || !d) return;
  const cf = computeGlobalTunnelRowState('cloudflare', d);
  const ts = computeGlobalTunnelRowState('funnel', d);

  const cfInput = document.getElementById('globalCfUrl');
  if (cfInput && cfInput.value !== cf.value) cfInput.value = cf.value;
  const cfCopyBtn = document.getElementById('globalCfCopyBtn');
  if (cfCopyBtn) cfCopyBtn.disabled = !cf.copyable;
  const cfErr = document.getElementById('globalCfErr');
  if (cfErr) {
    cfErr.textContent = cf.error || '';
    cfErr.style.display = cf.error ? 'block' : 'none';
    cfErr.style.color = cf.severity === 'warn' ? 'var(--gold)' : 'var(--err-text)';
  }
  const cfEnableTog = document.getElementById('globalCfEnableTog');
  if (cfEnableTog) cfEnableTog.checked = cf.enabled;
  const cfAuto = document.getElementById('cfProtoAuto');
  const cfHttp2 = document.getElementById('cfProtoHttp2');
  if (cfAuto && cfHttp2) {
    const proto = d.cloudflareProtocol === 'http2' ? 'http2' : 'auto';
    cfAuto.classList.toggle('active', proto === 'auto');
    cfHttp2.classList.toggle('active', proto === 'http2');
  }

  const tsInput = document.getElementById('globalTsUrl');
  if (tsInput && tsInput.value !== ts.value) tsInput.value = ts.value;
  const tsCopyBtn = document.getElementById('globalTsCopyBtn');
  const tsDownloadBtn = document.getElementById('globalTsDownloadBtn');
  if (tsCopyBtn) {
    tsCopyBtn.style.display = ts.showDownload ? 'none' : 'inline-flex';
    tsCopyBtn.disabled = !ts.copyable;
  }
  if (tsDownloadBtn) {
    tsDownloadBtn.style.display = ts.showDownload ? 'inline-flex' : 'none';
  }
  const tsRetryBtn = document.getElementById('globalTsRetryBtn');
  if (tsRetryBtn) {
    tsRetryBtn.title = ts.installed
      ? 'Refresh Tailscale Funnel link'
      : 'Check if Tailscale is installed';
  }
  const tsErr = document.getElementById('globalTsErr');
  if (tsErr) {
    tsErr.textContent = ts.error || '';
    tsErr.style.display = ts.error ? 'block' : 'none';
    tsErr.style.color = ts.severity === 'warn' ? 'var(--gold)' : 'var(--err-text)';
  }
  const tsEnableTog = document.getElementById('globalTsEnableTog');
  if (tsEnableTog) {
    tsEnableTog.checked = ts.enabled;
    tsEnableTog.disabled = !ts.installed;
  }
  const tsStatusEl = document.getElementById('globalTsSettingsStatus');
  if (tsStatusEl) {
    if (!ts.installed) {
      tsStatusEl.innerHTML = '<span class="pill err">Not Installed</span> <a class="landing-meta-link" href="https://tailscale.com/download" target="_blank" rel="noopener noreferrer">Download ↗</a>';
    } else if (ts.active && ts.copyable) {
      tsStatusEl.innerHTML = '<span class="pill ok">Funnel Active</span>';
    } else if (ts.enabled) {
      tsStatusEl.innerHTML = '<span class="pill warn">' + esc(ts.error ? 'Attention Needed' : 'Connecting…') + '</span>';
    } else {
      tsStatusEl.innerHTML = '<span class="pill muted-pill">Installed · Off</span>';
    }
  }
}

async function copyGlobalTunnelUrl(provider, btn){
  const inputId = provider === 'funnel' ? 'globalTsUrl' : 'globalCfUrl';
  const el = document.getElementById(inputId);
  if (!el || !el.value || !/^https?:\/\//i.test(el.value)) return;
  if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
    showToast('Copy failed — clipboard API unavailable.', 'err');
    return;
  }
  try {
    await navigator.clipboard.writeText(el.value);
    if (btn) {
      btn.classList.add('is-copied');
      setTimeout(() => btn.classList.remove('is-copied'), 1200);
    }
    showToast((provider === 'funnel' ? 'Tailscale' : 'Cloudflare') + ' link copied.', 'ok');
  } catch {
    showToast('Copy failed — clipboard permission denied.', 'err');
  }
}

async function retryGlobalTunnel(provider, btn){
  const isFunnel = provider === 'funnel';
  const tsState = isFunnel ? computeGlobalTunnelRowState('funnel', lastDashboard) : null;

  // Tailscale not installed: silently re-check installation without warning modal
  if (isFunnel && tsState && !tsState.installed) {
    if (btn) { btn.disabled = true; btn.classList.add('is-spinning'); }
    try {
      const res = await apiFetch('/api/tunnels/refresh', {
        method: 'POST',
        json: { provider: 'funnel', probeOnly: true }
      });
      const out = await res.json().catch(() => ({}));
      if (out && out.tailscaleInstalled) {
        showToast('Tailscale detected — refreshing Funnel link…', 'ok');
      }
      await tick();
    } catch {} finally {
      if (btn) { btn.disabled = false; btn.classList.remove('is-spinning'); }
    }
    return;
  }

  const yes = await openConfirmModal({
    title: isFunnel ? 'Refresh Tailscale Funnel Link?' : 'Refresh Cloudflare Tunnel Link?',
    body: isFunnel
      ? 'Refreshing restarts the Tailscale Funnel route for this Easy MCP server.'
      : 'Refreshing reconnects Cloudflare Quick Tunnel and generates a brand-new public hostname.',
    warning: isFunnel
      ? 'Active AI sessions using Tailscale Funnel may briefly disconnect while Funnel re-registers.'
      : 'All existing AI connectors using Cloudflare links across every workspace will stop working until updated with the new URL.',
    confirmLabel: isFunnel ? 'Refresh Tailscale' : 'Refresh Cloudflare',
    variant: 'warn'
  });
  if (!yes) return;

  if (btn) { btn.disabled = true; btn.classList.add('is-spinning'); }
  try {
    const res = await apiFetch('/api/tunnels/refresh', {
      method: 'POST',
      json: { provider }
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || (out && out.success === false && out.code !== 'TAILSCALE_NOT_INSTALLED')) {
      showToast((out && out.error) || 'Failed to refresh tunnel link.', 'err');
    } else if (out && out.code !== 'TAILSCALE_NOT_INSTALLED') {
      showToast((isFunnel ? 'Tailscale Funnel' : 'Cloudflare tunnel') + ' refreshed.', 'ok');
    }
    await tick();
  } catch (e) {
    showToast('Refresh failed: ' + (e && e.message ? e.message : 'network error'), 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.classList.remove('is-spinning'); }
  }
}

async function toggleGlobalTunnel(provider, enabled){
  const isFunnel = provider === 'funnel';
  const tog = document.getElementById(isFunnel ? 'globalTsEnableTog' : 'globalCfEnableTog');
  if (tog) tog.disabled = true;
  try {
    const res = await apiFetch('/api/tunnels/set', {
      method: 'POST',
      json: { provider, enabled: !!enabled }
    });
    const out = await res.json().catch(() => ({}));
    if (out && out.code === 'TAILSCALE_NOT_INSTALLED') {
      showToast('Tailscale is not installed on this machine.', 'warn');
    } else if (!res.ok || (out && out.success === false)) {
      showToast((out && out.error) || 'Failed to update tunnel state.', 'err');
    } else {
      showToast((isFunnel ? 'Tailscale Funnel' : 'Cloudflare tunnel') + (enabled ? ' enabled.' : ' disabled.'), 'ok');
    }
    await tick();
  } catch (e) {
    showToast('Tunnel update failed: ' + (e && e.message ? e.message : 'network error'), 'err');
    await tick();
  } finally {
    if (tog) {
      const tsInstalled = !isFunnel || !(lastDashboard && lastDashboard.tailscaleInstalled === false);
      tog.disabled = !tsInstalled;
    }
  }
}

async function setCloudflareProtocolGlobal(proto){
  const clean = proto === 'http2' ? 'http2' : 'auto';
  const cur = (lastDashboard && lastDashboard.cloudflareProtocol === 'http2') ? 'http2' : 'auto';
  if (clean === cur) return;
  const cfActive = !!(lastDashboard && lastDashboard.tunnels && lastDashboard.tunnels.cloudflare && lastDashboard.tunnels.cloudflare.active);
  if (cfActive) {
    const yes = await openConfirmModal({
      title: 'Change Cloudflare Transport?',
      body: 'Switching Cloudflare transport to ' + (clean === 'http2' ? 'HTTP/2 (TCP)' : 'Auto (QUIC)') + ' reconnects the active Cloudflare tunnel.',
      warning: 'Your Cloudflare Quick Tunnel URL will change, so connected AI clients using Cloudflare links will need the updated URL.',
      confirmLabel: 'Switch & Reconnect',
      variant: 'warn'
    });
    if (!yes) return;
  }
  try {
    const res = await apiFetch('/api/tunnels/settings', {
      method: 'POST',
      json: { provider: 'cloudflare', cloudflareProtocol: clean }
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !out.success) {
      showToast((out && out.error) || 'Failed to update Cloudflare transport.', 'err');
    } else {
      showToast('Cloudflare transport set to ' + (clean === 'http2' ? 'HTTP/2 (TCP)' : 'Auto (QUIC)') + (cfActive ? ' — reconnecting…' : '.'), 'ok');
    }
    await tick();
  } catch (e) {
    showToast('Failed to update Cloudflare transport: ' + (e && e.message ? e.message : 'network error'), 'err');
  }
}

function syncGlobalMasterTokenDisplay(btn){
  const inp = document.getElementById('globalMasterToken');
  const toggleBtn = btn || document.getElementById('globalMasterTokenToggleBtn');
  if (inp) {
    if (!currentGlobalMasterToken) {
      inp.value = '';
    } else {
      inp.value = isGlobalMasterTokenRevealed ? currentGlobalMasterToken : maskTokenDisplay(currentGlobalMasterToken);
    }
    inp.classList.toggle('is-masked', !isGlobalMasterTokenRevealed);
  }
  if (toggleBtn) {
    toggleBtn.innerHTML = isGlobalMasterTokenRevealed ? TOKEN_EYE_OPEN_SVG : TOKEN_EYE_OFF_SVG;
    const lbl = isGlobalMasterTokenRevealed ? 'Hide master token' : 'Show master token';
    toggleBtn.setAttribute('aria-label', lbl);
    toggleBtn.setAttribute('aria-pressed', isGlobalMasterTokenRevealed ? 'true' : 'false');
    toggleBtn.title = lbl;
  }
}

function toggleMaskGlobalMasterToken(btn){
  isGlobalMasterTokenRevealed = !isGlobalMasterTokenRevealed;
  syncGlobalMasterTokenDisplay(btn);
}

async function copyGlobalMasterToken(btn){
  await copyMasterToken(btn, true);
}

function renderGlobalSecurity(d){
  if (typeof document === 'undefined' || !d) return;
  currentGlobalMasterToken = d.masterToken || '';
  syncGlobalMasterTokenDisplay();

  const srcEl = document.getElementById('globalTokenSource');
  if (srcEl) {
    if (d.tokenSource === 'cli') {
      srcEl.innerHTML = '<span class="pill info">CLI --token override</span>';
      srcEl.style.display = '';
    } else {
      srcEl.innerHTML = '';
      srcEl.style.display = 'none';
    }
  }

  const g = d.globalOAuth || {
    approvedClients: d.oauthApprovedClients || 0,
    clients: d.oauthClients || [],
    activeAccessTokens: d.oauthActiveAccessTokens || 0,
    activeRefreshTokens: d.oauthActiveRefreshTokens || 0
  };
  const sumEl = document.getElementById('globalOAuthSummary');
  if (sumEl) {
    const oc = Number(g.approvedClients) || 0;
    const at = Number(g.activeAccessTokens) || 0;
    const rt = Number(g.activeRefreshTokens) || 0;
    sumEl.innerHTML = '<span>' + oc + ' approved client' + (oc === 1 ? '' : 's') + ' across all workspaces</span> · <span>' + at + ' access · ' + rt + ' refresh</span>';
  }
  const gClients = Array.isArray(g.clients) ? g.clients : [];
  const gKey = JSON.stringify([g.approvedClients || 0, g.activeAccessTokens || 0, g.activeRefreshTokens || 0, gClients]);
  if (gKey !== prevGlobalOAuthKey) {
    prevGlobalOAuthKey = gKey;
    const listEl = document.getElementById('globalOAuthClientsList');
    if (listEl) {
      if (!gClients.length) {
        listEl.innerHTML = '<div class="oauth-clients-empty">No approved OAuth clients across any workspace</div>';
      } else {
        const visible = gClients.slice(0, 4);
        const extra = Math.max(0, gClients.length - 4);
        listEl.innerHTML = visible.map(c =>
          '<button type="button" class="oauth-client-compact" data-open-global-oauth-client="' + esc(c.id) + '" title="' + esc(c.name + (c.workspaceName ? ' (' + c.workspaceName + ')' : '')) + '">' +
          '<span class="oauth-client-name">' + esc(c.name) + '</span>' +
          (c.workspaceName ? '<span class="oauth-client-ws-tag">' + esc(c.workspaceName) + '</span>' : '') +
          '</button>'
        ).join('') + (extra > 0
          ? '<button type="button" class="oauth-client-more" data-open-global-oauth-drawer="1" title="View all ' + gClients.length + ' approved clients">+' + extra + ' more</button>'
          : '');
      }
    }
    const oauthDrawerEl = document.getElementById('oauthDrawer');
    if (oauthDrawerEl && oauthDrawerEl.classList.contains('open') && oauthDrawerScope === 'global') {
      renderOAuthDrawer(d);
    }
  }
}

async function revokeAllGlobalOAuth(btn){
  const yes = await openConfirmModal({
    title: 'Revoke All OAuth Access?',
    body: 'Revoke every approved OAuth client and all access/refresh tokens across ALL workspaces?',
    warning: 'Every OAuth-connected AI agent across all workspaces will be immediately disconnected and must re-authorize.',
    confirmLabel: 'Revoke All Access',
    variant: 'danger'
  });
  if (!yes) return;
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/revoke-oauth', {
      method: 'POST',
      json: { allWorkspaces: true }
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(out.error || ('Failed to revoke all OAuth access (HTTP ' + res.status + ')'), 'err');
    } else {
      showToast('Revoked OAuth access across all workspaces.', 'ok');
    }
    tick();
  } catch (e) {
    showToast('Failed to revoke all OAuth access: ' + (e && e.message ? e.message : 'network error'), 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderGlobalServer(d){
  if (typeof document === 'undefined' || !d) return;
  const addrEl = document.getElementById('globalServerAddr');
  if (addrEl && d.localPort) addrEl.textContent = '127.0.0.1:' + d.localPort;
  const upEl = document.getElementById('globalServerUptime');
  if (upEl && d.serverStartedAt) {
    const started = new Date(d.serverStartedAt).getTime();
    if (isFinite(started)) {
      upEl.textContent = 'Uptime: ' + fmtUptime(Math.max(0, Math.floor((Date.now() - started) / 1000)));
    }
  }
}

function renderLandingGlobal(d){
  if (typeof document === 'undefined' || !d) return;
  renderGlobalTunnels(d);
  renderGlobalSecurity(d);
  renderGlobalServer(d);
}

function navigateToGlobalTunnelManagement(){
  showLandingView({ from: 'workspace' });
  setLandingGlobalTab('links');
}
