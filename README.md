# opencode-tinfoil

`opencode-tinfoil` adds a Tinfoil-verified provider to
[OpenCode](https://opencode.ai). The same package supports OpenCode V1
(1.18.29 or later) and V2 (2.4.5 or later; use 0.3.x for V2 2.4.4 and earlier). It sends inference requests through
Tinfoil's
[`RouterHTTPClient`](https://www.npmjs.com/package/tinfoil), using each OpenCode
version's own OpenAI-compatible protocol implementation.

The plugin performs attestation before sending an inference body and uses
Tinfoil's encrypted HTTP body protocol (EHBP) by default. Verification or
transport failure aborts the request; there is no plaintext fallback.

**Local 0.5.0 release candidate.** The examples use a local build. Run
`npm ci` and `npm run check` in this checkout and replace `/path/to/opencode-tinfoil`
with its absolute path. This candidate pins `tinfoil` 2.1.0. Its supported
Node versions are 22.23.4+, 24.22.1+ or 26.12.1+ in their respective release
lines. Use EHBP on Bun before 1.4.0. Earlier plugin releases use the old
attestation protocol, scheduled to retire on January 16, 2027.

## OpenCode V2

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/path/to/opencode-tinfoil"],
  "providers": {
    "tinfoil": {
      "package": "opencode-tinfoil/provider",
      "settings": {
        "baseURL": "https://inference.tinfoil.sh/v1/",
        "tinfoil": { "baseURL": "https://inference.tinfoil.sh/v1/", "transport": "ehbp" }
      }
    }
  }
}
```

The `tinfoil` provider can retain V2's built-in model catalog and account
connection. Use `/connect` to connect Tinfoil, then `/models` to select a
model. The explicit `package` selects the verified provider runtime: the
ordinary HTTP handler is never used for inference, even when attestation
fails. The plugin also upgrades models marked for Tinfoil in V1-style
configuration. Models marked on an unsupported provider package are removed
rather than left on a plaintext route.

To upgrade an additional OpenAI-compatible provider, mark its settings and
provide its own endpoint and models. Use `defaultProvider: false` if you only
want marked providers:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "/path/to/opencode-tinfoil", "options": { "defaultProvider": false } }],
  "providers": {
    "private-inference": {
      "package": "opencode-tinfoil/provider",
      "settings": {
        "baseURL": "https://proxy.example/sealed/v1/",
        "apiKey": "{env:PRIVATE_INFERENCE_KEY}",
        "tinfoil": {
          "proxyURL": "https://proxy.example/sealed",
          "transport": "ehbp"
        }
      },
      "models": { "your-model-id": { "name": "Your model" } }
    }
  }
}
```

The `tinfoil` settings object accepts the same `baseURL` as the provider
settings (optional when the provider already sets it), plus
`proxyURL`, `attestationBundleURL`, `enclaveURL`, `configRepo`,
`transport` (`ehbp` by default), and `userCacheSecret`. The provider runtime
checks that the endpoints match when both are given. The `apiKey` remains
managed by OpenCode. Explicit `package` works without relying on plugin
transform order. For migrated V1 config, the plugin instead upgrades each
marked model's package after providers are registered, allowing the same
provider definition on V1 (1.18.29+) and V2.

V2 also normalizes a V1 `plugin` entry (including its package-and-options
tuple) and V1 `provider` definitions, so a single remote configuration can
serve both versions. For hand-authored V2-only configuration, prefer the
`plugins` and `providers` forms shown above. Confirm the plugin is active:
without it, a V1-style marked provider may remain on the ordinary HTTP runtime.
With it, each marked model runs on OpenCode's OpenAI-compatible provider
addressed to `unencrypted.opencode-tinfoil.invalid`.
A service that uses this transport should reject plaintext inference
independently of the client plugin.

On V2 the plugin hands marked models to OpenCode's own OpenAI-compatible
provider, addressed to an unroutable placeholder
(`unencrypted.opencode-tinfoil.invalid`), and answers each request itself from
a session `http.request` hook: it attests, encrypts, and returns the decrypted
response. Only standard `Request` and `Response` objects pass between the plugin
and OpenCode, so this works on every OpenCode build, including OpenChamber's
built-in server, which does not share its `effect` runtime with plugins. A
request that ever bypasses the hook fails to resolve instead of being sent in
plaintext, and a request for a marked provider addressed anywhere else is
refused. Calls outside a session, such as a plugin's `generate.text`, do not run
session hooks, so they fail closed rather than reaching Tinfoil. Other plugins'
`http.request` and `http.response` hooks in the same OpenCode see the plaintext
request and the decrypted response, as any plugin running there could: install
only plugins you trust.

The published package also installs `@opencode/ai` for
`opencode-tinfoil/provider`, which runs only when a config names it without the
plugin entry: it works on Bun-compiled OpenCode only, and OpenCode then loads it
from npm's `latest`, not your pin. V2
requires OpenCode 2.4.5 or later, with Effect 4's stable `effect/http` exports.
OpenCode 2.4 changed how a model carries its transport (`api`, formerly
`route`) in 2.4.5, so 0.4 does not run on V2 2.4.4 or earlier; 0.3.x does not run on 2.4.5.

## OpenCode V1 (1.18.29+)

Add the plugin to create the canonical Tinfoil provider:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["file:///path/to/opencode-tinfoil/dist/index.js"]
}
```

The default provider ID is `tinfoil`, the default API base URL is
`https://inference.tinfoil.sh/v1/`, and the default transport is EHBP. Select a
model from OpenCode's current Tinfoil catalog, such as `tinfoil/glm-5-2`.

