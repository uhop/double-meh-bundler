import test from 'tape-six';
import {createServer} from 'node:http';
import {createGunzip, gunzipSync} from 'node:zlib';

import {createBundler, BUNDLE_MIME} from '../src/index.js';
import {toNodeHandler} from '../src/node.js';

const json = data =>
  new Response(JSON.stringify(data), {headers: {'content-type': 'application/json'}});

// BUNDLE_MIME is a string prefix of the jsonl type, so only the essence tells them apart
const essence = type => (type || '').split(';')[0].trim();

const withServer = async (handler, run) => {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await run('http://127.0.0.1:' + server.address().port);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
};

const bundlerHandler = options =>
  toNodeHandler(
    createBundler({
      isUrlAcceptable: () => true,
      fetch: () => json({served: true}),
      ...options
    })
  );

const DOC = JSON.stringify({v: 1, parts: [{id: '1', url: 'https://api.internal/a'}]});

test('node adapter: a bundle round-trips over real HTTP', async t => {
  await withServer(bundlerHandler(), async base => {
    const response = await fetch(base + '/bundle', {
      method: 'PUT',
      headers: {'content-type': 'application/vnd.double-meh.bundle-request+json'},
      body: DOC
    });
    t.equal(response.status, 200, 'ok');
    t.equal(
      essence(response.headers.get('content-type')),
      BUNDLE_MIME,
      'bundle MIME crossed the wire'
    );
    const doc = await response.json();
    t.deepEqual(doc.parts[0].body, {served: true}, 'the part decoded');
  });
});

test('node adapter: the response is gzipped for accepting clients', async t => {
  await withServer(bundlerHandler(), async base => {
    // raw exchange: fetch would transparently decompress and hide the evidence
    const {request: httpRequest} = await import('node:http');
    const raw = await new Promise((resolve, reject) => {
      const req = httpRequest(
        base + '/bundle',
        {method: 'PUT', headers: {'accept-encoding': 'gzip', 'content-type': 'application/json'}},
        res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => resolve({res, body: Buffer.concat(chunks)}));
          res.on('error', reject);
        }
      );
      req.on('error', reject);
      req.end(DOC);
    });
    t.equal(raw.res.headers['content-encoding'], 'gzip', 'gzip on the wire');
    const doc = JSON.parse(gunzipSync(raw.body).toString());
    t.equal(doc.v, 1, 'the gzipped envelope decodes');
  });
});

const waitUntil = async predicate => {
  for (let i = 0; i < 200; ++i) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('condition not met within 2s');
};

test('node adapter: a streamed bundle flushes parts through gzip', async t => {
  let release;
  const gate = new Promise(resolve => (release = resolve));
  const handler = toNodeHandler(
    createBundler({
      isUrlAcceptable: () => true,
      fetch: request =>
        request.url.endsWith('/slow')
          ? gate.then(() => json({which: 'slow'}))
          : json({which: 'fast'})
    })
  );
  await withServer(handler, async base => {
    const {request: httpRequest} = await import('node:http');
    const gunzip = createGunzip();
    const records = [];
    let buffer = '';
    gunzip.on('data', chunk => {
      buffer += chunk.toString();
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) records.push(JSON.parse(line));
      }
    });
    const finished = new Promise((resolve, reject) => {
      const req = httpRequest(
        base + '/bundle',
        {
          method: 'PUT',
          headers: {
            'accept-encoding': 'gzip',
            accept: 'application/vnd.double-meh.bundle+jsonl',
            'content-type': 'application/json'
          }
        },
        res => {
          t.equal(res.headers['content-encoding'], 'gzip', 'gzip on the wire');
          t.equal(
            res.headers['content-type'],
            'application/vnd.double-meh.bundle+jsonl',
            'jsonl MIME crossed the wire'
          );
          gunzip.on('end', resolve);
          res.on('error', reject);
          res.pipe(gunzip);
        }
      );
      req.on('error', reject);
      req.end(
        JSON.stringify({
          v: 1,
          parts: [
            {id: 'slow', url: 'https://api.internal/slow'},
            {id: 'fast', url: 'https://api.internal/fast'}
          ]
        })
      );
    });
    // without the per-part Z_SYNC_FLUSH gzip holds everything back and this never arrives
    await waitUntil(() => records.length >= 2);
    t.deepEqual(records[0], {v: 1}, 'the header line arrived first');
    t.equal(records[1].id, 'fast', 'the fast part crossed the wire while the slow one was pending');
    release();
    await finished;
    t.equal(records.length, 3, 'the slow part followed');
    t.equal(records[2].id, 'slow', 'in completion order');
  });
});

// fetch advertises gzip by default, so every other test here takes the compressed arm; these two
// are the only cover for the plain one (a body to send, no compression applied)
const rawPut = (base, headers) =>
  new Promise((resolve, reject) => {
    import('node:http').then(({request: httpRequest}) => {
      const req = httpRequest(base + '/bundle', {method: 'PUT', headers}, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({res, body: Buffer.concat(chunks)}));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(DOC);
    }, reject);
  });

test('node adapter: a client that declines gzip gets the plain body', async t => {
  await withServer(bundlerHandler(), async base => {
    const raw = await rawPut(base, {
      'accept-encoding': 'identity',
      'content-type': 'application/json'
    });
    t.equal(raw.res.statusCode, 200, 'ok');
    t.equal(raw.res.headers['content-encoding'], undefined, 'nothing compressed');
    const doc = JSON.parse(raw.body.toString());
    t.deepEqual(doc.parts[0].body, {served: true}, 'the part decoded off the plain body');
  });
});

test('node adapter: compress:false serves plain even to a gzip client', async t => {
  const handler = toNodeHandler(
    createBundler({isUrlAcceptable: () => true, fetch: () => json({served: true})}),
    {compress: false}
  );
  await withServer(handler, async base => {
    const raw = await rawPut(base, {'accept-encoding': 'gzip', 'content-type': 'application/json'});
    t.equal(raw.res.statusCode, 200, 'ok');
    t.equal(raw.res.headers['content-encoding'], undefined, 'the opt-out held');
    const doc = JSON.parse(raw.body.toString());
    t.deepEqual(doc.parts[0].body, {served: true}, 'the part decoded');
  });
});

test('node adapter: protocol errors surface as-is', async t => {
  await withServer(bundlerHandler(), async base => {
    const response = await fetch(base + '/bundle', {method: 'GET'});
    t.equal(response.status, 405, 'method guard crossed the adapter');
  });
});
