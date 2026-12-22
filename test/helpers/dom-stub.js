'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DASHBOARD_DIR = path.resolve(__dirname, '..', '..', 'dashboard');
const { DASHBOARD_SCRIPTS } = require('../../dashboard/js/manifest');
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function decodeBasicEntities(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function makeClassList(el) {
  const getSet = () => new Set(String(el._attrs.get('class') || '').split(/\s+/).filter(Boolean));
  const save = (set) => el._attrs.set('class', [...set].join(' '));
  return {
    add(...names) { const s = getSet(); for (const n of names) if (n) s.add(n); save(s); },
    remove(...names) { const s = getSet(); for (const n of names) s.delete(n); save(s); },
    contains(name) { return getSet().has(name); },
    toggle(name, force) {
      const s = getSet();
      const on = force !== undefined ? !!force : !s.has(name);
      if (on) s.add(name);
      else s.delete(name);
      save(s);
      return on;
    },
    toString() { return el._attrs.get('class') || ''; }
  };
}

function matchSimpleSelector(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  const s = sel.trim();
  if (!s || s === '*') return true;
  let rest = s;
  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const idMatch = rest.match(/#([A-Za-z0-9_-]+)/);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    rest = rest.replace(idMatch[0], '');
  }
  const attrMatches = [...rest.matchAll(/\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g)];
  for (const m of attrMatches) {
    const [, attrName, v1, v2, v3] = m;
    const expected = v1 !== undefined ? v1 : (v2 !== undefined ? v2 : v3);
    if (!el.hasAttribute(attrName)) return false;
    if (expected !== undefined && el.getAttribute(attrName) !== expected) return false;
    rest = rest.replace(m[0], '');
  }
  const classes = [...rest.matchAll(/\.([A-Za-z0-9_-]+)/g)].map(m => m[1]);
  for (const cls of classes) {
    if (!el.classList.contains(cls)) return false;
  }
  return true;
}

function matchSelector(el, selector) {
  const groups = String(selector || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const group of groups) {
    const parts = group.split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    if (!matchSimpleSelector(el, parts[parts.length - 1])) continue;
    if (parts.length === 1) return true;
    let cur = el.parentNode;
    let idx = parts.length - 2;
    while (cur && idx >= 0) {
      if (matchSimpleSelector(cur, parts[idx])) idx--;
      cur = cur.parentNode;
    }
    if (idx < 0) return true;
  }
  return false;
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1;
    this.tagName = String(tagName || 'div').toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this._attrs = new Map();
    this._listeners = new Map();
    this._textContent = '';
    this._innerHTML = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this._open = false;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.style = {
      setProperty(k, v) { this[k] = v; },
      removeProperty(k) { delete this[k]; }
    };
    this.classList = makeClassList(this);
    this.dataset = new Proxy({}, {
      get: (_t, prop) => {
        if (typeof prop !== 'string') return undefined;
        const attr = 'data-' + prop.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
        return this._attrs.get(attr);
      },
      set: (_t, prop, val) => {
        const attr = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
        this._attrs.set(attr, String(val));
        return true;
      },
      deleteProperty: (_t, prop) => {
        const attr = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
        this._attrs.delete(attr);
        return true;
      }
    });
  }

  get id() { return this._attrs.get('id') || ''; }
  set id(v) {
    const oldId = this._attrs.get('id');
    if (oldId && this.ownerDocument?._byId.get(oldId) === this) this.ownerDocument._byId.delete(oldId);
    const next = String(v || '');
    if (next) {
      this._attrs.set('id', next);
      this.ownerDocument?._byId.set(next, this);
    } else {
      this._attrs.delete('id');
    }
  }

  get className() { return this._attrs.get('class') || ''; }
  set className(v) { this._attrs.set('class', String(v || '')); }

  get title() { return this._attrs.get('title') || ''; }
  set title(v) { this._attrs.set('title', String(v || '')); }

  get content() { return this._attrs.get('content') || ''; }
  set content(v) { this._attrs.set('content', String(v || '')); }

  get name() { return this._attrs.get('name') || ''; }
  set name(v) { this._attrs.set('name', String(v || '')); }

  get open() { return !!this._open; }
  set open(v) {
    this._open = !!v;
    if (this._open) this._attrs.set('open', '');
    else this._attrs.delete('open');
  }

  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map(c => c.textContent).join('');
  }
  set textContent(v) {
    this.children = [];
    this._innerHTML = '';
    this._textContent = String(v ?? '');
  }

  get innerHTML() { return this._innerHTML; }
  set innerHTML(html) {
    this._unregisterSubtreeIds();
    this.children = [];
    this._textContent = '';
    this._innerHTML = String(html ?? '');
    if (this._innerHTML.includes('<')) {
      parseHtmlInto(this._innerHTML, this, this.ownerDocument);
    } else {
      this._textContent = decodeBasicEntities(this._innerHTML);
    }
  }

  _unregisterSubtreeIds() {
    for (const child of this.children) {
      child._unregisterSubtreeIds();
      if (child.id && this.ownerDocument?._byId.get(child.id) === child) {
        this.ownerDocument._byId.delete(child.id);
      }
    }
  }

  setAttribute(name, value) {
    const k = String(name).toLowerCase();
    const v = String(value ?? '');
    if (k === 'id') { this.id = v; return; }
    if (k === 'value') this.value = v;
    if (k === 'checked') this.checked = true;
    if (k === 'disabled') this.disabled = true;
    if (k === 'open') this._open = true;
    if (k === 'style') {
      for (const decl of v.split(';')) {
        const colon = decl.indexOf(':');
        if (colon < 0) continue;
        const prop = decl.slice(0, colon).trim().replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        const val = decl.slice(colon + 1).trim();
        if (prop) this.style[prop] = val;
      }
    }
    this._attrs.set(k, v);
  }
  getAttribute(name) {
    const k = String(name).toLowerCase();
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }
  hasAttribute(name) { return this._attrs.has(String(name).toLowerCase()); }
  removeAttribute(name) {
    const k = String(name).toLowerCase();
    if (k === 'disabled') this.disabled = false;
    if (k === 'checked') this.checked = false;
    if (k === 'open') this._open = false;
    this._attrs.delete(k);
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    if (child.id && this.ownerDocument) this.ownerDocument._byId.set(child.id, child);
    return child;
  }

  insertBefore(newNode, refNode) {
    if (!refNode) return this.appendChild(newNode);
    const idx = this.children.indexOf(refNode);
    if (idx < 0) return this.appendChild(newNode);
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    newNode.parentNode = this;
    this.children.splice(idx, 0, newNode);
    if (newNode.id && this.ownerDocument) this.ownerDocument._byId.set(newNode.id, newNode);
    return newNode;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchSelector(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (matchSelector(ch, selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  removeEventListener(type, fn) {
    const arr = this._listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }

  dispatchEvent(ev) {
    const event = {
      type: ev.type,
      target: ev.target || this,
      currentTarget: this,
      key: ev.key || '',
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      ...ev
    };
    let cur = this;
    while (cur) {
      event.currentTarget = cur;
      const list = cur._listeners?.get(event.type) || [];
      for (const fn of [...list]) fn.call(cur, event);
      if (event.propagationStopped) break;
      cur = cur.parentNode;
    }
    if (!event.propagationStopped && this.ownerDocument && typeof this.ownerDocument.dispatchEvent === 'function') {
      event.currentTarget = this.ownerDocument;
      this.ownerDocument.dispatchEvent(event);
    }
    return !event.defaultPrevented;
  }

  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null; }
  select() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { top: 0, left: 0, right: 100, bottom: 24, width: 100, height: 24 }; }
}

function parseAttributes(attrText, el, idCounts) {
  const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    const name = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
    const decoded = decodeBasicEntities(val);
    if (name === 'id' && idCounts) {
      idCounts.set(decoded, (idCounts.get(decoded) || 0) + 1);
    }
    el.setAttribute(name, decoded);
  }
}

