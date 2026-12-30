function esc(s){ return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

function folderNameOf(p){
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.pop() || String(p || '');
}

function prettyJson(s){
  try { return JSON.stringify(JSON.parse(s), null, 2); } catch (e) { return String(s || ''); }
}

function detailRow(k, v, pre, titleAttr, copyValue){
  if (copyValue) {
    return '<div class="detail-row"><div class="detail-head-row"><div class="k">' + esc(k) + '</div>' +
      '<button type="button" class="copy-mini" data-copy-text="' + esc(copyValue) + '">Copy</button></div>' +
      '<div class="v' + (pre ? ' detail-pre mono' : ' mono') + '"' +
      (titleAttr ? ' title="' + esc(titleAttr) + '"' : '') + '>' + esc(v) + '</div></div>';
  }
  return '<div class="detail-row"><div class="k">' + esc(k) + '</div>' +
    '<div class="v' + (pre ? ' detail-pre mono' : ' mono') + '"' +
    (titleAttr ? ' title="' + esc(titleAttr) + '"' : '') + '>' + esc(v) + '</div></div>';
}

function detailHtmlRow(k, html){
  return '<div class="detail-row"><div class="k">' + esc(k) + '</div><div class="v">' + html + '</div></div>';
}

function detailMetaGrid(items){
  const list = (Array.isArray(items) ? items : []).filter(it =>
    it && (it.html != null ? it.html !== '' : (it.v !== undefined && it.v !== null && it.v !== ''))
  );
  if (!list.length) return '';
  const cells = list.map(it => {
    const valHtml = it.html != null ? String(it.html) : esc(String(it.v));
    const titleAttr = it.title ? ' title="' + esc(it.title) + '"' : '';
    const copyBtn = it.copyValue
      ? '<button type="button" class="copy-mini meta-copy-btn" data-copy-text="' + esc(it.copyValue) + '">Copy</button>'
      : '';
    const cls = 'detail-meta-item' + (it.wide ? ' is-wide' : '');
    return '<div class="' + cls + '">' +
      '<div class="detail-meta-head"><span class="k">' + esc(it.k) + '</span>' + copyBtn + '</div>' +
      '<div class="v mono"' + titleAttr + '>' + valHtml + '</div>' +
      '</div>';
  }).join('');
  return '<div class="detail-meta-grid">' + cells + '</div>';
}

function renderAppDropdownHtml({ id, value, options, disabled = false, ariaLabel = '', compact = false, alignRight = false, block = true, onchange = '' }){
  const list = Array.isArray(options) ? options : [];
  const curVal = String(value ?? (list[0] ? list[0].value : ''));
  const selectedOpt = list.find(o => String(o.value) === curVal) || list[0] || { value: curVal, label: curVal };
  const disAttr = disabled ? ' disabled' : '';
  const wrapCls = 'app-dropdown' +
    (block && !compact ? ' app-dropdown-block' : '') +
    (compact ? ' app-dropdown-compact' : '') +
    (alignRight ? ' app-dropdown-right' : '') +
    (disabled ? ' is-disabled' : '');
  const checkSvg = '<svg class="app-dropdown-check" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
  const menuOptsHtml = list.map(o => {
    const isSel = String(o.value) === curVal;
    return '<button type="button" role="option" class="app-dropdown-option' + (isSel ? ' is-selected' : '') + '" data-dd-value="' + esc(o.value) + '" aria-selected="' + (isSel ? 'true' : 'false') + '">' +
      '<span class="app-dropdown-opt-text">' +
        '<span class="app-dropdown-opt-label">' + esc(o.label) + '</span>' +
        (o.desc ? '<span class="app-dropdown-opt-desc">' + esc(o.desc) + '</span>' : '') +
      '</span>' +
      checkSvg +
    '</button>';
  }).join('');
  return '<div class="' + wrapCls + '" data-dropdown-for="' + esc(id) + '">' +
    '<input type="hidden" class="app-select-native" id="' + esc(id) + '" value="' + esc(selectedOpt.value) + '"' +
      (ariaLabel ? ' aria-label="' + esc(ariaLabel) + '"' : '') +
      (onchange ? ' onchange="' + esc(onchange) + '"' : '') +
      disAttr + '>' +
    '<button type="button" class="app-dropdown-trigger" aria-haspopup="listbox" aria-expanded="false"' +
      (ariaLabel ? ' aria-label="' + esc(ariaLabel) + '"' : '') + disAttr + '>' +
      '<span class="app-dropdown-label">' + esc(selectedOpt.label) + '</span>' +
      '<svg class="app-dropdown-chev" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>' +
    '</button>' +
    '<div class="app-dropdown-menu" role="listbox"' + (ariaLabel ? ' aria-label="' + esc(ariaLabel) + '"' : '') + '>' +
      menuOptsHtml +
    '</div>' +
  '</div>';
}

function syncAppDropdownUi(selectOrId, nextValue){
  if (typeof document === 'undefined') return;
  const sel = typeof selectOrId === 'string' ? document.getElementById(selectOrId) : selectOrId;
  if (!sel) return;
  const val = nextValue !== undefined ? String(nextValue) : String(sel.value ?? '');
  if (nextValue !== undefined && sel.value !== val) {
    sel.value = val;
  }
  const wrap = sel.closest ? sel.closest('.app-dropdown') : null;
  if (!wrap) return;
  const opts = [...wrap.querySelectorAll('.app-dropdown-option')];
  let activeLabel = val;
  for (const opt of opts) {
    const optVal = opt.dataset?.ddValue ?? opt.getAttribute('data-dd-value') ?? '';
    const isSel = optVal === val;
    opt.classList.toggle('is-selected', isSel);
    opt.setAttribute('aria-selected', isSel ? 'true' : 'false');
    if (isSel) {
      const lblEl = opt.querySelector('.app-dropdown-opt-label');
      activeLabel = lblEl ? lblEl.textContent : opt.textContent.trim();
    }
  }
  const triggerLbl = wrap.querySelector('.app-dropdown-label');
  if (triggerLbl) triggerLbl.textContent = activeLabel;
  const trigger = wrap.querySelector('.app-dropdown-trigger');
  if (trigger) trigger.disabled = !!sel.disabled;
  wrap.classList.toggle('is-disabled', !!sel.disabled);
}

function closeAllAppDropdowns(exceptWrap){
  if (typeof document === 'undefined') return;
  document.querySelectorAll('.app-dropdown.is-open').forEach(dd => {
    if (exceptWrap && dd === exceptWrap) return;
    dd.classList.remove('is-open', 'is-drop-up');
    const trg = dd.querySelector('.app-dropdown-trigger');
    if (trg) trg.setAttribute('aria-expanded', 'false');
  });
}

function textareaRowMarkup(value, opts){
  const str = String(value ?? '');
  let rows;
  if (opts && Number.isInteger(opts.rows) && opts.rows > 0) {
    rows = opts.rows;
  } else {
    const lineCount = str ? str.split(/\r?\n/).length : 1;
    const minRows = (opts && Number.isInteger(opts.minRows) && opts.minRows > 0) ? opts.minRows : 2;
    const maxRows = (opts && Number.isInteger(opts.maxRows) && opts.maxRows > 0) ? opts.maxRows : 14;
    rows = Math.max(minRows, Math.min(maxRows, lineCount));
  }
  const cls = 'detail-textarea mono' +
    (opts && opts.wrap ? ' wrap' : '') +
    (opts && opts.variant === 'err' ? ' err' : '');
  return '<textarea class="' + cls + '" readonly rows="' + rows + '" spellcheck="false">' + esc(str) + '</textarea>';
}

function detailTextareaRow(k, v, opts){
  const copyBtn = (opts && opts.copyable)
    ? '<button type="button" class="copy-mini" data-copy-textarea="1">Copy</button>'
    : '';
  return '<div class="detail-row">' +
    '<div class="detail-head-row"><div class="k">' + esc(k) + '</div>' + copyBtn + '</div>' +
    '<div class="v">' + textareaRowMarkup(v, opts) + '</div></div>';
}

function clock(iso){
  try {
    return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  } catch (e) { return String(iso); }
}

function timeAgo(iso){
  if (!iso) return '—';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '—';
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  return Math.floor(s / 86400) + 'd ago';
}

function formatDurationShort(ms){
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return Math.round(n) + ' ms';
  if (n < 60000) return (n / 1000).toFixed(1) + 's';
  const m = Math.floor(n / 60000);
  const s = Math.floor((n % 60000) / 1000);
  return m + 'm ' + s + 's';
}

function fmtBytesShort(n){
  const b = Number(n) || 0;
  if (!b) return '—';
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1048576).toFixed(1) + ' MB';
}