Store the API key in OpenCode's credential store:

```bash
opencode auth login --provider tinfoil
```

The equivalent TUI flow is `/connect` followed by **Tinfoil**. OpenCode stores
the key under the provider ID in `~/.local/share/opencode/auth.json`; the plugin
does not read or write that file. OpenCode installs npm plugins automatically.
The key is sent in request headers by the OpenAI-compatible provider and is not
passed to the attestation client or stored by this plugin.

### Non-default providers

A service or another config layer can own its provider definition while this
plugin supplies only the verified transport. Put a `tinfoil` marker inside the
provider's `options`. The same bare plugin entry creates the default `tinfoil`
provider and upgrades every marked provider:

```jsonc
{
  "plugin": ["file:///path/to/opencode-tinfoil/dist/index.js"],
  "provider": {
    "private-inference": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Private Inference",
      "options": {
        "baseURL": "https://proxy.example/sealed/v1/",
        "tinfoil": {
          "attestationBundleURL": "https://proxy.example/sealed",
          "transport": "ehbp"
        }
      },
      "models": {
        "your-model-id": { "name": "Your model" }
      }
    }
  }
}
```

The plugin consumes `options.tinfoil` at startup and replaces it with a verified
`fetch`; the marker is not passed to the AI SDK. This form composes across
remote, global, and project config. OpenCode may deduplicate the package, but
the one surviving plugin invocation still upgrades every marked provider in
the merged provider map.

A service that supplies only marked providers can suppress the default direct
provider with `["file:///path/to/opencode-tinfoil/dist/index.js", { "defaultProvider": false }]`. This
loader control is intended for generated service configuration; ordinary users
should need only the bare plugin entry and provider definitions.

## Reverse proxies

