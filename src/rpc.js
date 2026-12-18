'use strict';

// A Neovim msgpack-rpc client: framing, request/response correlation,
// notification demux and child-process lifetime. Shared by phedit and gryce.
//
// The protocol is small. Every message is a msgpack array whose first element is
// the type:
//   [0, msgid, method, params]        request   (us -> nvim)
//   [1, msgid, error, result]         response  (nvim -> us)
//   [2, method, params]               notification (nvim -> us)
//   [0, msgid, method, params]        request   (nvim -> us, for rpcnotify back)
//
// Handles (Buffer/Window/Tabpage) arrive as msgpack *extension* types, not
// integers: `nvim_get_current_win` decodes to ExtData{type:1,...} by default, so
// two calls for the same window are not `===`, `Number(win)` is NaN, and
// anything keying handles in a Map (window -> grid, buffer state) silently
// misses. The codec below restores them to plain integers. Only the three types
// Neovim uses are registered, so a future ext type stays an ExtData the caller
// can notice rather than being flattened to a number.

const { encode, decode, decodeMultiStream, ExtensionCodec } = require('@msgpack/msgpack');

// type 0/1/2 = Buffer/Window/Tabpage (Neovim's api_ext_types, confirmed against
// nvim_get_api_info).
//
// `encode` declines (returns null) rather than throwing. The encoder offers
// *arrays and maps* to every registered encoder before handling them, so a
// throwing encoder would reject any request carrying a table -- and a shared
// client does pass this codec to encode(). Numbers never reach the codec (the
// encoder handles them first), so the literal 0 in e.g. `nvim_buf_get_lines`
// cannot trip it.
//
// `decode` decodes the payload, it does not read a fixed width. The payload is
// itself a msgpack integer: nvim encodes window 1000 as `cd 03 e8`, so a
// DataView getUint32 read throws a RangeError -- and a throw from here is fatal
// to the whole channel, not just the frame.
function createExtensionCodec() {
  const codec = new ExtensionCodec();
  for (const type of [0, 1, 2]) {
    codec.register({
      type,
      encode: () => null,
      decode: (data) => decode(data),
    });
  }
  return codec;
}

/**
 * @param {object} options
 * @param {import('node:child_process').ChildProcess} [options.proc] an already
 *   spawned `nvim --embed`, whose stdout is the RPC channel. Pass this to own
 *   the process yourself (phedit does: it needs the same child for startup
 *   timeouts and for killing live children on app exit).
 * @param {string} [options.nvim] binary to spawn when `proc` is not given.
 * @param {string[]} [options.args]
 * @param {string} [options.cwd]
 * @param {Record<string,string>} [options.env] merged over process.env.
 */
