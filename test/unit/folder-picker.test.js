'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createFolderPicker, resolvePickerInitialDir } = require('../../server/folder-picker');
const { createTempDir } = require('../helpers/workspace');

function makeMockChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

describe('folder-picker unit behavior', () => {
  it('resolvePickerInitialDir returns directory as-is, parent dir for files, and homedir fallback for missing paths', (t) => {
    const dir = createTempDir(t, 'emcp-pick-');
    const file = path.join(dir, 'sample.txt');
    fs.writeFileSync(file, 'hi');

    assert.equal(resolvePickerInitialDir(dir), dir);
    assert.equal(resolvePickerInitialDir(file), dir);
    assert.equal(resolvePickerInitialDir(path.join(dir, 'does-not-exist')), os.homedir());
    assert.equal(resolvePickerInitialDir(''), os.homedir());
  });

  it('returns ok on path selection and rejects concurrent requests with busy', async () => {
    const spawned = [];
    const picker = createFolderPicker({
      platform: 'win32',
      spawnFn: () => {
        const ch = makeMockChild();
        spawned.push(ch);
        return ch;
      }
    });

    const p1 = picker.pickFolderNative(os.tmpdir());
    const pBusy = await picker.pickFolderNative(os.tmpdir());
    assert.deepEqual(pBusy, { status: 'busy', path: null });

    spawned[0].stdout.emit('data', Buffer.from('C:\\Projects\\Demo\r\n'));
    spawned[0].emit('close', 0);

    const res = await p1;
    assert.deepEqual(res, { status: 'ok', path: 'C:\\Projects\\Demo' });
  });

  it('handles user cancellation, timeout, AbortSignal, and Linux ENOENT fallback from zenity to kdialog', async () => {
    // Cancellation on Windows (exit code 2)
    const winPicker = createFolderPicker({
      platform: 'win32',
      spawnFn: () => {
        const ch = makeMockChild();
        queueMicrotask(() => ch.emit('close', 2));
        return ch;
      }
    });
    assert.deepEqual(await winPicker.pickFolderNative(os.tmpdir()), { status: 'cancelled', path: null });

    // Timeout
    let timedChild = null;
    const timeoutPicker = createFolderPicker({
      platform: 'win32',
      spawnFn: () => { timedChild = makeMockChild(); return timedChild; }
    });
    const toRes = await timeoutPicker.pickFileNative(os.tmpdir(), { timeoutMs: 20 });
    assert.deepEqual(toRes, { status: 'timeout', path: null });
    assert.equal(timedChild.killed, true);

    // AbortSignal
    const ac = new AbortController();
    let abortedChild = null;
    const abortPicker = createFolderPicker({
      platform: 'win32',
      spawnFn: () => { abortedChild = makeMockChild(); return abortedChild; }
    });
    const pAbort = abortPicker.pickFolderNative(os.tmpdir(), { signal: ac.signal });
    ac.abort();
    assert.deepEqual(await pAbort, { status: 'cancelled', path: null });
    assert.equal(abortedChild.killed, true);

    // Linux fallback: zenity ENOENT -> kdialog succeeds
    const calls = [];
    const linuxPicker = createFolderPicker({
      platform: 'linux',
      spawnFn: (file) => {
        calls.push(file);
        const ch = makeMockChild();
        queueMicrotask(() => {
          if (file === 'zenity') {
            ch.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' }));
          } else {
            ch.stdout.emit('data', Buffer.from('/home/dev/repo\n'));
            ch.emit('close', 0);
          }
        });
        return ch;
      }
    });
    const linuxRes = await linuxPicker.pickFolderNative(os.tmpdir());
    assert.deepEqual(calls, ['zenity', 'kdialog']);
    assert.deepEqual(linuxRes, { status: 'ok', path: '/home/dev/repo' });
  });
});