function stableStringify(val){
  if (val === null || val === undefined) return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(stableStringify).join(',') + ']';
  if (typeof val === 'object') {
    const keys = Object.keys(val).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(val[k])).join(',') + '}';
  }
  return JSON.stringify(val);
}

function flashButtonLabel(btn, tempContent, durationMs = 1400, isHtml = false){
  if (!btn) return;
  if (btn._flashTimer) {
    clearTimeout(btn._flashTimer);
    btn._flashTimer = null;
  } else {
    btn._origLabel = isHtml ? btn.innerHTML : btn.textContent;
    btn._origIsHtml = !!isHtml;
  }
  if (isHtml) btn.innerHTML = tempContent;
  else btn.textContent = tempContent;
  btn._flashTimer = setTimeout(() => {
    btn._flashTimer = null;
    if (btn._origIsHtml) btn.innerHTML = btn._origLabel;
    else btn.textContent = btn._origLabel;
  }, durationMs);
}

function copyEl(id, btn){
  const el = document.getElementById(id);
  if (!el) return;
  const val = String(el.value || '').trim();
  if (!val || (id === 'mcpUrl' && !/^https?:\/\//i.test(val))) {
    showToast('No endpoint URL is ready to copy yet.', 'err');
    return;
  }
  el.select();
  if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
    showToast('Copy failed — clipboard API unavailable.', 'err');
    return;
  }
  navigator.clipboard.writeText(val).then(() => {
    flashButtonLabel(
      btn,
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"/></svg> Copied!',
      1400,
      true
    );
  }).catch(() => {
    showToast('Copy failed — clipboard permission denied.', 'err');
  });
}

