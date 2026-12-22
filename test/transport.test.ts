import assert from "node:assert/strict"
import { it } from "node:test"
import { routeOptions, verifiedClient } from "../src/transport.js"

const proxyURL = "https://proxy.example/sealed"
const baseURL = `${proxyURL}/v1/`
const direct = "https://inference.tinfoil.sh/v1/"
const init = { method: "POST", body: "{}" }

it("uses both real SDK relays on discovery failure, sends no inference or credential", async (t) => {
  const calls: Request[] = []
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Request(input, init))
    return new Response("invalid", { status: 503 })
  })
  const client = verifiedClient({ baseURL, attestationBundleURL: proxyURL })
  await assert.rejects(client.fetch(`${baseURL}chat/completions`, { ...init, headers: { authorization: "Bearer test" } }))
  assert.deepEqual([...new Set(calls.map(r => new URL(r.url).pathname))],
    ["/sealed/router-attestation", "/sealed/.well-known/tinfoil-attestation"])
  for (const r of calls) {
    assert.equal(r.method, "GET")
    assert.ok(r.url.startsWith(`${proxyURL}/`))
    assert.ok(new URL(r.url).searchParams.get("nonce"))
    assert.equal(r.headers.has("authorization"), false)
    assert.equal(r.redirect, "error")
  }
})

it("enforces EHBP proxy mount, direct TLS constraints and explicit trust", () => {
  for (const options of [{ baseURL, proxyURL }, { baseURL }, { baseURL, attestationBundleURL: proxyURL }]) {
    assert.equal(routeOptions(options).transport.kind, "ehbp")
    assert.equal(routeOptions(options).transport.proxyURL, proxyURL)
  }
  assert.deepEqual(routeOptions({ baseURL: direct }), { transport: { kind: "ehbp" } })
  assert.deepEqual(routeOptions({ baseURL: direct, transport: "tls" }), { transport: { kind: "tls" } })
  assert.throws(() => verifiedClient({ baseURL, transport: "tls" }), /requires EHBP/)
  assert.throws(() => verifiedClient({ baseURL, proxyURL: baseURL }), /proxyURL/)
  assert.throws(() => verifiedClient({ baseURL, configRepo: "custom/repo" }), /enclaveURL/)
})

it("shares cold discovery, retries a failed creation on the next call, and passes through the stream", async () => {
  let attempts = 0
  const response = new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: test\n\n")); c.close() } }))
  const client = verifiedClient({ baseURL: direct }, async () => {
    if (++attempts === 1) throw new Error("rejected")
    return { baseURL: "https://chosen.example/", fetch: async (url, options) => {
      assert.equal(String(url), "https://chosen.example/v1/chat/completions?a=b")
      assert.equal(new TextDecoder().decode(options?.body as Uint8Array), "{}")
      return response
    } }
  })
  const url = `${direct}chat/completions?a=b`
  await assert.rejects(client.fetch(url, { method: "POST" }), /empty/)
  await assert.rejects(client.fetch(`${baseURL}chat/completions`, init), /unexpected/)
  await Promise.all([1, 2].map(() => assert.rejects(client.fetch(url, init), /rejected/)))
  assert.equal(attempts, 1)
  assert.equal(await client.fetch(new Request(url, init)), response)
  assert.equal(response.bodyUsed, false)
  assert.equal(await response.text(), "data: test\n\n")
  assert.equal(attempts, 2)
})
