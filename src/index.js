// @ts-self-types="./index.d.ts"

export const REQUEST_MIME = 'application/vnd.double-meh.bundle-request+json';
export const BUNDLE_MIME = 'application/vnd.double-meh.bundle+json';
export const BUNDLE_JSONL_MIME = 'application/vnd.double-meh.bundle+jsonl';

// the whitelist that rides per part; auth/cookies propagate from the outer request only
const PART_HEADERS = [
  'accept',
  'accept-language',
  'if-none-match',
  'if-modified-since',
  'content-type'
];
// the safe reads: retrying a whole envelope is safe only while every part is one
const PART_METHODS = new Set(['GET', 'QUERY']);
// the verbs a bundle request rides; the client picks one per deployment
const BUNDLE_METHODS = ['PUT', 'POST', 'QUERY'];
const PROPAGATED = ['authorization', 'cookie'];
// wire-form, hop-by-hop, and cookie-setting headers never ride inside part JSON
const STRIPPED = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'content-encoding',
  'content-length',
  'set-cookie'
]);

const jsonRe = /^application\/(?:[\w.+-]+\+)?json\b/;
const textRe = /^text\//;

const problem = (status, title) =>
  new Response(JSON.stringify({title, status}), {
    status,
    headers: {'content-type': 'application/problem+json', 'cache-control': 'no-store'}
  });

const synthetic = (part, url, status, message) => ({
  ...(part.id != null && {id: part.id}),
  url,
  status,
  synthetic: true,
  headers: {'content-type': 'text/plain'},
  body: message
});

// exact essence match per entry: BUNDLE_MIME is a string prefix of BUNDLE_JSONL_MIME
const acceptsJsonl = request =>
  (request.headers.get('accept') || '')
    .split(',')
    .some(entry => entry.split(';')[0].trim() === BUNDLE_JSONL_MIME);

// instrumentation must never change behavior: an observer's throw or rejection is swallowed
const notify = (hook, ...args) => {
  if (!hook) return;
  try {
    const result = hook(...args);
    if (result && typeof result.then === 'function') result.then(undefined, () => {});
  } catch {}
};

const encoder = new TextEncoder();

// an inline string is text, an inline value is JSON, and base64 is bytes, as in a response part;
// all three decode to the one array of bytes that the allow-list checks and the upstream receives
const partBody = part => {
  if (part.body == null) return undefined;
  if (part.encoding === 'base64') {
    return Uint8Array.from(atob(String(part.body)), c => c.charCodeAt(0));
  }
  return encoder.encode(typeof part.body === 'string' ? part.body : JSON.stringify(part.body));
};

const toBase64 = buffer => {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
};

