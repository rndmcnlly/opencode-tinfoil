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
- Upgraded V2 models must use `PINNED_PACKAGE` (this install's own
  `provider.js` by file URL), never the bare `opencode-tinfoil/provider`:
  OpenCode resolves a bare name to npm `latest`, so a user's version pin would
  not cover the code that attests and encrypts.
- Publish only by pushing a `v<version>` tag: `.github/workflows/publish.yml`
  stages the release with Sigstore provenance, and the maintainer inspects it
  (`npm stage download`) and approves it with 2FA (`npm stage approve`). Never
  `npm publish` from a laptop.
- Do not publish, commit, or push unless explicitly requested.
