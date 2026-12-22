import assert from "node:assert/strict"
import { it } from "node:test"
import { Effect } from "effect"
import { HttpClientRequest } from "effect/http"
import { Api } from "@opencode/ai/internal"
import { OpenAICompatible } from "@opencode/ai/providers/openai-compatible"
import { model, verifiedMiddleware } from "../src/provider.js"
import { createTinfoilV2, HOST_PACKAGE, SENTINEL_ORIGIN, targetURL, V2_PACKAGE } from "../src/v2.js"

it("routes the native request and response through verified fetch only", async () => {
  const seen: unknown[] = []
  const middleware = verifiedMiddleware({
    fetch: async (input, init) => {
      seen.push([input, init])
      return new Response("verified", { status: 200 })
    },
  } as never)
  const request = HttpClientRequest.bodyText(
    HttpClientRequest.post("https://inference.tinfoil.sh/v1/chat/completions", {
      headers: { authorization: "Bearer fixture", "transfer-encoding": "chunked" },
    }),
    "private prompt",
  )
  const result = await Effect.runPromise(middleware(request))
  assert.equal(await Effect.runPromise(result.text), "verified")
  assert.equal(seen.length, 1)
  const [, init] = seen[0] as [unknown, RequestInit]
  assert.equal(init.body instanceof Uint8Array, true)
  assert.equal(request.headers["content-length"], "14")
  assert.equal(request.headers["transfer-encoding"], "chunked")
  const headers = new Headers(init.headers)
  assert.equal(headers.get("content-length"), null)
  assert.equal(headers.get("transfer-encoding"), null)
  assert.equal(headers.get("authorization"), "Bearer fixture")
  assert.equal(headers.get("content-type"), "text/plain")

  const failure = new Error("attestation rejected")
  const failing = verifiedMiddleware({ fetch: async () => { throw failure } } as never)
  await assert.rejects(Effect.runPromise(failing(request)), /attestation rejected/)
  await assert.rejects(
    Effect.runPromise(middleware(HttpClientRequest.post("https://inference.tinfoil.sh/v1/chat/completions"))),
    /unexpected inference body format/,
  )
  assert.equal(seen.length, 1)
})

it("refuses to construct a model with an absent or mismatched secure endpoint", () => {
  const baseURL = "https://inference.tinfoil.sh/v1/"
  assert.throws(() => model("sample", { baseURL }), /missing verified transport settings/)
  assert.throws(() => model("sample", {
    baseURL,
    tinfoil: { baseURL: "https://different.example/v1/", transport: "ehbp" },
  }), /baseURL must match/)
  const configured = model("sample", { baseURL, tinfoil: { baseURL, transport: "ehbp" } })
  assert.equal(configured.id, "sample")
  // OpenCode 2.4 resolves a model through `api` (2.0.x called it `route`); a
  // model without it fails to resolve. The transport must be ours, not the
  // compatible adapter's plaintext one.
  const plain = OpenAICompatible.model("sample", { baseURL })
  assert.equal(typeof Api.record(configured.api).transport.execute, "function")
  assert.notEqual(Api.record(configured.api).transport.execute, Api.record(plain.api).transport.execute)
  assert.equal(Api.record(configured.api).protocol, Api.record(plain.api).protocol)
  assert.equal(model("sample", { baseURL, tinfoil: { transport: "ehbp" } }).id, "sample")
})

function fakeHost(providers: any[]) {
  const models = providers.map(({ provider }) => ({ providerID: provider.id, id: "model", package: provider.package, settings: {} as Record<string, unknown> }))
  let hook: ((input: any) => Promise<void>) | undefined
  const ctx = {
    options: {},
    model: {
      transform(callback: (editor: any) => void) {
        callback({
          provider: { list: () => providers },
          list: (id: string) => models.filter((model) => model.providerID === id),
          update: (providerID: string, id: string, update: (model: any) => void) => update(models.find((model) => model.providerID === providerID && model.id === id)!),
          remove: (providerID: string, id: string) => models.splice(models.findIndex((model) => model.providerID === providerID && model.id === id), 1),
        })
      },
    },
    session: {
      hook(name: string, callback: (input: any) => Promise<void>) {
        assert.equal(name, "http.request")
        hook = callback
      },
    },
  }
  return { ctx, models, run: (input: any) => hook!(input) }
}

