'use strict';

// The msgpack-rpc client, exercised against a fake child process so framing and
// dispatch can be tested exactly (including the failures a real nvim cannot
// produce on demand). No nvim needed: this file is the fast tier.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { encode, decode, ExtData } = require('@msgpack/msgpack');

const { createClient } = require('../src/rpc');

/** A ChildProcess-shaped object whose stdin/stdout we drive by hand. */
class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new PassThrough();
    // Object mode so each write arrives as exactly one chunk: the point is to
    // test the encoder's output, not the stream's coalescing.
    this.stdin = new PassThrough({ objectMode: true });
    this.sent = [];
    this.killed = false;
    this.stdin.on('data', (chunk) => this.sent.push(decode(chunk)));
  }

  /** nvim -> client */
  reply(message) {
    this.stdout.write(encode(message));
  }

  replyRaw(bytes) {
    this.stdout.write(bytes);
  }

  exit(code = 0) {
    this.stdout.end();
    this.emit('exit', code, null);
  }

  kill() {
    this.killed = true;
  }
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function within(promise, ms = 1000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms)),
  ]);
}

const open = () => {
  const child = new FakeChild();
  const rpc = createClient({ proc: child });
  return { child, rpc };
};

// --- requests -------------------------------------------------------------

test('a request is encoded as [0, msgid, method, params]', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('nvim_eval', ['1+1']);
  await settle();
  assert.deepEqual(child.sent, [[0, 1, 'nvim_eval', ['1+1']]]);

  child.reply([1, 1, null, 2]);
  assert.equal(await within(pending), 2);
});

test('requests default to empty params and increment msgid', async () => {
  const { child, rpc } = open();
  rpc.request('a');
  rpc.request('b');
  await settle();
  assert.deepEqual(child.sent, [[0, 1, 'a', []], [0, 2, 'b', []]]);
});

test('concurrent requests resolve by msgid, not by order', async () => {
  const { child, rpc } = open();
  const first = rpc.request('slow');
  const second = rpc.request('fast');
  await settle();

  child.reply([1, 2, null, 'fast result']);
  child.reply([1, 1, null, 'slow result']);

  assert.equal(await within(second), 'fast result');
  assert.equal(await within(first), 'slow result');
});

test('an error response rejects with the method and the nvim message', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('nvim_command', ['bogus']);
  await settle();
  child.reply([1, 1, [0, 'Vim:E492: Not an editor command: bogus'], null]);

  await assert.rejects(within(pending), /nvim_command: Vim:E492: Not an editor command: bogus/);
});

test('a response for an unknown msgid is ignored', async () => {
  const { child, rpc } = open();
  child.reply([1, 999, null, 'ghost']);
  const pending = rpc.request('still works');
  await settle();
  child.reply([1, 1, null, 'ok']);
  assert.equal(await within(pending), 'ok');
});

test('requests send handles as plain integers', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('nvim_buf_get_lines', [1, 0, -1, true]);
  await settle();
  assert.deepEqual(child.sent[0], [0, 1, 'nvim_buf_get_lines', [1, 0, -1, true]]);
  child.reply([1, 1, null, ['a', 'b']]);
  assert.deepEqual(await within(pending), ['a', 'b']);
});

test('responses decode handles to plain integers, not ExtData', async () => {
  // The handle arrives as ext type 1 whose payload is a msgpack integer; a
  // naive client returns ExtData, two calls for one window are not `===`,
  // Number(win) is NaN and a win -> grid Map misses (measured: that is exactly
  // how it behaved before the codec, see docs/learnings.md). Types are
  // Buffer=0, Window=1, Tabpage=2, from nvim_get_api_info.
  const { child, rpc } = open();
  const reply = async (msgid, extType, handle) => {
    child.replyRaw(encode([1, msgid, null, new ExtData(extType, encode(handle))]));
    await settle();
  };

  const win = rpc.request('nvim_get_current_win');
  await reply(1, 1, 1000);
  assert.equal(await within(win), 1000);

  const buf = rpc.request('nvim_get_current_buf');
  await reply(2, 0, 1);
  assert.equal(await within(buf), 1);

  const tab = rpc.request('nvim_get_current_tabpage');
  await reply(3, 2, 3);
  assert.equal(await within(tab), 3);
});