function parseHtmlInto(html, rootEl, doc, idCounts = null) {
  const cleaned = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

  const stack = [rootEl];
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(cleaned)) !== null) {
    const [, closing, tag, attrs, selfClose, text] = m;
    const parent = stack[stack.length - 1];
    if (text !== undefined) {
      const trimmed = decodeBasicEntities(text);
      if (trimmed.trim()) {
        parent._textContent += trimmed;
        if (parent.tagName === 'TEXTAREA') parent.value = parent._textContent;
      }
      continue;
    }
    const lowerTag = tag.toLowerCase();
    if (closing) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName.toLowerCase() === lowerTag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const el = new FakeElement(lowerTag, doc);
    parseAttributes(attrs || '', el, idCounts);
    parent.appendChild(el);
    if (!selfClose && !VOID_TAGS.has(lowerTag)) {
      stack.push(el);
    }
  }
}

/**
 * Parses dashboard/index.html structurally (without executing JS) for ID uniqueness,
 * landmark hierarchy, and accessibility/attribute contract assertions.
 */
function parseDashboardHtml(htmlPath = path.join(DASHBOARD_DIR, 'index.html')) {
  const rawHtml = fs.readFileSync(htmlPath, 'utf8');
  const idCounts = new Map();
  const doc = { _byId: new Map() };
  const root = new FakeElement('html', doc);
  parseHtmlInto(rawHtml, root, doc, idCounts);
  const duplicateIds = [...idCounts.entries()].filter(([, count]) => count > 1).map(([id]) => id);
  return {
    rawHtml,
    root,
    idCounts,
    duplicateIds,
    getElementById: (id) => doc._byId.get(id) || null,
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel)
  };
}

