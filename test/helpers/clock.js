'use strict';

function createFakeClock(initialMs = 1_700_000_000_000) {
  let current = initialMs;
  const sleeps = [];

  function now() {
    return current;
  }

  function advance(ms) {
    current += ms;
    return current;
  }

  function set(ms) {
    current = ms;
    return current;
  }

  /**
   * Instant deterministic sleep compatible with sleepAbortable(ms, signal).
   * Advances fake clock by `ms` unless aborted.
   */
  function sleep(ms, signal = null) {
    if (signal && signal.aborted) return Promise.resolve(false);
    sleeps.push(ms);
    current += Math.max(0, ms);
    return Promise.resolve(true);
  }

  return { now, advance, set, sleep, sleeps };
}

module.exports = {
  createFakeClock
};
