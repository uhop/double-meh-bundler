// Conformance: the real double-meh client (a devDependency, published) against this bundler over
// real HTTP. The mirror of the koa/node adapter suites — those pin the framework shapes, this pins
// the protocol contract the two packages have to agree on.
import test from 'tape-six';
import {Buffer} from 'node:buffer';
import {createServer} from 'node:http';
import {create} from 'double-meh';

import {createBundler} from '../src/index.js';
import {toNodeHandler} from '../src/node.js';

const DATA = {
  '/api/a': {name: 'a'},
  '/api/b': {name: 'b'},
  '/api/c': {name: 'c'},
  '/api/slow': {name: 'slow'}
};

const drain = async req => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
};

// answers with what arrived, so a test can compare a bundled QUERY with a direct one
const echo = async (req, res) => {
  const bytes = await drain(req);
  res.writeHead(200, {'content-type': 'application/json'});
  res.end(
    JSON.stringify({
      method: req.method,
      type: req.headers['content-type'] || null,
      body: bytes.toString('base64')
    })
  );
};

// resolves when /api/slow is allowed to answer; a bundle with one laggard is the streaming case
const gateFor = () => {
  let release;
  const promise = new Promise(resolve => (release = resolve));
  return {promise, release};
};

const listen = async server => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
};

const shutdown = async server => {
  // keep-alive sockets from the bundler's own fetch would otherwise hold close() open
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
};

// Two origins on purpose. The bundler must not fan out over the same socket pool it is answering
// on: with one server, a deliberately blocked upstream sits in the pool the bundle request is
// itself waiting in, and the whole bundle can starve into a partTimeout. Two origins is also the
// real deployment shape — an edge bundler in front of backend services.
const withBundlerServer = async (run, options = {}) => {
  const gate = gateFor();
  const counters = {bundle: 0, upstream: 0, query: 0, envelopes: [], answers: []};
  const api = createServer(async (req, res) => {
    ++counters.upstream;
    if (req.method === 'QUERY') ++counters.query;
    const path = req.url.split('?')[0];
    if (path === '/api/echo') return echo(req, res);
    if (path === '/api/get-only') {
      await drain(req);
      res.writeHead(405, {allow: 'GET', 'content-type': 'application/json'});
      return void res.end(JSON.stringify({error: 'GET only'}));
    }
    if (path === '/api/slow') await gate.promise;
    const body = DATA[path];
    if (!body) {
      res.writeHead(404, {'content-type': 'application/json'});
      return void res.end(JSON.stringify({error: 'not found'}));
    }
    res.writeHead(200, {'content-type': 'application/json', etag: '"' + path + '"'});
    res.end(JSON.stringify(body));
  });
  const bundle = toNodeHandler(
    createBundler({
      isUrlAcceptable: url => url.includes('/api/'),
      // what the bundler answered each part, which a client's own fallback send never shows
      onItemFinish: (part, {requestPart}) =>
        counters.answers.push(
          (requestPart.method || 'GET') + ' ' + part.status + (part.synthetic ? ' synthetic' : '')
        ),
      ...options
    })
  );
  const edge = createServer((req, res) => {
    ++counters.bundle;
    counters.envelopes.push(req.method);
    bundle(req, res);
  });
  const bases = {api: await listen(api), edge: await listen(edge)};
  try {
    await run(bases, {counters, gate});
  } finally {
    gate.release();
    await shutdown(edge);
    await shutdown(api);
  }
};

const clientFor = (bases, overrides = {}) => {
  const io = create();
  io.bundle.url = bases.edge + '/bundle';
  Object.assign(io.bundle, overrides);
  return io;
};

test('conformance: a real client burst rides one buffered bundle', async t => {
  await withBundlerServer(async (bases, {counters}) => {
    const io = clientFor(bases);
    const [a, b] = await Promise.all([
      io.get(bases.api + '/api/a', null, {bundle: true}),
      io.get(bases.api + '/api/b', null, {bundle: true})
    ]);
    t.deepEqual(a, DATA['/api/a'], 'first part decoded through the real client');
    t.deepEqual(b, DATA['/api/b'], 'second part decoded');
    t.equal(counters.bundle, 1, 'one bundle request crossed the wire');
    t.equal(counters.upstream, 2, 'the bundler fanned out to both services');
    const again = await io.get(bases.api + '/api/a');
    t.deepEqual(again, DATA['/api/a'], 'a bare GET is served from the part cache');
    t.equal(counters.upstream, 2, 'with no extra upstream hit');
  });
});

