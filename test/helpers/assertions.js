'use strict';

const assert = require('node:assert/strict');

function checkErrorExpectation(err, expectedCode, extraCheck) {
  assert.ok(err instanceof Error, `Expected an Error instance, got ${typeof err}`);
  if (expectedCode) {
    assert.equal(err.code, expectedCode, `Expected error code "${expectedCode}", got "${err.code}" (message: ${err.message})`);
  }
  if (typeof extraCheck === 'function') {
    extraCheck(err);
  } else if (extraCheck instanceof RegExp) {
    assert.match(err.message, extraCheck);
  } else if (extraCheck && typeof extraCheck === 'object') {
    for (const [k, v] of Object.entries(extraCheck)) {
      assert.equal(err[k], v, `Expected err.${k} === ${String(v)}, got ${String(err[k])}`);
    }
  }
  return true;
}

function assertThrowsCode(fn, expectedCode, extraCheck) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `Expected function to throw error with code "${expectedCode}", but it did not throw`);
  checkErrorExpectation(caught, expectedCode, extraCheck);
  return caught;
}

async function assertRejectsCode(fnOrPromise, expectedCode, extraCheck) {
  let caught = null;
  try {
    await (typeof fnOrPromise === 'function' ? fnOrPromise() : fnOrPromise);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `Expected promise to reject with code "${expectedCode}", but it resolved`);
  checkErrorExpectation(caught, expectedCode, extraCheck);
  return caught;
}

function assertMcpToolOk(rpcRes, label = 'MCP tool call') {
  assert.equal(rpcRes.status, 200, `${label}: expected HTTP 200, got ${rpcRes.status}`);
  assert.ok(rpcRes.data && rpcRes.data.result, `${label}: missing JSON-RPC result (${JSON.stringify(rpcRes.data)})`);
  assert.equal(rpcRes.data.result.isError, false, `${label}: expected isError=false, got text=${rpcRes.data.result.content?.[0]?.text}`);
  const text = rpcRes.data.result.content?.[0]?.text;
  assert.equal(typeof text, 'string', `${label}: expected string content[0].text`);
  return text;
}

function assertMcpToolError(rpcRes, pattern = null, label = 'MCP tool error') {
  assert.equal(rpcRes.status, 200, `${label}: expected HTTP 200, got ${rpcRes.status}`);
  assert.ok(rpcRes.data && rpcRes.data.result, `${label}: missing JSON-RPC result`);
  assert.equal(rpcRes.data.result.isError, true, `${label}: expected isError=true`);
  const text = rpcRes.data.result.content?.[0]?.text || '';
  if (pattern instanceof RegExp) assert.match(text, pattern, `${label}: error text mismatch`);
  return text;
}

function assertNoUnpairedSurrogates(text, label = 'output') {
  assert.ok(!/[\uD800-\uDFFF]/u.test(String(text)), `${label} contains an unpaired UTF-16 surrogate`);
}

function assertWithinBudget(text, maxChars, label = 'output') {
  assert.ok(text.length <= maxChars, `${label} exceeded budget ${maxChars}: got ${text.length}`);
}

function assertNoSecretLeak(text, secrets) {
  const s = String(text ?? '');
  for (const secret of secrets) {
    assert.equal(s.includes(secret), false, `Output leaked secret value: ${secret.slice(0, 6)}...`);
  }
}

function assertNoHostPathLeak(text, hostPaths) {
  const s = String(text ?? '');
  for (const hp of hostPaths) {
    assert.equal(s.includes(hp), false, `Output leaked host path: ${hp}`);
  }
}

module.exports = {
  assertThrowsCode,
  assertRejectsCode,
  assertMcpToolOk,
  assertMcpToolError,
  assertNoUnpairedSurrogates,
  assertWithinBudget,
  assertNoSecretLeak,
  assertNoHostPathLeak
};