/**
 * Executes dashboard/app.js in an isolated node:vm context backed by the parsed
 * dashboard/index.html FakeDocument so runtime UI flows can be tested directly.
 */
function loadDashboardApp({
  adminSecret = 'test-admin-secret-1234',
  initialUrl = 'http://127.0.0.1:9494/',
  storage = {},
  fetchHandler = null
} = {}) {
  const rawHtml = fs.readFileSync(path.join(DASHBOARD_DIR, 'index.html'), 'utf8')
    .replace(/__EASY_MCP_ADMIN__/g, adminSecret)
    .replace(/__EASY_MCP_VERSION__/g, '3.0.0-alpha.4');
  const scriptEntries = DASHBOARD_SCRIPTS.map(rel => {
    const filePath = path.join(DASHBOARD_DIR, 'js', rel);
    return { filename: filePath, source: fs.readFileSync(filePath, 'utf8') };
  });

  const docListeners = new Map();
  const winListeners = new Map();
  const timers = new Set();
  const intervals = new Set();

  const document = {
    _byId: new Map(),
    hidden: false,
    title: 'Easy MCP',
    activeElement: null,
    documentElement: null,
    body: null,
    head: null,
    createElement(tag) { return new FakeElement(tag, document); },
    getElementById(id) { return this._byId.get(id) || null; },
    querySelector(sel) { return this.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      const list = docListeners.get(ev.type) || [];
      for (const fn of [...list]) fn(ev);
    }
  };

  document.documentElement = new FakeElement('html', document);
  parseHtmlInto(rawHtml, document.documentElement, document);
  document.head = document.querySelector('head') || new FakeElement('head', document);
  document.body = document.querySelector('body') || new FakeElement('body', document);

  const metaAdmin = new FakeElement('meta', document);
  metaAdmin.setAttribute('name', 'easy-mcp-admin');
  metaAdmin.setAttribute('content', adminSecret);
  document.head.appendChild(metaAdmin);

  const lsMap = new Map(Object.entries({ 'emcp-intro-seen': '1', ...storage }));
  const localStorage = {
    getItem: (k) => (lsMap.has(String(k)) ? lsMap.get(String(k)) : null),
    setItem: (k, v) => { lsMap.set(String(k), String(v)); },
    removeItem: (k) => { lsMap.delete(String(k)); },
    clear: () => { lsMap.clear(); }
  };

  const urlObj = new URL(initialUrl);
  const location = {
    href: urlObj.href,
    origin: urlObj.origin,
    protocol: urlObj.protocol,
    host: urlObj.host,
    hostname: urlObj.hostname,
    port: urlObj.port,
    pathname: urlObj.pathname,
    search: urlObj.search,
    hash: urlObj.hash,
    reload() {}
  };

  const history = {
    replaceState(_state, _title, nextUrl) {
      if (!nextUrl) return;
      const u = new URL(nextUrl, location.origin);
      location.href = u.href;
      location.pathname = u.pathname;
      location.search = u.search;
      location.hash = u.hash;
    },
    pushState(_state, _title, nextUrl) {
      this.replaceState(_state, _title, nextUrl);
    }
  };

  const fetchCalls = [];
  let sseController = null;

  const mockFetch = async (url, opts = {}) => {
    const reqUrl = String(url);
    fetchCalls.push({ url: reqUrl, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });

    if (reqUrl.startsWith('/api/events')) {
      const encoder = new TextEncoder();
      const queue = [];
      let waiter = null;
      let closed = false;
      sseController = {
        push(eventName, payloadObj) {
          if (closed) return;
          const raw = `event: ${eventName}\ndata: ${JSON.stringify(payloadObj)}\n\n`;
          const bytes = encoder.encode(raw);
          if (waiter) { const w = waiter; waiter = null; w({ value: bytes, done: false }); }
          else queue.push(bytes);
        },
        close() {
          closed = true;
          if (waiter) { const w = waiter; waiter = null; w({ value: undefined, done: true }); }
        }
      };
      if (opts.signal) {
        opts.signal.addEventListener('abort', () => sseController.close(), { once: true });
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
        body: {
          getReader() {
            return {
              read() {
                if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
                if (closed) return Promise.resolve({ value: undefined, done: true });
                return new Promise((resolve) => { waiter = resolve; });
              },
              cancel() { closed = true; return Promise.resolve(); }
            };
          }
        }
      };
    }

    if (typeof fetchHandler === 'function') {
      const handled = await fetchHandler(reqUrl, opts);
      if (handled) {
        const status = handled.status ?? 200;
        const bodyData = handled.json !== undefined ? handled.json : (handled.body ?? {});
        const textVal = typeof bodyData === 'string' ? bodyData : JSON.stringify(bodyData);
        return {
          ok: status >= 200 && status < 300,
          status,
          headers: { get: (k) => (handled.headers?.[k.toLowerCase()] || 'application/json') },
          json: async () => (typeof bodyData === 'string' ? JSON.parse(bodyData) : bodyData),
          text: async () => textVal
        };
      }
    }

    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({}),
      text: async () => '{}'
    };
  };

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    document,
    location,
    history,
    localStorage,
    sessionStorage: localStorage,
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: mockFetch,
    URL,
    URLSearchParams,
    TextDecoder,
    TextEncoder,
    ReadableStream,
    AbortController,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
    requestAnimationFrame: (fn) => { fn(); return 0; },
    setTimeout: (fn, ms) => {
      const id = setTimeout(() => { timers.delete(id); fn(); }, Math.max(0, Number(ms) || 0));
      if (typeof id.unref === 'function') id.unref();
      timers.add(id);
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); clearTimeout(id); },
    setInterval: () => {
      const token = Symbol('interval');
      intervals.add(token);
      return token;
    },
    clearInterval: (id) => { intervals.delete(id); },
    confirm: () => true,
    prompt: () => null
  };
  sandbox.window = sandbox;
  sandbox.window.innerWidth = 1280;
  sandbox.window.innerHeight = 800;
  sandbox.window.addEventListener = (type, fn) => {
    if (!winListeners.has(type)) winListeners.set(type, []);
    winListeners.get(type).push(fn);
  };
  sandbox.window.dispatchEvent = (ev) => {
    const list = winListeners.get(ev.type) || [];
    for (const fn of [...list]) fn(ev);
  };

  const context = vm.createContext(sandbox);
  for (const entry of scriptEntries) {
    vm.runInContext(entry.source, context, { filename: entry.filename });
  }

  async function flush(turns = 6) {
    for (let i = 0; i < turns; i++) {
      await new Promise(r => setImmediate(r));
    }
  }

  function destroy() {
    if (sseController) sseController.close();
    for (const id of timers) clearTimeout(id);
    timers.clear();
  }

  return {
    window: sandbox,
    document,
    location,
    localStorage,
    fetchCalls,
    getSseController: () => sseController,
    getIntervalCount: () => intervals.size,
    flush,
    destroy,
    eval: (code) => vm.runInContext(code, context)
  };
}

module.exports = {
  FakeElement,
  parseDashboardHtml,
  loadDashboardApp
};