test('conformance: a streamed bundle resolves each waiter as its part lands', async t => {
  await withBundlerServer(async (bases, {counters, gate}) => {
    const io = clientFor(bases, {streaming: true});
    const order = [];
    const slow = io
      .get(bases.api + '/api/slow', null, {bundle: true})
      .then(data => (order.push('slow'), data));
    const fast = io
      .get(bases.api + '/api/a', null, {bundle: true})
      .then(data => (order.push('fast'), data));
    // the buffered framing settles both together — this await is the whole contract
    t.deepEqual(await fast, DATA['/api/a'], 'the fast part decoded while /api/slow was blocked');
    t.deepEqual(order, ['fast'], 'and resolved first');
    gate.release();
    t.deepEqual(await slow, DATA['/api/slow'], 'the slow part followed');
    t.deepEqual(order, ['fast', 'slow'], 'completion order, not request order');
    t.equal(counters.bundle, 1, 'still one bundle request');
  });
});

test('conformance: streamed parts land in the client cache like buffered ones', async t => {
  await withBundlerServer(async (bases, {counters, gate}) => {
    gate.release();
    const io = clientFor(bases, {streaming: true});
    await Promise.all([
      io.get(bases.api + '/api/a', null, {bundle: true}),
      io.get(bases.api + '/api/b', null, {bundle: true})
    ]);
    const upstreamAfterBundle = counters.upstream;
    const again = await io.get(bases.api + '/api/b');
    t.deepEqual(again, DATA['/api/b'], 'bare GET served from the streamed part');
    t.equal(counters.upstream, upstreamAfterBundle, 'no extra upstream hit');
  });
});

test('conformance: an allow-list refusal reaches the client as FailedIO', async t => {
  await withBundlerServer(async bases => {
    const io = clientFor(bases, {streaming: true});
    const [ok, refused] = await Promise.allSettled([
      io.get(bases.api + '/api/a', null, {bundle: true}),
      io.get(bases.api + '/private/secret', null, {bundle: true})
    ]);
    t.equal(ok.status, 'fulfilled', 'the acceptable part served');
    t.equal(refused.status, 'rejected', 'the refused part rejected');
    t.ok(refused.reason instanceof io.FailedIO, 'as FailedIO — the synthetic-part mapping');
    t.ok(/unacceptable URL/.test(refused.reason.message), 'carrying the bundler reason');
  });
});

test('conformance: the client falls back cleanly when the bundler will not stream', async t => {
  await withBundlerServer(
    async (bases, {counters}) => {
      const io = clientFor(bases, {streaming: true});
      const [a, b] = await Promise.all([
        io.get(bases.api + '/api/a', null, {bundle: true}),
        io.get(bases.api + '/api/b', null, {bundle: true})
      ]);
      t.deepEqual([a, b], [DATA['/api/a'], DATA['/api/b']], 'both parts decoded anyway');
      t.equal(counters.bundle, 1, 'one bundle request');
      t.equal(counters.upstream, 2, 'no individual GET fallback');
    },
    {streaming: false}
  );
});

// QUERY parts. Each rides beside a GET: below the client's minSize a lone request skips the bundle

const QUERIES = [
  {
    label: 'a JSON value',
    body: {q: 'x', limit: 2},
    options: {},
    type: 'application/json',
    sent: Buffer.from('{"q":"x","limit":2}')
  },
  {
    label: 'JSON text that does not reserialize',
    body: '{"q": "y"}',
    options: {headers: {'Content-Type': 'application/json'}},
    type: 'application/json',
    sent: Buffer.from('{"q": "y"}')
  },
  {
    label: 'text',
    body: 'name = z',
    options: {headers: {'Content-Type': 'text/plain'}},
    type: 'text/plain',
    sent: Buffer.from('name = z')
  },
  {
    label: 'untyped text',
    body: 'name = u',
    options: {},
    type: 'text/plain;charset=UTF-8',
    sent: Buffer.from('name = u'),
    untypedString: true
  },
  {
    label: 'bytes',
    body: new Uint8Array([0, 1, 2, 255]),
    options: {headers: {'Content-Type': 'application/octet-stream'}},
    type: 'application/octet-stream',
    sent: Buffer.from([0, 1, 2, 255])
  }
];

// the Fetch standard types a string body text/plain;charset=UTF-8; Bun's fetch sends it untyped
// (oven-sh/bun#17085)
const fetchTypesStrings =
  new Request('http://localhost/', {method: 'POST', body: 'x'}).headers.get('content-type') !==
  null;

