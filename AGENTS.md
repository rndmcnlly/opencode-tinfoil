# AGENTS.md

This repository contains `opencode-tinfoil`, a generic OpenCode plugin for
Tinfoil's verified inference transport.

- Keep direct Tinfoil account use first-class and the package independent of
  any particular reverse proxy or downstream service operator.
- Do not add downstream-service URLs, credentials, model catalogs, or branding.
- Preserve the fail-closed invariant: inference content must never fall back to
  ordinary `fetch` when attestation or encrypted transport fails.
- Pin the `tinfoil` runtime dependency exactly so transport changes are reviewed
  before release.
- Upgraded V2 models use the host's own `HOST_PACKAGE`, addressed to
  `SENTINEL_ORIGIN` (an `.invalid` host); the `http.request` session hook in
  `v2.ts` maps each sentinel request to the real endpoint through `verifiedClient`
  and answers it. Never hand the host a model built with this package's own
  `@opencode/ai`: OpenChamber's built-in OpenCode (Node) gives plugins a second
  copy of `effect`, and such models fail to decode streams (bayleaf#193,
  openchamber#8599). Only standard `Request`/`Response` cross the boundary.
  Keep the sentinel: a request that ever skips the hook must fail to resolve,
  never reach a real endpoint in plaintext. The code that attests and encrypts
  is the plugin entry itself, so the user's pin covers it.
  Requests for a managed provider not addressed to the sentinel are refused, and a
  provider whose client cannot be built loses its models. `ctx.generate.*` runs no
  session hooks, so it fails closed (ENOTFOUND on the sentinel); verified 2026-12-11.
- `transport.ts` binds requests to the verified SDK client's `baseURL`. Use
  explicit EHBP and both SDK relay helpers on a proxy mount. Keep the real
  endpoint in `settings.tinfoil.baseURL` for verified sessionless adapters.
- `provider.ts` (`opencode-tinfoil/provider`) remains for configs whose plugin
  entry is missing; it works only on Bun-compiled OpenCode. Verify on both
  hosts: `opencode run --standalone` (Bun) and OpenChamber's built-in server
  (`ELECTRON_RUN_AS_NODE=1 <OpenChamber binary> <Resources>/opencode-server/serve.mjs serve --port <p>`,
  driven with `opencode run --server`).
- Publish only by pushing a `v<version>` tag: `.github/workflows/publish.yml`
  stages the release with Sigstore provenance, and the maintainer inspects it
  (`npm stage download`) and approves it with 2FA (`npm stage approve`). Both
  take the stage ID (a UUID), not a package spec: `npm stage list opencode-tinfoil`
  shows it (after `npm login --auth-type=web` if the token expired). Approval
  needs a one-time password, so from a non-interactive runner it fails with
  EOTP; approve in the npmjs.com web console instead. Before approving, compare
  the staged tarball's `dist/` with a clean build of the tag. Never
  `npm publish` from a laptop.
- Do not publish, commit, or push unless explicitly requested.