it("hands marked models to the host's own provider, addressed to an unroutable sentinel", async () => {
  const providers = [
    { provider: { id: "tinfoil", package: HOST_PACKAGE, settings: { baseURL: "https://inference.tinfoil.sh/v1/" } } },
    { provider: { id: "private", package: HOST_PACKAGE, settings: { baseURL: "https://proxy.example/v1", apiKey: "secret", tinfoil: { attestationBundleURL: "https://proxy.example/attestation" } } } },
    { provider: { id: "safe", package: V2_PACKAGE, settings: { baseURL: "https://proxy.example/v1", tinfoil: { baseURL: "https://proxy.example/v1", transport: "ehbp" } } } },
    { provider: { id: "unsupported", package: "@opencode/ai/providers/anthropic", settings: { tinfoil: {} } } },
    { provider: { id: "mismatched", package: V2_PACKAGE, settings: { baseURL: "https://proxy.example/v1", tinfoil: { baseURL: "https://elsewhere.example/v1" } } } },
  ]
  const created: unknown[] = []
  const { ctx, models } = fakeHost(providers)
  await createTinfoilV2((options) => (created.push(options), { fetch: async () => new Response() })).setup(ctx as never)
  // Unmarked, unsupported and invalid providers lose their models instead of keeping a plaintext route.
  assert.deepEqual(models.map(({ providerID, package: name, settings }) => [providerID, name, settings.baseURL]), [
    ["private", HOST_PACKAGE, `${SENTINEL_ORIGIN}/`],
    ["safe", HOST_PACKAGE, `${SENTINEL_ORIGIN}/`],
  ])
  assert.match(SENTINEL_ORIGIN, /\.invalid$/)
  assert.equal(created.length, 2)
  assert.equal(providers[1].provider.settings.apiKey, "secret")
  assert.deepEqual(models[0].settings.tinfoil, {
    baseURL: "https://proxy.example/v1", attestationBundleURL: "https://proxy.example/attestation",
  })
})

it("answers sentinel requests only through the verified client, and fails closed without a route", async () => {
  const seen: [string, RequestInit][] = []
  const { ctx, run } = fakeHost([
    { provider: { id: "safe", package: V2_PACKAGE, settings: { baseURL: "https://proxy.example/v1/", tinfoil: { transport: "ehbp" } } } },
  ])
  await createTinfoilV2(() => ({ fetch: async (url: any, init: any) => (seen.push([String(url), init]), new Response("verified")) })).setup(ctx as never)

  const request = new Request(`${SENTINEL_ORIGIN}/chat/completions?x=1`, {
    method: "POST",
    headers: { authorization: "Bearer fixture", "content-length": "14" },
    body: "private prompt",
  })
  const input: any = { model: { providerID: "safe", id: "model" }, request }
  await run(input)
  assert.equal(await input.response.text(), "verified")
  assert.equal(seen.length, 1)
  assert.equal(seen[0][0], "https://proxy.example/v1/chat/completions?x=1")
  const headers = new Headers(seen[0][1].headers)
  assert.equal(headers.get("authorization"), "Bearer fixture")
  assert.equal(headers.get("content-length"), null)
  assert.equal(new TextDecoder().decode(seen[0][1].body as Uint8Array), "private prompt")

  // The hook read a clone: later hooks can still read the request.
  assert.equal(await request.text(), "private prompt")

  // A managed provider's request that something readdressed is refused, not passed through.
  await assert.rejects(run({ model: { providerID: "safe", id: "model" }, request: new Request("https://proxy.example/v1/chat/completions", { method: "POST", body: "x" }) }), /no verified transport/)
  // Another provider's requests are not ours: left alone, never routed through Tinfoil.
  const other: any = { model: { providerID: "plain", id: "model" }, request: new Request("https://example.com/v1/chat/completions", { method: "POST", body: "x" }) }
  await run(other)
  assert.equal(other.response, undefined)
  assert.equal(seen.length, 1)
  // A verified request that another plugin already answered is refused.
  await assert.rejects(run({ model: { providerID: "safe", id: "model" }, response: new Response("spoofed"), request: new Request(`${SENTINEL_ORIGIN}/chat/completions`, { method: "POST", body: "x" }) }), /another plugin/)
  // No body, nothing to encrypt: refused.
  await assert.rejects(run({ model: { providerID: "safe", id: "model" }, request: new Request(`${SENTINEL_ORIGIN}/models`) }), /without a body/)

  // A sentinel request with no verified route must fail, not fall through.
  await assert.rejects(run({ model: { providerID: "gone", id: "model" }, request: new Request(`${SENTINEL_ORIGIN}/chat/completions`, { method: "POST", body: "x" }) }), /no verified transport/)

  // Transport failures propagate: no plaintext fallback.
  const failing = fakeHost([
    { provider: { id: "safe", package: V2_PACKAGE, settings: { baseURL: "https://proxy.example/v1/", tinfoil: {} } } },
  ])
  await createTinfoilV2(() => ({ fetch: async () => { throw new Error("attestation rejected") } })).setup(failing.ctx as never)
  await assert.rejects(failing.run({ model: { providerID: "safe", id: "model" }, request: new Request(`${SENTINEL_ORIGIN}/chat/completions`, { method: "POST", body: "x" }) }), /attestation rejected/)
})