for (const streaming of [false, true]) {
  const framing = streaming ? 'streamed' : 'buffered';
  test('conformance: QUERY parts ride a ' + framing + ' bundle byte for byte', async t => {
    await withBundlerServer(
      async (bases, {counters}) => {
        const io = clientFor(bases, {streaming});
        const url = bases.api + '/api/echo';
        const [a, ...bundled] = await Promise.all([
          io.get(bases.api + '/api/a', null, {bundle: true}),
          ...QUERIES.map(query => io.query(url, query.body, {...query.options, bundle: true}))
        ]);
        t.deepEqual(a, DATA['/api/a'], 'the GET beside them decoded');
        t.equal(counters.bundle, 1, 'one bundle request carried them all');
        t.deepEqual(
          counters.answers.sort(),
          ['GET 200', ...QUERIES.map(() => 'QUERY 200')],
          'the bundler answered every QUERY part itself'
        );
        t.equal(counters.query, QUERIES.length, 'sending each upstream once, as a QUERY');
        for (const [index, query] of QUERIES.entries()) {
          t.deepEqual(
            bundled[index],
            {method: 'QUERY', type: query.type, body: query.sent.toString('base64')},
            query.label + ': the upstream got the bytes and the type'
          );
          if (query.untypedString && !fetchTypesStrings) {
            t.skipTest(query.label + ": this runtime's fetch sends a string body untyped");
            continue;
          }
          const direct = await io.query(url, query.body, {
            ...query.options,
            bundle: false,
            cache: false
          });
          t.deepEqual(direct, bundled[index], query.label + ': as a direct QUERY delivers them');
        }
      },
      {methods: ['GET', 'QUERY']}
    );
  });
}

test('conformance: a bundler that does not serve QUERY parts sends the client direct', async t => {
  await withBundlerServer(async (bases, {counters}) => {
    const io = clientFor(bases);
    const url = bases.api + '/api/echo';
    const [a, first] = await Promise.all([
      io.get(bases.api + '/api/a', null, {bundle: true}),
      io.query(url, {q: 'x'}, {bundle: true})
    ]);
    t.deepEqual(a, DATA['/api/a'], 'the GET part served');
    t.deepEqual(
      counters.answers.sort(),
      ['GET 200', 'QUERY 405 synthetic'],
      'the bundler refused the QUERY part'
    );
    t.equal(Buffer.from(first.body, 'base64').toString(), '{"q":"x"}', 'which answered anyway');
    t.equal(counters.query, 1, 'by the upstream, once, sent on its own');
    const [b, c, second] = await Promise.all([
      io.get(bases.api + '/api/b', null, {bundle: true}),
      io.get(bases.api + '/api/c', null, {bundle: true}),
      io.query(url, {q: 'y'}, {bundle: true})
    ]);
    t.deepEqual([b, c], [DATA['/api/b'], DATA['/api/c']], 'later GETs still bundle');
    t.equal(Buffer.from(second.body, 'base64').toString(), '{"q":"y"}', 'a later QUERY answered');
    t.deepEqual(
      counters.answers.sort(),
      ['GET 200', 'GET 200', 'GET 200', 'QUERY 405 synthetic'],
      'without being offered to this bundler again'
    );
    t.equal(counters.bundle, 2, 'beside a second bundle');
    t.equal(counters.query, 2, 'straight to the upstream');
  });
});

test("conformance: an upstream's own 405 to a QUERY part is the answer", async t => {
  await withBundlerServer(
    async (bases, {counters}) => {
      const io = clientFor(bases);
      const [a, refused] = await Promise.allSettled([
        io.get(bases.api + '/api/a', null, {bundle: true}),
        io.query(bases.api + '/api/get-only', {q: 'x'}, {bundle: true})
      ]);
      t.equal(a.status, 'fulfilled', 'the GET part served');
      t.equal(refused.status, 'rejected', 'the QUERY part rejected');
      t.ok(refused.reason instanceof io.BadStatus, 'as BadStatus, the HTTP-error path');
      t.equal(refused.reason.status, 405, 'carrying the upstream status');
      t.deepEqual(
        counters.answers.sort(),
        ['GET 200', 'QUERY 405'],
        'a genuine part, never synthetic'
      );
      t.equal(counters.query, 1, 'and was not sent again on its own');
    },
    {methods: ['GET', 'QUERY']}
  );
});

// QUERY as the verb of the bundle request itself, which a deployment sets on the client

for (const streaming of [false, true]) {
  const framing = streaming ? 'streamed' : 'buffered';
  test('conformance: a ' + framing + ' bundle rides a QUERY request', async t => {
    await withBundlerServer(async (bases, {counters}) => {
      const io = clientFor(bases, {method: 'QUERY', streaming});
      const [a, b] = await Promise.all([
        io.get(bases.api + '/api/a', null, {bundle: true}),
        io.get(bases.api + '/api/b', null, {bundle: true})
      ]);
      t.deepEqual([a, b], [DATA['/api/a'], DATA['/api/b']], 'both parts decoded');
      t.deepEqual(counters.envelopes, ['QUERY'], 'one bundle request, sent as a QUERY');
      t.equal(counters.upstream, 2, 'no individual GET fallback');
    });
  });
}