EHBP permits a reverse proxy to authenticate, rate-limit, or relay ciphertext
without receiving the inference body in plaintext. Headers, including the
proxy token, remain visible. Configure the proxy's own credential in OpenCode.
The [proxy guide](https://docs.tinfoil.sh/guides/proxy-server) specifies the
required routes. Under the example mount `/sealed`, the client uses:

- `GET /sealed/router-attestation` to discover a candidate and get its document.
- `GET /sealed/.well-known/tinfoil-attestation` to verify again or verify the
  fallback router. The SDK verifies each nonce-bound document locally.
- `POST /sealed/v1/chat/completions` for encrypted chat and streaming responses.

`proxyURL` is the mount. A non-default `baseURL` ending in `/v1/` implies
that mount even with legacy settings. The old `attestationBundleURL` field
now selects the base of both relays. A separate legacy bundle endpoint must
be replaced with a mount serving both routes. Discovery failure still uses
the configured relay to verify the fallback. A proxy requires EHBP.
Direct accounts use SDK discovery and send requests to the chosen verified
router; `https://inference.tinfoil.sh/v1/` stays the logical provider URL.

## Options

| Option | Required | Default | Meaning |
|---|---:|---|---|
| `defaultProvider` | no | `true` | Whether the plugin creates the canonical `tinfoil` provider |
| `apiKey` | no | OpenCode auth store | Explicit credential override for noninteractive deployments |
| `models` | for custom provider IDs | OpenCode's Tinfoil catalog | Model definitions keyed by upstream model ID |
| `providerID` | no | `tinfoil` | OpenCode provider ID |
| `name` | no | `Tinfoil` | Display name |
| `baseURL` | no | Tinfoil inference API | OpenCode API endpoint ending in `/v1/` |
| `proxyURL` | no | inferred from custom API base | EHBP proxy mount, without `/v1/` |
| `attestationBundleURL` | no | proxy mount or SDK discovery | Legacy alias for the base of both attestation relays |
| `enclaveURL` | no | discovered router | Explicit HTTPS origin for `EnclaveHTTPClient`, bypassing discovery |
| `configRepo` | no | Tinfoil router repository | A custom repository requires `enclaveURL` and uses SDK `repoPin` (V2 collateral only) |
| `transport` | no | `ehbp` | `ehbp` or direct-enclave `tls` pinning |
| `userCacheSecret` | no | Tinfoil SDK default | Router-only prompt-cache namespace secret |

Provider-owned definitions put `proxyURL`, `attestationBundleURL`, `enclaveURL`,
`configRepo`, `transport`, and `userCacheSecret` inside `options.tinfoil`.
Their `baseURL` and optional `apiKey` remain sibling provider options so OpenCode
can supply credentials from its auth store when `apiKey` is absent.

See the [Tinfoil JavaScript SDK](https://docs.tinfoil.sh/sdk/javascript-sdk)
for the security meaning and constraints of the transport options.

## Development

```bash
npm install
npm run check
npm pack --dry-run
```

The runtime dependency on `tinfoil` is pinned exactly. Update it deliberately
after reviewing verifier and transport changes.

## Trust and verification

This plugin decides whether a request is encrypted to a verified enclave, so the
code you run is part of what you trust. Three things keep that code fixed and
checkable:

- **The version you pin is the code that runs.** On OpenCode V2 the code that
  attests and encrypts is the plugin entry you pinned (its `http.request` hook),
  not a separately resolved provider package, which OpenCode would load from
  npm's `latest` whatever version you pinned. npm never lets a published version change, so
  `opencode-tinfoil@0.4.2` is the same bytes for everyone. Its `tinfoil` SDK is
  pinned exactly too, but some of the SDK's own dependencies (including EHBP)
  are version ranges resolved when the
  plugin installs, so a pin fixes what is installed then, not every transitive
  byte.
- **Releases carry Sigstore provenance.** From 0.4.1, every release is built and
  staged by [this repository's workflow](.github/workflows/publish.yml) from a
  version tag, and npm records which commit and workflow built it. The workflow
  can only stage: the maintainer inspects the staged tarball and approves it
  with two-factor authentication before it can be installed. Check an install with
  `npm audit signatures`, or see the provenance panel on the npm page. Releases
  before 0.4.1 were published from a laptop and carry none.
- **It fails closed.** If attestation or encryption fails, nothing is sent.

Pin an exact version in your own configuration. A remote configuration (such as
one an `opencode auth login` service supplies) can change the version and the
`tinfoil` settings, including `configRepo`, which names the enclave code the
verifier expects, so it extends your trust to whoever runs that service.

**Stewardship.** Adam Smith maintains this package and also operates BayLeaf,
a service whose encrypted lane relies on it. That is a conflict of interest:
the operator of a relay also maintains the client code meant to keep that relay
from reading your prompts. Provenance makes each release auditable against
public source, but it does not remove the conflict. Ownership by Tinfoil, or
review by someone independent of BayLeaf, would be better, and is welcome.

## License

MIT
