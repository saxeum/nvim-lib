# nvim-lib

A Neovim `--embed` msgpack-rpc client, shared by
[phedit](https://github.com/saxeum/phedit) and
[gryce](https://github.com/saxeum/gryce).

It is the transport half of an embedded-Neovim GUI: spawn the child, frame the
msgpack stream, correlate request/response, demux notifications, handle the
three ext types Neovim uses for Buffer/Window/Tabpage handles, and report the
engine's death exactly once.

It does **not** decode the redraw stream into a grid. Each app does that in its
own process (phedit in the renderer, gryce in main), and unifying that is a
separate decision with a latency cost attached.

## CommonJS, no build step

CommonJS on purpose: phedit is `"type": "commonjs"` and gryce is
`"type": "module"`, and a CJS entry point is consumable by both with no tooling:

```js
const { createClient } = require('nvim-lib');        // CommonJS
import { createClient } from 'nvim-lib';             // ESM, via Node interop
import { createRequire } from 'node:module';         // ESM, explicit
```

## Usage

```js
const { createClient } = require('nvim-lib');

// Spawns `nvim --embed --headless -u NONE` by default.
const client = createClient();
const [chan, api] = await client.request('nvim_get_api_info');

// Or bring your own process (phedit owns its child for startup timeouts):
const client2 = createClient({ proc: spawnedChild });

client.onNotify('redraw', (events) => { /* one flush batch */ });
client.onRequest('my:method', (params) => 'reply');   // nvim -> us
client.onExit((info, err) => { /* exactly once */ });

const buf = await client.request('nvim_get_current_buf'); // a plain integer
await client.request('nvim_input', ['ihello<Esc>']);
await client.close();
```

`request(method, params)` takes **one array**, always. A variadic
`(method, ...params)` form cannot distinguish a single array parameter from
several parameters, so it silently wraps `['a', [1]]` as one argument.

## Tests

```sh
npm test        # framing/dispatch against a fake child, plus a real nvim
```

The fake-child suite pins framing and dispatch, including failures a real Neovim
cannot produce on demand. The second suite drives a real `nvim --embed` and is
skipped cleanly when `nvim` is not on `PATH`.