function createClient({ proc: existing, nvim = 'nvim', args = ['--embed', '--headless', '-u', 'NONE'], cwd, env } = {}) {
  const proc = existing || require('node:child_process').spawn(nvim, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
  });

  const extCodec = createExtensionCodec();
  const pending = new Map();   // msgid -> { resolve, reject, method }
  const notifs = new Map();    // method -> [fn]
  const reqHandlers = new Map(); // method -> fn (nvim calling us)
  const exitCbs = [];
  let nextId = 1;
  let closed = false;   // no longer accepts work (close(), or the child gone)
  let settled = false;  // finish() has run: pending rejected, onExit delivered
  let exitInfo = null;

  // One place to settle the client, whoever got there first. `closed` guards it:
  // 'exit' fires once, and a failed spawn fires 'error' then 'close' but never
  // 'exit' -- so without the guard a missing binary would reject twice and skip
  // the onExit callbacks the caller uses to learn the engine is gone.
  function rejectPending(err) {
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  }

  // Deliver onExit exactly once, with the process's own exit code and signal.
  // Called from 'exit' (and from a spawn 'error'), never from the stream ending:
  // stdout closes before the process is reaped, so finishing there would resolve
  // close() while the child was still alive and report code=null -- which is
  // exactly what gryce's "close() reaps the nvim process" test caught.
  function finish(info, err) {
    if (settled) return;
    settled = true;
    closed = true;
    exitInfo = info;
    rejectPending(err);
    for (const cb of exitCbs.splice(0)) cb(exitInfo, err);
  }

  // The stream ended: no reply can ever arrive, so nothing new may be sent and
  // every pending request must fail. The exit info still comes from 'exit'.
  function transportClosed(err) {
    closed = true;
    rejectPending(err);
  }

  // Framing: decodeMultiStream handles both boundaries the hand-rolled version
  // must -- several messages in one chunk, and one message split across chunks.
  async function readLoop() {
    try {
      for await (const message of decodeMultiStream(proc.stdout, { extensionCodec: extCodec })) {
        dispatch(message);
      }
    } catch (err) {
      // A decode failure is fatal to the channel, not a hung request: reject
      // everything pending rather than leaving callers waiting forever. The
      // process itself may still be alive and will report its own exit.
      transportClosed(err);
      return;
    }
    transportClosed(new Error('nvim stream ended'));
  }
  readLoop();

  proc.on('exit', (code, signal) => {
    finish({ code, signal }, new Error(`nvim exited${code === null ? '' : ` (code ${code}${signal ? ` signal ${signal}` : ''})`}`));
  });
  // A spawn that never becomes a process (missing, not executable) emits 'error'
  // and never 'exit'. Without a listener Node rethrows it and takes the main
  // process down, and every onExit callback would be skipped.
  proc.on('error', (err) => {
    finish({ code: null, signal: null, error: err }, new Error(`nvim failed to start: ${err.code || err.message}`));
  });
  proc.stdin.on('error', () => {}); // EPIPE after the child dies is not our problem

  function dispatch(message) {
    if (!Array.isArray(message)) return;
    const [type] = message;
    if (type === 1) {
      const [, msgid, error, result] = message;
      const entry = pending.get(msgid);
      if (!entry) return; // a response to something we never sent (or already settled)
      pending.delete(msgid);
      if (error) entry.reject(new Error(`${entry.method}: ${error[1] || error[0] || 'error'}`));
      else entry.resolve(result);
    } else if (type === 2) {
      const [, method, params] = message;
      for (const fn of notifs.get(method) || []) fn(params);
    } else if (type === 0) {
      // nvim calling us over the same pipe (e.g. a Lua `vim.rpcrequest`).
      const [, msgid, method, params] = message;
      const fn = reqHandlers.get(method);
      if (!fn) {
        write([1, msgid, `unknown method: ${method}`, null]);
        return;
      }
      try {
        Promise.resolve(fn(params))
          .then((result) => write([1, msgid, null, result]))
          .catch((err) => write([1, msgid, String(err && err.message ? err.message : err), null]));
      } catch (err) {
        write([1, msgid, String(err && err.message ? err.message : err), null]);
      }
    }
  }

  function write(message) {
    if (closed) return;
    try {
      proc.stdin.write(encode(message, { extensionCodec: extCodec }));
    } catch {
      // A write to a dead pipe must not throw into the caller's stack; the exit
      // path settles every pending request.
    }
  }

  return {
    /**
     * `params` is one array, always. A variadic form (method, ...params) cannot
     * tell `request(m, ['a', [1]])` (one array param) from `request(m, 'a', [1])`
     * (two params) -- it wraps the array, and nvim sees one argument. The array
     * form has no such ambiguity.
     */
    request(method, params = []) {
      if (closed) return Promise.reject(new Error('rpc closed'));
      const msgid = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(msgid, { resolve, reject, method });
        write([0, msgid, method, params]);
      });
    },

    notify(method, params = []) {
      write([2, method, params]);
    },

    /**
     * Call a VimL function by name (`nvim_call_function`). Some state is only
     * reachable that way, not through the api: the command line is `getcmdline`,
     * `getcmdpos`, `getcmdtype`, and unlike most nvim calls these are not
     * deferred while a command line is open, so they answer mid-edit.
     */
    callFunction(name, args = []) {
      return this.request('nvim_call_function', [name, args]);
    },

    /** Many handlers per method, so two subsystems can both observe one stream. */
    onNotify(method, fn) {
      if (!notifs.has(method)) notifs.set(method, []);
      notifs.get(method).push(fn);
    },

    /** Handle a request coming *from* nvim; the return value is the reply. */
    onRequest(method, fn) {
      reqHandlers.set(method, fn);
    },

    onExit(fn) {
      if (closed) fn(exitInfo, exitInfo && exitInfo.error);
      else exitCbs.push(fn);
    },

    get closed() { return closed; },
    get exited() { return closed; },
    get pid() { return proc.pid; },

    /** End the child politely, then forcibly. Resolves when it is gone. */
    async close({ graceMs = 800 } = {}) {
      if (closed) return;
      // Set before the wait, not by finish(): a request issued after close()
      // but before the child really exits must reject, not sit on a dead pipe.
      closed = true;
      proc.stdin.end();
      try { proc.kill('SIGTERM'); } catch { /* already gone */ }
      await new Promise((resolve) => {
        if (settled) return resolve();
        const timer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* already gone */ }
          resolve();
        }, graceMs);
        // finish() calls the exit callbacks when the child really goes; the
        // timer bounds the wait when it does not.
        exitCbs.push(() => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

module.exports = { createClient, createExtensionCodec };