function showToast(message, type, opts){
  if (typeof document === 'undefined') return;
  const stack = document.getElementById('toastStack');
  if (!stack) return;
  const kind = (type === 'ok' || type === 'err' || type === 'warn' || type === 'info') ? type : 'info';
  const durationMs = Math.max(1500, Number(opts && opts.durationMs) || (kind === 'err' ? 5200 : 3400));
  while (stack.children.length >= 4) {
    stack.firstElementChild.remove();
  }
  const el = document.createElement('div');
  el.className = 'toast-item toast-' + kind;
  el.setAttribute('role', kind === 'err' ? 'alert' : 'status');
  el.innerHTML = '<span class="toast-dot" aria-hidden="true"></span><span class="toast-msg">' + esc(message || '') + '</span>';
  const dismiss = () => {
    if (el._dismissed) return;
    el._dismissed = true;
    if (el._timer) { clearTimeout(el._timer); el._timer = null; }
    el.classList.remove('visible');
    setTimeout(() => { try { el.remove(); } catch {} }, 200);
  };
  el.addEventListener('click', dismiss);
  stack.appendChild(el);
  void el.offsetHeight;
  el.classList.add('visible');
  el._timer = setTimeout(dismiss, durationMs);
}

function syncBodyScrollLock(){
  const anyDrawer = !!document.querySelector('#callDrawer.open, #toolDrawer.open, #consoleDrawer.open, #oauthDrawer.open, #presetsDrawer.open, #cliToolDrawer.open');
  const anyModal = ['oauthApprovalOverlay', 'rotateTokenOverlay', 'revertModalOverlay', 'introOverlay', 'releaseNotesOverlay', 'tailscaleMissingOverlay', 'deleteWorkspaceOverlay', 'confirmModalOverlay'].some(id => {
    const el = document.getElementById(id);
    return el && el.style.display && el.style.display !== 'none';
  });
  document.body.classList.toggle('scroll-locked', anyDrawer || anyModal);
}

