'use strict';

const { execFile } = require('child_process');

const MIN_DETACH_AFTER_MS = 100;
const MAX_DETACH_AFTER_MS = 25000;
const DEFAULT_DETACH_AFTER_MS = 20000;

function clampDetachAfterMs(val) {
  if (val === undefined || val === null) return DEFAULT_DETACH_AFTER_MS;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DETACH_AFTER_MS;
  return Math.min(Math.max(MIN_DETACH_AFTER_MS, Math.floor(n)), MAX_DETACH_AFTER_MS);
}

function sleepAbortable(ms, signal) {
  const delay = Math.max(0, Number(ms) || 0);
  if (signal && signal.aborted) return Promise.resolve(false);
  if (delay <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(false);
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      resolve(true);
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function formatDurationMs(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return `${Math.round(n)}ms`;
  const s = Math.round(n / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function killProcessTree(pid, { graceMs = 1500 } = {}) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const tk = execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 4000 }, (err) => {
        if (err) {
          try { process.kill(pid); } catch {}
        }
      });
      if (tk && typeof tk.unref === 'function') tk.unref();
      return;
    } catch {}
  }
  try { process.kill(-pid, 'SIGTERM'); } catch {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
  setTimeout(() => {
    try { process.kill(-pid, 'SIGKILL'); } catch {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }, graceMs).unref();
}

module.exports = {
  MIN_DETACH_AFTER_MS,
  MAX_DETACH_AFTER_MS,
  DEFAULT_DETACH_AFTER_MS,
  clampDetachAfterMs,
  sleepAbortable,
  formatDurationMs,
  killProcessTree
};