test('a decoded handle is a Number: it can key a Map and survive a round trip', async () => {
  // The concrete failure the codec prevents: window handles are the natural key
  // for a grid, and nvim hands the same window back on every call. Assert the
  // identity property that a Map depends on, not just the value.
  const { child, rpc } = open();
  const handleFor = async (msgid) => {
    const p = rpc.request('nvim_get_current_win');
    await settle();
    child.replyRaw(encode([1, msgid, null, new ExtData(1, encode(1000))]));
    return within(p);
  };

  const first = await handleFor(1);
  const second = await handleFor(2);
  assert.equal(typeof first, 'number');
  assert.equal(first, second, 'two calls for one window must compare equal');

  const grids = new Map([[first, 'grid-1']]);
  assert.equal(grids.get(second), 'grid-1', 'the win -> grid lookup must hit');

  // The handle then goes back out as an integer in a request.
  rpc.request('nvim_win_set_cursor', [first, [1, 0]]);
  await settle();
  assert.deepEqual(child.sent.at(-1), [0, 3, 'nvim_win_set_cursor', [1000, [1, 0]]]);
});

test('the ext payload is decoded, not read as a fixed-width integer', async () => {
  // nvim picks the narrowest integer encoding, so window 1000 arrives as the
  // three-byte payload `cd 03 e8` and window 42 as a bare one-byte fixint. A
  // DataView getUint32 read throws on both (RangeError: Offset is outside the
  // bounds), which is why decode(data) is the only correct implementation.
  const { child, rpc } = open();
  for (const [msgid, handle] of [[1, 1000], [2, 42], [3, 70000]]) {
    const p = rpc.request('nvim_get_current_win');
    await settle();
    const payload = encode(handle);
    child.replyRaw(encode([1, msgid, null, new ExtData(1, payload)]));
    assert.equal(await within(p), handle, `handle ${handle} (${payload.length}-byte payload)`);
  }
});

test('a decode failure is fatal to the channel, not a hung request', async () => {
  // A codec whose decode throws (which is what a DataView read does) does not
  // leave the request pending, which is the tempting guess: the error
  // propagates out of decodeMultiStream, _readLoop's catch rejects every pending
  // request and marks the channel closed. This pins what actually happens.
  const { child, rpc } = open();
  const a = rpc.request('a');
  const b = rpc.request('b');
  await settle();
  child.replyRaw(encode([1, 1, null, new ExtData(1, Buffer.from([0xc1]))]));
  await assert.rejects(within(a));
  await assert.rejects(within(b), /0xc1/);
  assert.equal(rpc.closed, true, 'the channel is closed, so later requests fail fast');
  await assert.rejects(within(rpc.request('c')), /rpc closed/);
});

test('a request carrying a table still encodes', async () => {
  // The send path uses the default codec, so the registered ext encoders must
  // never be consulted for a request -- but if a codec were ever passed to
  // encode(), the encoder offers *arrays and maps* to every registered encoder
  // before handling them, and the ext encoders decline (return null). That is
  // the invariant that keeps table-carrying requests encodable.
  const { child, rpc } = open();
  const params = [1, 0, -1, true, { a: [1, 2, 3], s: 'x' }];
  const pending = rpc.request('nvim_buf_set_lines', params);
  await settle();
  assert.deepEqual(child.sent[0], [0, 1, 'nvim_buf_set_lines', params]);
  child.reply([1, 1, null, null]);
  assert.equal(await within(pending), null);
});

test('an unregistered ext type stays ExtData, it is not integerised', async () => {
  // The codec registers 0/1/2 only. A future Neovim ext type (or an ext in a
  // redraw batch) must arrive as ExtData so the receiver can notice it, rather
  // than being flattened to a number by a permissive codec. Sending the frame
  // over the wire exercises the codec, unlike calling _dispatch directly.
  const { child, rpc } = open();
  const win = rpc.request('nvim_get_current_win');
  const seen = [];
  rpc.onNotify('phedit:event', (params) => seen.push(params));
  await settle();
  // One frame carrying both: a registered type decodes, an unknown one does not.
  child.replyRaw(encode([1, 1, null, new ExtData(1, encode(1000))]));
  child.replyRaw(encode([2, 'phedit:event', [new ExtData(5, encode(7))]]));
  await settle();
  await within(win);
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0] instanceof ExtData, true);
  assert.equal(seen[0][0].type, 5);
  assert.equal(await within(win), 1000);
});

// --- notifications --------------------------------------------------------

test('notifications dispatch to the registered handler', async () => {
  const { child, rpc } = open();
  const seen = [];
  rpc.onNotify('phedit:lines', (params) => seen.push(params));

  child.reply([2, 'phedit:lines', [{ first: 0, last: 1, data: ['x'] }]]);
  await settle();

  assert.deepEqual(seen, [[{ first: 0, last: 1, data: ['x'] }]]);
});

test('a notification for an unregistered method is ignored', async () => {
  const { rpc } = open();
  assert.doesNotThrow(() => rpc.notify('nobody listens', []));
});