function openConfirmModal(opts){
  const cfg = opts && typeof opts === 'object' ? opts : {};
  if (typeof document === 'undefined') return Promise.resolve(true);
  const ov = document.getElementById('confirmModalOverlay');
  if (!ov) return Promise.resolve(true);
  if (confirmModalResolver) {
    const prev = confirmModalResolver;
    confirmModalResolver = null;
    prev(false);
  }
  const titleEl = document.getElementById('confirmModalTitle');
  const bodyEl = document.getElementById('confirmModalBody');
  const warnEl = document.getElementById('confirmModalWarn');
  const cancelBtn = document.getElementById('confirmModalCancelBtn');
  const confirmBtn = document.getElementById('confirmModalConfirmBtn');
  const variant = cfg.variant === 'danger' ? 'danger' : (cfg.variant === 'warn' ? 'warn' : 'primary');

  if (titleEl) {
    titleEl.textContent = cfg.title || 'Confirm Action';
    titleEl.style.color = variant === 'danger' ? 'var(--err)' : (variant === 'warn' ? 'var(--gold)' : 'var(--text)');
  }
  if (bodyEl) {
    if (cfg.body) {
      bodyEl.textContent = String(cfg.body);
      bodyEl.style.display = 'block';
    } else {
      bodyEl.textContent = '';
      bodyEl.style.display = 'none';
    }
  }
  if (warnEl) {
    if (cfg.warning) {
      warnEl.textContent = String(cfg.warning);
      warnEl.className = 'modal-warn' + (variant === 'warn' ? ' is-warn' : '');
      warnEl.style.display = 'block';
    } else {
      warnEl.textContent = '';
      warnEl.style.display = 'none';
    }
  }
  if (cancelBtn) cancelBtn.textContent = cfg.cancelLabel || 'Cancel';
  if (confirmBtn) {
    confirmBtn.textContent = cfg.confirmLabel || 'Confirm';
    if (variant === 'danger') {
      confirmBtn.className = 'btn btn-danger-ghost confirm-btn-danger';
    } else if (variant === 'warn') {
      confirmBtn.className = 'btn confirm-btn-warn';
    } else {
      confirmBtn.className = 'btn btn-primary';
    }
  }
  ov.style.display = 'flex';
  syncBodyScrollLock();
  if (confirmBtn && typeof confirmBtn.focus === 'function') {
    const focusTarget = (variant === 'danger' && cancelBtn) ? cancelBtn : confirmBtn;
    setTimeout(() => {
      if (isOverlayVisible('confirmModalOverlay') && typeof focusTarget.focus === 'function') focusTarget.focus();
    }, 0);
  }
  return new Promise((resolve) => {
    confirmModalResolver = resolve;
  });
}

function resolveConfirmModal(result){
  const ov = typeof document !== 'undefined' ? document.getElementById('confirmModalOverlay') : null;
  if (ov) ov.style.display = 'none';
  if (typeof syncBodyScrollLock === 'function') syncBodyScrollLock();
  const resolver = confirmModalResolver;
  confirmModalResolver = null;
  if (typeof resolver === 'function') resolver(!!result);
}

