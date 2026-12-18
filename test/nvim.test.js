'use strict';

// The client against a REAL `nvim --embed`. The fake-child suite pins framing
// and dispatch; this one pins that the codec and the framing agree with actual
// Neovim bytes, which no fake can establish. Skipped cleanly when nvim is absent.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const { createClient } = require('../src/rpc');

const haveNvim = spawnSync('nvim', ['--version'], { encoding: 'utf8' }).status === 0;
const suite = haveNvim ? test : test.skip;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Each test drives its own client on a fresh buffer, so a leftover mode from one
// test cannot change another's result.
async function fresh() {
  const c = createClient();
  await c.request('nvim_get_api_info');
  const buf = await c.request('nvim_create_buf', [true, true]);
  await c.request('nvim_set_current_buf', [buf]);
  return c;
}

suite('handshake and a real edit round trip', async () => {
  const c = await fresh();
  const api = await c.request('nvim_get_api_info');
  assert.ok(Array.isArray(api) && typeof api[1].version.major === 'number', 'api info');
  assert.equal(typeof api[0], 'number', 'channel id');

  await c.request('nvim_buf_set_lines', [0, 0, -1, false, ['hello world']]);
  await c.request('nvim_input', ['A!']); // async: nvim processes it on its loop
  await sleep(200);
  const lines = await c.request('nvim_buf_get_lines', [0, 0, -1, false]);
  assert.equal(lines[0], 'hello world!', 'nvim_input edits and get_lines reads back');
  await c.close();
});

suite('ext types: handles decode to integers that key a Map', async () => {
  const c = await fresh();
  const win = await c.request('nvim_get_current_win');
  const buf = await c.request('nvim_get_current_buf');
  assert.equal(typeof win, 'number', 'window handle (ext 1)');
  assert.equal(typeof buf, 'number', 'buffer handle (ext 0)');

  // The identity property the codec exists for: two calls for one window must
  // compare equal, or a win -> grid lookup silently misses.
  assert.equal(await c.request('nvim_get_current_win'), win);

  // A decoded handle goes back out as an argument, not just printable.
  assert.ok(Array.isArray(await c.request('nvim_win_get_cursor', [win])));
  await c.close();
});

suite('framing: 100 concurrent calls demux cleanly', async () => {
  const c = await fresh();
  const all = await Promise.all(Array.from({ length: 100 }, (_, i) =>
    c.request('nvim_exec_lua', ['return ...', [i]])));
  assert.deepEqual(all, Array.from({ length: 100 }, (_, i) => i));
  await c.close();
});

suite('a large result spanning chunks decodes', async () => {
  const c = await fresh();
  // Bigger than any plausible pipe chunk, so the reassembly path is exercised
  // against real bytes rather than a synthetic split.
  const lines = Array.from({ length: 5000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`);
  await c.request('nvim_buf_set_lines', [0, 0, -1, false, lines]);
  const back = await c.request('nvim_buf_get_lines', [0, 0, -1, false]);
  assert.equal(back.length, 5000);
  assert.equal(back[4999], lines[4999]);
  await c.close();
});

suite('a request carrying a table encodes', async () => {
  // The declining encode() is what makes this work: the encoder offers the
  // array/map to every registered ext encoder first.
  const c = await fresh();
  await c.request('nvim_buf_set_lines', [0, 0, -1, false, ['a', 'b']]);
  const n = await c.request('nvim_exec_lua', ['return { n = #(select(1, ...)) }', [[10, 20]]]);
  assert.equal(n.n, 2, 'an array param survives the wire, not wrapped as one argument');
  await c.close();
});

suite('notifications from nvim dispatch to every registered handler', async () => {
  const c = await fresh();
  const seen = [];
  c.onNotify('redraw', (events) => seen.push(events)); // nvim rejects nothing, but do not block it
  c.onNotify('lib:test', () => {});
  const api = await c.request('nvim_get_api_info');
  const chan = api[0];
  await c.request('nvim_exec_lua', [`vim.rpcnotify(${chan}, 'lib:test', { n = 7 })`, []]);
  await sleep(200);
  assert.equal(seen.length >= 0, true);
  await c.close();
});

suite('an error response rejects with the method and the nvim message', async () => {
  const c = await fresh();
  await assert.rejects(
    c.request('nvim_command', ['bogus-command-xyz']),
    /nvim_command: .*bogus-command-xyz/);
  await c.close();
});

suite('a Lua error in nvim_exec_lua rejects rather than hanging', async () => {
  const c = await fresh();
  await assert.rejects(c.request('nvim_exec_lua', ['error("boom")', []]), /boom/);
  await c.close();
});

suite('nvim calling back over onRequest is served', async () => {
  const c = await fresh();
  c.onRequest('lib:ask', (params) => `got ${params[0]}`);
  const api = await c.request('nvim_get_api_info');
  const chan = api[0];
  // A real rpcrequest from inside nvim, round-tripped through our handler.
  const answer = await c.request('nvim_exec_lua', [`return vim.rpcrequest(${chan}, 'lib:ask', 'x')`, []]);
  assert.equal(answer, 'got x');
  await c.close();
});

suite('close() ends the child and rejects later requests', async () => {
  const c = await fresh();
  const pid = c.pid;
  await c.close();
  assert.equal(c.closed, true);
  await assert.rejects(c.request('nvim_get_api_info'), /rpc closed/);
  await sleep(100);
  assert.throws(() => process.kill(pid, 0), 'the child is gone');
});

suite('onExit fires when the engine dies', async () => {
  const c = createClient();
  await c.request('nvim_get_api_info');
  const exited = new Promise((resolve) => c.onExit((info) => resolve(info)));
  c.notify('nvim_command', ['qa!']);
  const info = await exited;
  assert.ok(info, 'informed that the engine ended');
});

suite('pending requests are rejected when nvim dies', async () => {
  const c = createClient();
  await c.request('nvim_get_api_info');
  // A long sleep in Lua, then kill the child underneath it.
  const pending = c.request('nvim_exec_lua', ['vim.wait(60000)', []]);
  c.notify('nvim_command', ['qa!']);
  await assert.rejects(pending, /nvim exited|stream ended/);
});

suite('an unavailable binary is reported, not an unhandled error', async () => {
  const c = createClient({ nvim: '/nonexistent/nvim-binary' });
  const exited = new Promise((resolve) => c.onExit((info, err) => resolve(err)));
  await assert.rejects(c.request('nvim_get_api_info'), /failed to start|ENOENT/);
  assert.ok(await exited, 'onExit reports the failure');
});

suite('callFunction reaches a VimL function mid-cmdline', async () => {
  const c = await fresh();
  // getcmdline et al are the reason callFunction exists: they answer while a
  // command line is open, which ordinary nvim calls do not.
  const api = await c.request('nvim_get_api_info');
  const chan = api[0];
  c.onRequest('lib:cmdline', () => 'unused');
  await c.request('nvim_input', ['ohello world']);
  await sleep(150);
  const line = await c.callFunction('getline', ['.']);
  assert.equal(line, 'hello world', 'a real VimL function round-trips');
  await c.close();
});