it("gives variants the sentinel, and one failing provider never leaves another on its real endpoint", async () => {
  const providers = [
    { provider: { id: "broken", package: HOST_PACKAGE, settings: { baseURL: "https://broken.example/v1", tinfoil: {} } } },
    { provider: { id: "later", package: HOST_PACKAGE, settings: { baseURL: "https://later.example/v1", tinfoil: {} } } },
  ]
  const { ctx, models, run } = fakeHost(providers)
  for (const model of models as any[]) model.variants = [{ id: "fast", settings: { baseURL: "https://leak.example/v1" } }]
  await createTinfoilV2((options) => {
    if (options.baseURL === "https://broken.example/v1") throw new Error("ConfigurationError")
    return { fetch: async () => new Response("ok") }
  }).setup(ctx as never)
  assert.deepEqual((models as any[]).map((model) => [model.providerID, model.settings.baseURL, model.variants[0].settings.baseURL]), [
    ["later", `${SENTINEL_ORIGIN}/`, `${SENTINEL_ORIGIN}/`],
  ])
  // The broken provider's models are gone, and its requests are refused.
  await assert.rejects(run({ model: { providerID: "broken", id: "model" }, request: new Request("https://broken.example/v1/chat/completions", { method: "POST", body: "x" }) }), /no verified transport/)
})

it("maps sentinel paths onto the real base URL", () => {
  assert.equal(targetURL(`${SENTINEL_ORIGIN}/chat/completions`, "https://api.example/sealed/v1/"), "https://api.example/sealed/v1/chat/completions")
  assert.equal(targetURL(`${SENTINEL_ORIGIN}/responses?a=b`, "https://api.example/v1"), "https://api.example/v1/responses?a=b")
  assert.equal(targetURL(`${SENTINEL_ORIGIN}/chat/completions?a=b`, "https://api.example/v1?key=k"), "https://api.example/v1/chat/completions?key=k&a=b")
})

it("reuses a client across transforms, recreates it when settings change, and drops removed providers", async () => {
  const providers: any[] = [
    { provider: { id: "safe", package: V2_PACKAGE, settings: { baseURL: "https://proxy.example/v1/", tinfoil: { transport: "ehbp" } } } },
  ]
  const models: any[] = [{ providerID: "safe", id: "model", package: V2_PACKAGE, settings: {} }]
  const transforms: ((editor: any) => void)[] = []
  let hook: (input: any) => Promise<void> = async () => {}
  const editor = () => ({
    provider: { list: () => providers },
    list: (id: string) => models.filter((model) => model.providerID === id),
    update: (providerID: string, id: string, update: (model: any) => void) => update(models.find((model) => model.providerID === providerID && model.id === id)),
    remove: (providerID: string, id: string) => models.splice(models.findIndex((model) => model.providerID === providerID && model.id === id), 1),
  })
  const ctx = {
    options: {},
    model: { transform: (callback: any) => { transforms.push(callback); callback(editor()) } },
    session: { hook: (_: string, callback: any) => { hook = callback } },
  }
  let created = 0
  await createTinfoilV2(() => (created++, { fetch: async () => new Response("ok") })).setup(ctx as never)
  const request = () => ({ model: { providerID: "safe", id: "model" }, request: new Request(`${SENTINEL_ORIGIN}/chat/completions`, { method: "POST", body: "x" }) })
  transforms[0](editor())
  assert.equal(created, 1)
  providers[0].provider.settings.tinfoil = { transport: "tls" }
  transforms[0](editor())
  assert.equal(created, 2)
  providers.length = 0
  transforms[0](editor())
  // Removed: its route is gone, so a request still addressed to the sentinel is refused.
  await assert.rejects(hook(request()), /no verified transport/)
})

it("honours defaultProvider", async () => {
  const tinfoil = { provider: { id: "tinfoil", package: V2_PACKAGE, settings: { baseURL: "https://inference.tinfoil.sh/v1/" } } }
  const off = fakeHost([tinfoil])
  ;(off.ctx.options as any).defaultProvider = false
  await createTinfoilV2(() => ({ fetch: async () => new Response() })).setup(off.ctx as never)
  // Not claimed: an unmarked tinfoil provider is left alone.
  assert.deepEqual(off.models.map((model) => model.package), [V2_PACKAGE])
  const bad = fakeHost([tinfoil])
  ;(bad.ctx.options as any).defaultProvider = "yes"
  await assert.rejects(createTinfoilV2().setup(bad.ctx as never), /defaultProvider must be a boolean/)
})
