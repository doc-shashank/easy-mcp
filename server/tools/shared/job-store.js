'use strict';

const { codedError } = require('../../security');
const { stripAnsi } = require('./output');
const { killProcessTree } = require('./process-primitives');

const MAX_FINISHED_JOBS = 20;
const MAX_RUNNING_JOBS = 10;

function normalizeJobId(rawId) {
  if (typeof rawId === 'number') {
    if (Number.isInteger(rawId) && rawId >= 1) return `job#${rawId}`;
    return '';
  }
  if (typeof rawId !== 'string') return '';
  const trimmed = rawId.trim();
  if (!trimmed) return '';
  const numOnly = /^#?(\d+)$/.exec(trimmed);
  if (numOnly) {
    const n = Number(numOnly[1]);
    return (Number.isInteger(n) && n >= 1) ? `job#${n}` : '';
  }
  const prefixed = /^job#(\d+)$/i.exec(trimmed);
  if (prefixed) {
    const n = Number(prefixed[1]);
    return (Number.isInteger(n) && n >= 1) ? `job#${n}` : '';
  }
  return '';
}

function createJobStore({
  redactSecrets = (s) => String(s ?? ''),
  onJobsChanged = null,
  onJobActivity = null,
  onJobKilled = null,
  onReset = null,
  now = Date.now
} = {}) {
  const nowFn = typeof now === 'function' ? now : Date.now;
  const jobs = new Map();
  const jobWaiters = new Map();
  let jobSeq = 0;

  function notifyJobsChanged() {
    try { if (typeof onJobsChanged === 'function') onJobsChanged(); } catch {}
  }

  function notifyJobActivity() {
    try { if (typeof onJobActivity === 'function') onJobActivity(); } catch {}
  }

  function appendJobLog(job, chunk) {
    const s = String(chunk || '');
    if (!s) return;
    job.log += s;
    if (job.log.length > 200000) {
      const trimmed = job.log.length - 200000;
      job.log = job.log.slice(-200000);
      job.logOffsetBase = (job.logOffsetBase || 0) + trimmed;
    }
  }

  function notifyJobFinished(jobId) {
    const set = jobWaiters.get(jobId);
    if (!set) return;
    jobWaiters.delete(jobId);
    for (const fn of set) {
      try { fn(); } catch {}
    }
  }

  async function waitForJob(id, waitMs = 0, signal = null) {
    const resolvedId = normalizeJobId(id) || String(id || '');
    const clamped = Math.max(0, Math.min(25000, Math.floor(Number(waitMs) || 0)));
    const job = jobs.get(resolvedId);
    if (!job || job.status !== 'running' || clamped <= 0) return job || null;
    if (signal && signal.aborted) return job;
    await new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let onAbort = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const set = jobWaiters.get(resolvedId);
        if (set) {
          set.delete(done);
          if (set.size === 0) jobWaiters.delete(resolvedId);
        }
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
        }
        resolve();
      };
      let set = jobWaiters.get(resolvedId);
      if (!set) {
        set = new Set();
        jobWaiters.set(resolvedId, set);
      }
      set.add(done);
      timer = setTimeout(done, clamped);
      if (typeof timer.unref === 'function') timer.unref();
      if (signal) {
        onAbort = () => done();
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (job.status !== 'running') done();
    });
    return jobs.get(resolvedId) || job;
  }

  function countRunningJobs() {
    let running = 0;
    for (const j of jobs.values()) { if (j.status === 'running') running++; }
    return running;
  }

  function createJobRecord({ pid, command, cwdRel = '.', startedAtMs = nowFn(), initialOut = '', overlapWarning = '' }) {
    if (countRunningJobs() >= MAX_RUNNING_JOBS) return null;
    const hadJobs = jobs.size > 0;
    const id = `job#${++jobSeq}`;
    const trimmed = initialOut.length > 200000 ? initialOut.length - 200000 : 0;
    const job = {
      id,
      command,
      cwdRel: cwdRel || '.',
      pid,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: null,
      status: 'running',
      exitCode: null,
      log: trimmed > 0 ? initialOut.slice(-200000) : initialOut,
      logOffsetBase: trimmed,
      ...(overlapWarning ? { overlapWarning } : {})
    };
    jobs.set(id, job);
    if (!hadJobs) notifyJobsChanged();
    notifyJobActivity();
    return job;
  }

  function promoteChildToJob(child, label, initialOut, startedAtMs = nowFn(), cwdRel = '.') {
    return createJobRecord({ pid: child.pid, command: label, cwdRel, startedAtMs, initialOut });
  }

  function pruneFinishedJobs() {
    const prevSize = jobs.size;
    const finished = [...jobs.values()].filter(j => j.status !== 'running');
    if (finished.length <= MAX_FINISHED_JOBS) {
      notifyJobActivity();
      return;
    }
    for (const j of finished.slice(0, finished.length - MAX_FINISHED_JOBS)) {
      jobs.delete(j.id);
    }
    if (prevSize > 0 && jobs.size === 0) notifyJobsChanged();
    notifyJobActivity();
  }

  function killJob(job) {
    if (job && job.id) {
      try { if (typeof onJobKilled === 'function') onJobKilled(job.id); } catch {}
      notifyJobFinished(job.id);
    }
    if (!job || !job.pid) return;
    killProcessTree(job.pid);
  }

  function stopJob(id) {
    const resolvedId = normalizeJobId(id) || String(id || '');
    const job = jobs.get(resolvedId);
    if (!job) throw codedError('UNKNOWN_JOB', `Unknown job: ${resolvedId}`);
    if (job.status !== 'running') {
      return { alreadyFinished: true, id: resolvedId, status: job.status, exitCode: job.exitCode ?? null };
    }
    job.status = 'stopped';
    job.finishedAt = new Date().toISOString();
    killJob(job);
    pruneFinishedJobs();
    return { alreadyFinished: false, id: resolvedId, status: job.status, exitCode: job.exitCode ?? null };
  }

  function stopAllJobs() {
    for (const job of jobs.values()) {
      if (job.status === 'running') {
        job.status = 'stopped';
        if (!job.finishedAt) job.finishedAt = new Date().toISOString();
        killJob(job);
      }
    }
  }

  function resetJobs() {
    const hadJobs = jobs.size > 0;
    for (const job of jobs.values()) {
      if (job.status === 'running') killJob(job);
    }
    jobs.clear();
    jobSeq = 0;
    try { if (typeof onReset === 'function') onReset(); } catch {}
    if (hadJobs) notifyJobsChanged();
  }

  function deleteJob(id) {
    const resolvedId = normalizeJobId(id) || String(id || '');
    const existed = jobs.delete(resolvedId);
    if (existed && jobs.size === 0) notifyJobsChanged();
    return existed;
  }

  function getJobLog(id) {
    const resolvedId = normalizeJobId(id) || String(id || '');
    const job = jobs.get(resolvedId);
    if (!job) return null;
    return {
      id: job.id,
      command: job.command,
      pid: job.pid ?? null,
      status: job.status,
      exitCode: job.exitCode ?? null,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt ?? null,
      log: redactSecrets(stripAnsi(job.log)).slice(-30000)
    };
  }

  return {
    jobs,
    normalizeJobId,
    appendJobLog,
    notifyJobFinished,
    waitForJob,
    countRunningJobs,
    createJobRecord,
    promoteChildToJob,
    pruneFinishedJobs,
    killJob,
    stopJob,
    stopAllJobs,
    resetJobs,
    deleteJob,
    getJobLog
  };
}

module.exports = {
  MAX_FINISHED_JOBS,
  MAX_RUNNING_JOBS,
  normalizeJobId,
  createJobStore
};