export const createBundler = (options = {}) => {
  const {
    isUrlAcceptable,
    resolveUrl = url => url,
    fetch: upstream = globalThis.fetch,
    maxRequests = 20,
    partTimeout = 10000,
    streaming = true,
    methods = ['GET'],
    onBundleStart,
    onBundleFinish,
    onItemFinish,
    processResult,
    processBundle
  } = options;
  if (typeof isUrlAcceptable !== 'function') {
    throw new TypeError(
      'double-meh-bundler: isUrlAcceptable is required — the allow-list is the security boundary'
    );
  }
  if (
    !Array.isArray(methods) ||
    !methods.every(method => typeof method === 'string' && PART_METHODS.has(method.toUpperCase()))
  ) {
    throw new TypeError(
      'double-meh-bundler: methods may name only GET and QUERY, the reads a bundle can carry'
    );
  }
  const allowed = new Set(methods.map(method => method.toUpperCase()));
  // a mistyped hook name is silently inert otherwise
  const hooks = {onBundleStart, onBundleFinish, onItemFinish, processResult, processBundle};
  for (const [name, hook] of Object.entries(hooks)) {
    if (hook != null && typeof hook !== 'function') {
      throw new TypeError('double-meh-bundler: ' + name + ' must be a function');
    }
  }

  const runPart = async (part, request) => {
    const url = String(part.url || '');
    if (!url) return synthetic(part, url, 400, 'the part has no url');
    const method = String(part.method || 'GET').toUpperCase();
    if (!allowed.has(method)) {
      return synthetic(part, url, 405, 'method not allowed in a part: ' + method);
    }
    let payload;
    if (method !== 'GET') {
      try {
        payload = partBody(part);
      } catch {
        return synthetic(part, url, 400, 'undecodable part body');
      }
    }
    // the allow-list checks the body the upstream will get: one JSON body can arrive in three
    // wire forms, and a check of any one of them would pass the other two
    const checked = {...part, body: payload};
    delete checked.encoding;
    if (!isUrlAcceptable(url, request, checked))
      return synthetic(part, url, 403, 'unacceptable URL: ' + url);
    let target;
    try {
      target = new URL(resolveUrl(url), request.url);
    } catch {
      return synthetic(part, url, 400, 'unresolvable URL: ' + url);
    }
    const headers = new Headers();
    const supplied = {};
    for (const [key, value] of Object.entries(part.headers || {})) {
      supplied[key.toLowerCase()] = value;
    }
    for (const name of PART_HEADERS) {
      if (supplied[name] != null) headers.set(name, String(supplied[name]));
    }
    for (const name of PROPAGATED) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    // the payload is bytes, which fetch leaves untyped: name what a direct request would carry
    if (payload !== undefined && !part.encoding && !headers.has('content-type')) {
      headers.set(
        'content-type',
        typeof part.body === 'string' ? 'text/plain;charset=UTF-8' : 'application/json'
      );
    }
    let response;
    try {
      const signal = AbortSignal.timeout(partTimeout);
      // race the timeout explicitly: an injected upstream may ignore the signal
      response = await new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, {once: true});
        const settle = fn => value => {
          signal.removeEventListener('abort', onAbort);
          fn(value);
        };
        const init = {
          method,
          headers,
          body: payload,
          signal,
          redirect: /** @type {const} */ ('follow')
        };
        Promise.resolve(upstream(new Request(target, init))).then(settle(resolve), settle(reject));
      });
    } catch (error) {
      const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      return synthetic(part, url, timedOut ? 504 : 502, String((error && error.message) || error));
    }
    const headersOut = /** @type {Record<string, string>} */ ({});
    response.headers.forEach((value, key) => {
      if (!STRIPPED.has(key)) headersOut[key] = value;
    });
    let body;
    let encoding;
    if (response.status !== 204 && response.status !== 304) {
      const type = headersOut['content-type'] || '';
      if (jsonRe.test(type)) {
        const text = await response.text();
        try {
          // an inline string means text to every decoder, so a JSON string rides as its raw text
          const value = JSON.parse(text);
          body = typeof value === 'string' ? text : value;
        } catch (error) {
          return synthetic(part, url, 502, 'invalid JSON from upstream: ' + error.message);
        }
      } else if (textRe.test(type)) {
        body = await response.text();
      } else {
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength) {
          body = toBase64(buffer);
          encoding = 'base64';
        }
      }
    }
    return {
      ...(part.id != null && {id: part.id}),
      url,
      status: response.status,
      headers: headersOut,
      ...(body !== undefined && {body}),
      ...(encoding && {encoding})
    };
  };

  const finishPart = async (requestPart, request) => {
    const started = performance.now();
    let part = await runPart(requestPart, request);
    const durationMs = performance.now() - started;
    if (processResult) {
      try {
        const transformed = await processResult(part, {request, requestPart, durationMs});
        // nullish keeps the original: a dropped part leaves the client's waiter unresolved
        if (transformed != null) part = transformed;
      } catch (error) {
        part = synthetic(
          requestPart,
          String(requestPart.url || ''),
          500,
          'processResult failed: ' + String((error && error.message) || error)
        );
      }
    }
    notify(onItemFinish, part, {request, requestPart, durationMs});
    return part;
  };

  const streamBundle = (doc, request, started) => {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      async start(controller) {
        const shipped = onBundleFinish ? [] : null;
        const line = part => {
          let text;
          try {
            text = JSON.stringify(part);
          } catch (error) {
            // a transform can hand back something unserializable; one bad part never fails the rest
            part = synthetic(
              part,
              String(part.url || ''),
              500,
              'unserializable part: ' + String((error && error.message) || error)
            );
            text = JSON.stringify(part);
          }
          controller.enqueue(encoder.encode(text + '\n'));
          if (shipped) shipped.push(part);
        };
        controller.enqueue(encoder.encode(JSON.stringify({v: 1}) + '\n'));
        const held = [];
        await Promise.all(
          doc.parts.map(async part => {
            const result = await finishPart(part, request);
            // base64 still flushes last: text parts stay contiguous in one compression window
            if (/** @type {{encoding?: string}} */ (result).encoding === 'base64')
              held.push(result);
            else line(result);
          })
        );
        for (const part of held) line(part);
        if (onBundleFinish) {
          const durationMs = performance.now() - started;
          notify(onBundleFinish, {v: 1, parts: shipped}, {request, durationMs});
        }
        controller.close();
      }
    });
    return new Response(body, {
      headers: {'content-type': BUNDLE_JSONL_MIME, 'cache-control': 'no-store'}
    });
  };

  return async request => {
    if (!BUNDLE_METHODS.includes(request.method)) {
      return new Response(null, {
        status: 405,
        headers: {allow: BUNDLE_METHODS.join(', '), 'cache-control': 'no-store'}
      });
    }
    let doc;
    try {
      doc = await request.json();
    } catch {
      return problem(400, 'malformed bundle request body');
    }
    if (!doc || doc.v !== 1 || !Array.isArray(doc.parts)) {
      return problem(400, 'not a v1 bundle request');
    }
    if (doc.parts.length > maxRequests) {
      return problem(400, 'too many parts (max ' + maxRequests + ')');
    }
    const started = performance.now();
    notify(onBundleStart, {request, parts: doc.parts});
    // processBundle needs the whole envelope, so it wins over streaming: silently skipping a
    // configured transform (it may be redacting) would be worse than not streaming
    if (streaming && !processBundle && acceptsJsonl(request)) {
      return streamBundle(doc, request, started);
    }
    const parts = await Promise.all(doc.parts.map(part => finishPart(part, request)));
    // binary parts sort last (stable): text parts stay contiguous in one compression window.
    // After processResult, so a transform that turns a part base64 still sorts where it belongs
    parts.sort((a, b) => (a.encoding === 'base64' ? 1 : 0) - (b.encoding === 'base64' ? 1 : 0));
    let envelope = {v: 1, parts};
    if (processBundle) {
      try {
        const transformed = await processBundle(envelope, {request});
        if (transformed != null) envelope = transformed;
      } catch {
        // no per-part isolation left to fall back on; the message stays server-side.
        // no onBundleFinish either: nothing finished, and the unmatched start is the signal
        return problem(500, 'processBundle failed');
      }
    }
    notify(onBundleFinish, envelope, {request, durationMs: performance.now() - started});
    // no-store: the envelope must never be cached or revalidated as a unit — parts carry their own
    return new Response(JSON.stringify(envelope), {
      headers: {'content-type': BUNDLE_MIME, 'cache-control': 'no-store'}
    });
  };
};