function scrollToCard(cardId){
  const el = typeof document !== 'undefined' && document.getElementById(cardId);
  if (!el) return;
  if (el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  el.classList.remove('card-flash');
  void el.offsetWidth;
  el.classList.add('card-flash');
  setTimeout(() => { el.classList.remove('card-flash'); }, 1100);
}

function syncScrollFades(targetEl){
  if (typeof document === 'undefined') return;
  const list = targetEl ? [targetEl] : [...document.querySelectorAll('.scroll-box')];
  for (const el of list) {
    const thead = el.querySelector('thead');
    const isHiddenHead = !thead || (el.querySelector('table')?.classList.contains('is-empty'));
    const thH = (!isHiddenHead && thead.offsetHeight) ? thead.offsetHeight : 0;
    el.style.setProperty('--thead-h', thH + 'px');
    const canScroll = el.scrollHeight > el.clientHeight + 2;
    const top = canScroll && el.scrollTop > 2;
    const bottom = canScroll && (el.scrollTop + el.clientHeight < el.scrollHeight - 2);
    el.classList.toggle('fade-top', top && !bottom);
    el.classList.toggle('fade-bottom', bottom && !top);
    el.classList.toggle('fade-both', top && bottom);
  }
}

function scrollJobsCardToBottom(){
  if (typeof document === 'undefined') return;
  const jobsCard = document.getElementById('jobsCard');
  if (!jobsCard || jobsCard.style.display === 'none') return;
  const scrollBox = jobsCard.querySelector('.scroll-box');
  if (!scrollBox) return;
  scrollBox.scrollTop = scrollBox.scrollHeight;
  syncScrollFades(scrollBox);
}

function syncScrollBlurEl(scrollEl){
  if (!scrollEl || !scrollEl.classList) return;
  const canScroll = scrollEl.scrollHeight > scrollEl.clientHeight + 2;
  const top = canScroll && scrollEl.scrollTop > 2;
  const bottom = canScroll && (scrollEl.scrollTop + scrollEl.clientHeight < scrollEl.scrollHeight - 2);
  scrollEl.classList.toggle('fade-top', top && !bottom);
  scrollEl.classList.toggle('fade-bottom', bottom && !top);
  scrollEl.classList.toggle('fade-both', top && bottom);
}

function normalizeSearchText(str){
  return String(str || '')
    .toLowerCase()
    .replace(/[_\-\\/.,:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesSingleFieldTokens(fieldVal, rawQ, normQ, tokens){
  if (!fieldVal) return false;
  const raw = String(fieldVal).toLowerCase();
  if (raw.includes(rawQ)) return true;
  const norm = normalizeSearchText(raw);
  if (normQ && norm.includes(normQ)) return true;
  if (!tokens.length) return true;
  return tokens.every(tok => {
    if (raw.includes(tok)) return true;
    const normTok = normalizeSearchText(tok);
    return normTok ? norm.includes(normTok) : true;
  });
}

function matchesToolSearch(tool, friendlyName, query, opts){
  const rawQ = String(query || '').trim().toLowerCase();
  if (!rawQ) return true;
  if (!tool) return false;
  const normQ = normalizeSearchText(rawQ);
  const tokens = rawQ.split(/\s+/).filter(Boolean);
  if (matchesSingleFieldTokens(tool.name, rawQ, normQ, tokens)) return true;
  if (matchesSingleFieldTokens(friendlyName, rawQ, normQ, tokens)) return true;
  if (tool.category) {
    const rawCat = String(tool.category).toLowerCase();
    const normCat = normalizeSearchText(rawCat);
    if (rawCat.includes(rawQ) || (normQ && normCat.includes(normQ))) return true;
  }
  if (opts && opts.includeSummary) {
    for (const txt of [tool.summary, tool.description]) {
      if (!txt) continue;
      const rawTxt = String(txt).toLowerCase();
      if (rawTxt.includes(rawQ) || (normQ && normalizeSearchText(rawTxt).includes(normQ))) return true;
    }
  }
  return false;
}

function matchesSearchQuery(parts, query){
  const rawQ = String(query || '').trim().toLowerCase();
  if (!rawQ) return true;
  const list = Array.isArray(parts) ? parts : [parts];
  const rawHay = list.filter(Boolean).join(' ').toLowerCase();
  if (rawHay.includes(rawQ)) return true;
  const normHay = normalizeSearchText(rawHay);
  const tokens = rawQ.split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  return tokens.every(tok => {
    if (rawHay.includes(tok)) return true;
    const normTok = normalizeSearchText(tok);
    return normTok ? normHay.includes(normTok) : true;
  });
}

function syncProfileScrollBlurs(targetEl){
  if (typeof document === 'undefined') return;
  if (targetEl) {
    syncScrollBlurEl(targetEl);
    return;
  }
  const listEl = document.getElementById('profilesList');
  const detailEl = document.getElementById('profileDetailContent');
  const landingWsEl = document.getElementById('landingWorkspaceList');
  if (listEl) syncScrollBlurEl(listEl);
  if (detailEl) syncScrollBlurEl(detailEl);
  if (landingWsEl) syncScrollBlurEl(landingWsEl);
}

function isOverlayVisible(id){
  const el = document.getElementById(id);
  return !!(el && el.style.display && el.style.display !== 'none');
}

function isDrawerOpen(id){
  const el = document.getElementById(id);
  return !!(el && el.classList.contains('open'));
}

function reconcileTableRows(tbody, items, getKey, emptyRowHtml, opts){
  if (!tbody) return;
  if (!items.length) {
    tbody.innerHTML = emptyRowHtml || '';
    return;
  }
  const animateShift = !!(opts && opts.animateShift);
  const pacedReveal = !!(opts && opts.pacedReveal);
  const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const nowMs = Date.now();
  const prevReconcileAt = Number(tbody._lastReconcileAt) || 0;
  const isRapidBurst = !pacedReveal && prevReconcileAt > 0 && (nowMs - prevReconcileAt) < 280;
  tbody._lastReconcileAt = nowMs;
  const doAnim = animateShift && !reducedMotion;

  const scrollBox = typeof tbody.closest === 'function' ? tbody.closest('.scroll-box') : null;
  const preserveScroll = !!(scrollBox && (scrollBox.scrollTop || 0) > 8);
  const prevScrollHeight = preserveScroll ? (scrollBox.scrollHeight || 0) : 0;
  const prevScrollTop = preserveScroll ? (scrollBox.scrollTop || 0) : 0;

  const prevTops = new Map();
  let hadDataRows = false;
  for (const child of [...tbody.children]) {
    if (child._shiftTimer) {
      clearTimeout(child._shiftTimer);
      child._shiftTimer = null;
    }
    if (child.style && (child.style.transform || child.style.transition)) {
      child.style.transition = '';
      child.style.transform = '';
    }
    const k = getKey(child);
    if (k) {
      hadDataRows = true;
      if (doAnim && !isRapidBurst && !preserveScroll) {
        prevTops.set(k, child.getBoundingClientRect().top);
      }
    }
  }

  const desiredKeys = new Set(items.map(it => it.key));
  const existing = new Map();
  for (const child of [...tbody.children]) {
    const k = getKey(child);
    if (!k || !desiredKeys.has(k)) {
      child.remove();
    } else {
      existing.set(k, child);
    }
  }

  let tmp = null;
  const insertedRows = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    let tr = existing.get(it.key);
    if (tr) {
      if (tr.dataset.rowState !== it.stateKey) {
        // Patch live batch rows in place so the shimmer on the "Batch" line never resets and sublines update smoothly
        if (it.liveBatch && tr.classList.contains('call-batch-live')) {
          const headTextEl = tr.querySelector('.call-batch-head-text');
          if (headTextEl) headTextEl.innerHTML = it.batchHeadHtml || '';
          const subBox = tr.querySelector('.call-batch-sublines');
          if (subBox && Array.isArray(it.liveSteps)) {
            const existingByIdx = new Map();
            for (const el of [...subBox.children]) {
              const idxKey = el.dataset.stepIndex || el.dataset.stepKey || '';
              if (idxKey) existingByIdx.set(idxKey, el);
            }
            for (let pos = 0; pos < it.liveSteps.length; pos++) {
              const st = it.liveSteps[pos];
              const idxKey = st.index != null ? String(st.index) : String(st.tool ?? pos);
              const sk = idxKey + ':' + batchStepStateCode(st);
              let node = existingByIdx.get(idxKey);
              if (node) {
                if (node.dataset.stepKey !== sk) {
                  const holder = document.createElement('div');
                  holder.innerHTML = formatBatchStepSublineHtml(st, false);
                  const nextNode = holder.firstElementChild;
                  if (nextNode) {
                    node.className = nextNode.className;
                    node.dataset.stepKey = sk;
                    node.innerHTML = nextNode.innerHTML;
                  }
                }
              } else {
                const holder = document.createElement('div');
                holder.innerHTML = formatBatchStepSublineHtml(st, doAnim);
                node = holder.firstElementChild;
                if (node) existingByIdx.set(idxKey, node);
              }
              if (node && subBox.children[pos] !== node) {
                subBox.insertBefore(node, subBox.children[pos] || null);
              }
            }
            subBox.style.display = subBox.children.length ? '' : 'none';
          }
          tr.dataset.rowState = it.stateKey;
        } else {
          if (!tmp) tmp = document.createElement('tbody');
          tmp.innerHTML = it.html;
          const parsed = tmp.firstElementChild;
          if (parsed) {
            tr.className = parsed.className;
            if (parsed.dataset.liveCallId) tr.dataset.liveCallId = parsed.dataset.liveCallId;
            else delete tr.dataset.liveCallId;
            if (parsed.dataset.callId) tr.dataset.callId = parsed.dataset.callId;
            else delete tr.dataset.callId;
            if (parsed.dataset.jobRowId) tr.dataset.jobRowId = parsed.dataset.jobRowId;
            else delete tr.dataset.jobRowId;
            tr.innerHTML = parsed.innerHTML;
            tr.dataset.rowState = it.stateKey;
          }
        }
      }
    } else {
      if (!tmp) tmp = document.createElement('tbody');
      tmp.innerHTML = it.html;
      tr = tmp.firstElementChild;
      if (tr) {
        tr.dataset.rowState = it.stateKey;
        insertedRows.push(tr);
      }
    }
    if (tr && tbody.children[i] !== tr) {
      tbody.insertBefore(tr, tbody.children[i] || null);
    }
  }

  if (preserveScroll && scrollBox) {
    const nextScrollHeight = scrollBox.scrollHeight || 0;
    const heightDelta = nextScrollHeight - prevScrollHeight;
    if (heightDelta > 0) {
      scrollBox.scrollTop = prevScrollTop + heightDelta;
    }
  }

  if (doAnim && hadDataRows && !preserveScroll) {
    const animateInserts = insertedRows.length <= 4;
    if (animateInserts) {
      for (const tr of insertedRows) {
        tr.classList.add('call-row-enter');
        if (tr._enterTimer) clearTimeout(tr._enterTimer);
        tr._enterTimer = setTimeout(() => {
          tr.classList.remove('call-row-enter');
          tr._enterTimer = null;
        }, 280);
      }
    }
    if (!isRapidBurst && insertedRows.length <= 3 && prevTops.size > 0) {
      const shifted = [];
      for (const child of [...tbody.children]) {
        const k = getKey(child);
        if (!k || !prevTops.has(k)) continue;
        const oldTop = prevTops.get(k);
        const newTop = child.getBoundingClientRect().top;
        const deltaY = oldTop - newTop;
        if (Math.abs(deltaY) >= 1) {
          shifted.push({ el: child, deltaY });
        }
      }
      if (shifted.length) {
        for (const s of shifted) {
          if (s.el._shiftTimer) { clearTimeout(s.el._shiftTimer); s.el._shiftTimer = null; }
          s.el.style.transition = 'none';
          s.el.style.transform = 'translateY(' + s.deltaY + 'px)';
        }
        void tbody.offsetHeight;
        const shiftDurMs = pacedReveal ? 140 : 220;
        const shiftCleanupMs = pacedReveal ? 165 : 250;
        for (const s of shifted) {
          s.el.style.transition = 'transform ' + shiftDurMs + 'ms cubic-bezier(0.22, 1, 0.36, 1)';
          s.el.style.transform = '';
          s.el._shiftTimer = setTimeout(() => {
            s.el.style.transition = '';
            s.el.style.transform = '';
            s.el._shiftTimer = null;
          }, shiftCleanupMs);
        }
      }
    }
  }
}
