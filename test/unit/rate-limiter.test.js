'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createRateLimiter } = require('../../server/security');
const { createFakeClock } = require('../helpers/clock');

describe('createRateLimiter (deterministic clock)', () => {
  it('enforces per-key limits and reports Retry-After >= 1', () => {
    const clock = createFakeClock(10_000);
    const limiter = createRateLimiter({ windowMs: 1000, maxPerKey: 2, maxGlobal: 10, maxKeys: 10, now: clock.now });

    assert.deepEqual(limiter.consume('ip1'), { allowed: true, retryAfterSec: 0 });
    assert.deepEqual(limiter.consume('ip1'), { allowed: true, retryAfterSec: 0 });
    const blocked = limiter.consume('ip1');
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSec >= 1);
  });

  it('enforces global cap across rotating keys to defeat X-Forwarded-For spoofing', () => {
    const clock = createFakeClock(20_000);
    const limiter = createRateLimiter({ windowMs: 1000, maxPerKey: 2, maxGlobal: 3, maxKeys: 10, now: clock.now });

    assert.equal(limiter.consume('ip1').allowed, true);
    assert.equal(limiter.consume('ip2').allowed, true);
    assert.equal(limiter.consume('ip3').allowed, true);
    const blocked = limiter.consume('ip4');
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSec >= 1);
  });

  it('bounds tracked key cardinality to maxKeys', () => {
    const clock = createFakeClock(30_000);
    const limiter = createRateLimiter({ windowMs: 1000, maxPerKey: 5, maxGlobal: 50, maxKeys: 3, now: clock.now });

    for (const key of ['k1', 'k2', 'k3', 'k4', 'k5']) {
      assert.equal(limiter.consume(key).allowed, true);
    }
    assert.equal(limiter._size(), 3);
  });

  it('restores quota immediately after the sliding window expires', () => {
    const clock = createFakeClock(40_000);
    const limiter = createRateLimiter({ windowMs: 500, maxPerKey: 1, maxGlobal: 5, maxKeys: 5, now: clock.now });

    assert.equal(limiter.consume('ip1').allowed, true);
    assert.equal(limiter.consume('ip1').allowed, false);

    clock.advance(499);
    assert.equal(limiter.consume('ip1').allowed, false);

    clock.advance(1);
    limiter.prune();
    assert.equal(limiter._size(), 0);
    assert.equal(limiter.consume('ip1').allowed, true);
  });
});
