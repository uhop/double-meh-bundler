# double-meh-bundler :// [![NPM version][npm-img]][npm-url]

[npm-img]: https://img.shields.io/npm/v/double-meh-bundler.svg
[npm-url]: https://npmjs.org/package/double-meh-bundler

The server side of the [double-meh](https://github.com/uhop/double-meh) bundle protocol: it accepts one bundled request, fans out to your services on the backend network, and returns every response together, in one compressed envelope or streamed part by part when the client asks. The payoff is many small JSON responses sharing one compression window (measured at 40–48% fewer bytes on bursts of small responses), plus aggregation across origins. HTTP/2 multiplexing works per origin and can't combine them.

The core is a **web-standard fetch handler**, usable directly with `Bun.serve`, `Deno.serve`, service workers, and web-handler frameworks. Adapters for callback servers are thin subpaths with **zero framework dependencies**.

Docs: [browse the wiki](https://github.com/uhop/double-meh-bundler/wiki) &middot; [search it](https://uhop.github.io/wiki-search/app/?wiki=uhop/double-meh-bundler).

## Install

```bash
npm i double-meh-bundler
```

## Usage

```js
import {createBundler} from 'double-meh-bundler';

const bundler = createBundler({
  // the allow-list is the security boundary — required, no default
  isUrlAcceptable: url => url.startsWith('/api/'),
  resolveUrl: url => new URL(url, 'http://api.internal:8080').href
});

Bun.serve({fetch: bundler}); // or Deno.serve(bundler), or any Request → Response host
```

Node and Express are one adapter away:

```js
import {createServer} from 'node:http';
import {createBundler} from 'double-meh-bundler';
import {toNodeHandler} from 'double-meh-bundler/node.js';

const bundle = toNodeHandler(createBundler({isUrlAcceptable}));
// mount it on a route — the handler answers every request it is given
createServer((req, res) =>
  req.url.startsWith('/bundle') ? bundle(req, res) : notFound(res)
).listen(3000);
// Express: app.put('/bundle', toNodeHandler(createBundler({isUrlAcceptable})));
// Koa:     import {toKoaMiddleware} from 'double-meh-bundler/koa.js';
//          app.use(route.put('/bundle', toKoaMiddleware(createBundler({isUrlAcceptable}))));
```

Observability and per-part transforms are opt-in hooks:

```js
createBundler({
  isUrlAcceptable,
  onBundleStart: ({parts}) => metrics.count('bundle', parts.length),
  onItemFinish: (part, {durationMs}) => metrics.timing(part.url, durationMs),
  onBundleFinish: (bundle, {durationMs}) => metrics.timing('bundle', durationMs),
  processResult: part => redact(part) // and processBundle for the whole envelope
});
```

Observers are never awaited and their failures are swallowed — instrumentation cannot fail a bundle. Transforms are awaited; a nullish return keeps the original.

A client that asks for `application/vnd.double-meh.bundle+jsonl` gets the same parts streamed as their upstreams complete (a `{"v":1}` header line, then one part per line), so a slow upstream stops holding up the fast ones. It costs compression (per-part gzip flushing runs +25% bytes at 10 parts, +57% at 50), so the client has to ask for it. For details, see the [wire format](https://github.com/uhop/double-meh-bundler/wiki/Wire-format#streamed-framing).

`QUERY` parts, reads that carry a body, are opt-in. Pass `methods: ['GET', 'QUERY']`, and the allow-list hook receives each part as its third argument, with its body decoded to the bytes the upstream will receive, so one check covers a body in any of its wire forms. Without the option, a `QUERY` part is refused on its own with a synthetic 405, and the client sends that request directly.

The bundle request itself can be a `PUT`, a `POST`, or a `QUERY`, and any other verb gets a 405. The double-meh client sends a `PUT` unless `io.bundle.method` names another verb. A route that matches one verb, like the Express line in the preceding example, passes only that verb to the handler, so route each verb your clients send.

The client side is [double-meh](https://github.com/uhop/double-meh)'s `io.bundle`: transparent batching with per-URL caching, ETag/304 revalidation, and error granularity intact. The wire format (v1) is independent of both libraries: `application/vnd.double-meh.bundle{-request}+json` envelopes, id-correlated parts echoing their URLs, per-part conditional headers, auth and cookies propagated from the outer request, synthetic parts for bundler-side failures, and binary parts riding base64 sorted last to preserve compression locality.

Zero runtime dependencies. ESM. Node ≥ 18 (the code floor: the web-standard `fetch`, `Request`, and `Response` globals), Bun, and Deno. The core also runs in service workers and edge runtimes.

## Release history

- 1.1.0 _`QUERY` parts behind the new `methods` option, `QUERY` bundle requests, and a fix for JSON answers that are bare strings._
- 1.0.0 _The initial release: a fetch-handler core with `node:http`/Express and Koa adapters, instrumentation and transform hooks, and streamed `…bundle+jsonl` bundles._

See the [release notes](https://github.com/uhop/double-meh-bundler/wiki/Release-notes) for the
long-form history.

## License

BSD-3-Clause © [Eugene Lazutkin](https://www.lazutkin.com/)
