# AGENTS.md — double-meh-bundler

> `double-meh-bundler` — the server side of the double-meh bundle protocol: a web-standard
> fetch-handler core that fans one bundled request out to backend services and returns every
> response in one compressed envelope — or streamed part-by-part when the client negotiates it.
> Zero runtime dependencies.

For project structure see [ARCHITECTURE.md](./ARCHITECTURE.md). The wire format and the
architectural decisions (fetch-handler core, duck-typed adapters, single package) are recorded in
the double-meh design record (`double-meh/dev-docs/design.md` § bundle) — this package implements
the server obligations of that spec.

## Commands

- **Install:** `npm install`
- **Test:** `npm test` (runs `tape6 --flags FO`); also `npm run test:bun`, `npm run test:deno`
- **TypeScript check (`.d.ts` contracts):** `npm run ts-check`
- **JS implementation check (`checkJs` over `src/`):** `npm run js-check`
- **Format check / fix:** `npm run lint` / `npm run lint:fix`

The full gate before shipping: `lint` + `ts-check` + `js-check` + tests on Node, Bun, and Deno.

## Code style

- **ESM** throughout (`"type": "module"`); no transpilation — code runs directly.
- **Prettier** (see `.prettierrc`): 100 char width, single quotes, no bracket spacing, no trailing
  commas, arrow parens "avoid".
- **No narrating comments.** Comments only for non-obvious decisions/constraints (the _why_),
  never restating the code (the _what_). No JSDoc in `.js` implementation files — types live in
  `.d.ts` sidecars referenced via `// @ts-self-types`.
- Prefer prefix `++i`/`--i` when the result is unused; `catch {` when the error is unused.

## Architecture rules

- **The core (`src/index.js`) stays platform-pure** — no `node:` imports; it must run in service
  workers and edge runtimes unchanged. Node-touching code lives in adapter subpaths
  (`src/node.js`).
- **Adapters are duck-typed shape converters** — never import a framework at runtime; framework
  types may appear in `.d.ts` sidecars only. Frameworks appear as devDependencies solely for
  conformance tests — as does `double-meh` itself, the reference client (see Testing).
- **The allow-list (`isUrlAcceptable`) is the security boundary** — required, no default,
  never weaken it. It sees a `QUERY` body decoded to the bytes the upstream will receive; never
  hand it one wire form of a body (inline, string, or base64) to check.
- **Observer hooks never change behavior** — `onBundleStart`/`onItemFinish`/`onBundleFinish` stay
  unawaited with their failures swallowed; anything that may alter the response is a transform
  (`processResult`/`processBundle`) and says so. Never await an observer to "make it reliable".
- **Wire format fidelity**: any change to part shapes must stay in lockstep with double-meh's
  client (`src/services/bundle.js` there) and the design record; the format is versioned (`v`).
- **Match bundle content types by essence, never `startsWith`** — `…bundle+json` is a string prefix
  of `…bundle+jsonl`, so a prefix test accepts a streamed body as a buffered one. Both repos carry
  a regression test for this.
- Zero runtime dependencies; `engines.node >= 18` is the code floor (web-standard
  `fetch`/`Request`/`Response` globals), not a support promise.

## Testing

- `tape-six`; tests in `tests/test-*.js`, runnable on Node/Bun/Deno.
- The core is tested with an **injected upstream `fetch`** — no server needed; the node adapter
  is tested over a real `node:http` server.
- **`tests/test-conformance.js` drives the real `double-meh` client against this bundler over real
  HTTP** — the devDependency is the **published** client, deliberately: conformance means agreeing
  with what consumers actually install, not with a sibling working tree. The consequence is a
  release ordering — a wire-format change ships in the client first, and the conformance test
  catches up on the next `double-meh` release. For unreleased cross-repo work, drive the two
  packages from a throwaway script instead of relaxing this to a path dependency.
- Keep the error-path coverage: synthetic parts (allow-list refusal, upstream failure, timeout,
  a method `methods` doesn't admit, an undecodable body), protocol guards (method/body/version/size),
  header stripping, base64 sort order.