test('notify is encoded as [2, method, params]', async () => {
  const { child, rpc } = open();
  rpc.notify('ui_attach', [80, 24, { rgb: true }]);
  await settle();
  assert.deepEqual(child.sent, [[2, 'ui_attach', [80, 24, { rgb: true }]]]);
});

test('malformed frames are ignored without breaking later ones', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('after garbage');
  await settle();

  child.replyRaw(encode(42));
  child.replyRaw(encode('hello'));
  child.replyRaw(encode([]));
  child.replyRaw(encode([3, 'unknown type']));
  child.replyRaw(encode([2, 7, 'method is not a string']));
  await settle();

  child.reply([1, 1, null, 'survived']);
  assert.equal(await within(pending), 'survived');
});

// --- framing --------------------------------------------------------------

test('several messages in one chunk are all dispatched', async () => {
  const { child, rpc } = open();
  const a = rpc.request('a');
  const b = rpc.request('b');
  await settle();

  child.replyRaw(Buffer.concat([encode([1, 1, null, 'A']), encode([1, 2, null, 'B'])]));
  assert.deepEqual(await within(a), 'A');
  assert.deepEqual(await within(b), 'B');
});

test('a message split across chunks is reassembled', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('split');
  await settle();

  const bytes = encode([1, 1, null, { text: 'x'.repeat(20000) }]);
  child.replyRaw(bytes.subarray(0, 3));
  await settle();
  child.replyRaw(bytes.subarray(3));

  const result = await within(pending);
  assert.equal(result.text.length, 20000);
});

// --- failure --------------------------------------------------------------

test('a spawn error rejects pending requests and fails later ones', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('nvim_get_api_info');
  await settle();

  child.emit('error', new Error('spawn nvim ENOENT'));

  await assert.rejects(within(pending), /spawn nvim ENOENT/);
  await assert.rejects(within(rpc.request('too late')), /rpc closed/);
});

test('the child exiting rejects pending requests', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('never answered');
  await settle();
  child.exit(1);
  await assert.rejects(within(pending), /nvim exited/);
});

test('the stdout stream ending rejects pending requests', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('never answered');
  await settle();
  child.stdout.end();
  await assert.rejects(within(pending), /stream ended/);
});

test('close() rejects new requests and kills the child', async () => {
  const { child, rpc } = open();
  rpc.close();
  assert.equal(child.killed, true);
  await assert.rejects(within(rpc.request('a')), /rpc closed/);
});

test('a stdin error does not crash the process', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('a');
  await settle();
  assert.doesNotThrow(() => child.stdin.emit('error', new Error('EPIPE')));
  child.reply([1, 1, null, null]);
  assert.equal(await within(pending), null);
});

test('callFunction sends nvim_call_function with the args array', async () => {
  // Some state (the command line) is only reachable as a VimL function, and
  // those are not deferred while a cmdline is open, so this path must stay
  // distinct from request('nvim_call_function', ...) at the call site.
  const { child, rpc } = open();
  const pending = rpc.callFunction('getcmdline', []);
  await settle();
  assert.deepEqual(child.sent, [[0, 1, 'nvim_call_function', ['getcmdline', []]]]);
  child.reply([1, 1, null, 'echo hello']);
  assert.equal(await within(pending), 'echo hello');
});

// --- exit ordering (regression: close() resolving before the child was reaped)

test('the stream ending does not deliver onExit', async () => {
  // stdout closes before the process is reaped. Finishing the client on stream
  // end reported code=null and resolved close() while the child was still alive
  // -- caught by gryce's "close() reaps the nvim process" test. The exit info
  // must come from 'exit' only.
  const { child, rpc } = open();
  const seen = [];
  rpc.onExit((info) => seen.push(info));
  const pending = rpc.request('never answered');
  await settle();

  child.stdout.end(); // the pipe closes; the process has not exited yet
  await assert.rejects(within(pending), /stream ended/);
  assert.equal(seen.length, 0, 'onExit must not fire on stream end');
  assert.equal(rpc.closed, true, 'but no new work is accepted');

  child.emit('exit', 1, null);
  assert.equal(seen.length, 1, 'onExit fires on the real exit');
  assert.equal(seen[0].code, 1, 'and carries the process exit code, not null');
});

test('close() waits for the process to exit, and reports its code', async () => {
  const { child, rpc } = open();
  const seen = [];
  rpc.onExit((info) => seen.push(info));

  let resolved = false;
  const closing = rpc.close({ graceMs: 5000 }).then(() => { resolved = true; });
  await settle();
  assert.equal(resolved, false, 'close() has not resolved: the child is still alive');
  assert.equal(rpc.closed, true, 'but no new work is accepted');

  child.emit('exit', 0, null);
  await closing;
  assert.equal(resolved, true);
  assert.equal(seen.length, 1);
});
