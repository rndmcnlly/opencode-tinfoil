import { attestationRelay, EnclaveHTTPClient, RouterHTTPClient, routerAttestationRelay } from "tinfoil"
import type { TinfoilSecureClientOptions } from "./index.js"

const routerRepo = "tinfoilsh/confidential-model-router"
const trim = (url: string) => url.replace(/\/+$/, "")

// Relay helpers can follow redirects themselves. Refuse them at the network
// boundary so even a failed discovery stays on the configured mount.
const noRedirect: typeof fetch = async (input, init) => {
  const response = await fetch(input, { ...init, redirect: "error" })
  if (response.status >= 300 && response.status < 400) throw new Error("unexpected proxy redirect")
  return response
}

export function routeOptions(options: TinfoilSecureClientOptions) {
  const base = new URL(options.baseURL)
  const api = trim(base.href)
  if (base.username || base.password || /[?#]/.test(api) || !api.endsWith("/v1")) {
    throw new Error("opencode-tinfoil: expected an API base ending in /v1/")
  }
  const enclave = options.enclaveURL ? new URL(options.enclaveURL) : undefined
  if (enclave && (enclave.protocol !== "https:" || enclave.href !== `${enclave.origin}/` || options.userCacheSecret)) {
    throw new Error("opencode-tinfoil: explicit enclave requires an HTTPS origin without a router cache secret")
  }
  if (!enclave && options.configRepo !== undefined && options.configRepo !== routerRepo) {
    throw new Error("opencode-tinfoil: custom configRepo requires enclaveURL")
  }
  const mount = api.slice(0, -3)
  const direct = mount === "https://inference.tinfoil.sh" || mount === enclave?.origin
  if (options.proxyURL !== undefined && (direct || trim(options.proxyURL) !== mount)) {
    throw new Error("opencode-tinfoil: proxyURL must be the mount under which baseURL serves /v1/")
  }
  if (!direct && options.transport === "tls") throw new Error("opencode-tinfoil: proxy requires EHBP")
  const relay = options.attestationBundleURL ?? (direct ? undefined : mount)
  const transport = options.transport === "tls" ? { kind: "tls" as const }
    : { kind: "ehbp" as const, ...(direct ? {} : { proxyURL: mount, fetch: noRedirect }) }
  return {
    transport,
    ...(relay === undefined ? {} : {
      fetchAttestation: attestationRelay(relay, { fetch: noRedirect }),
      fetchRouterAttestation: routerAttestationRelay(relay, { fetch: noRedirect }),
    }),
    ...(options.userCacheSecret ? { userCacheSecret: options.userCacheSecret } : {}),
  }
}

export async function connect(options: TinfoilSecureClientOptions) {
  const route = routeOptions(options)
  if (!options.enclaveURL) return RouterHTTPClient.create(route)
  const repo = options.configRepo ?? routerRepo
  return EnclaveHTTPClient.create(new URL(options.enclaveURL).host,
    repo === routerRepo ? { kind: "eitherPin", repo, project: repo } : { kind: "repoPin", repo },
    { transport: route.transport, fetchAttestation: route.fetchAttestation })
}

type Client = Pick<RouterHTTPClient, "fetch" | "baseURL">

// Discovery is lazy and shared. Discard a failed creation so a future request
// can try again. Never replay an inference body on an ordinary HTTP client.
export function verifiedClient(options: TinfoilSecureClientOptions,
  create: (options: TinfoilSecureClientOptions) => Promise<Client> = connect) {
  const api = `${trim(new URL(options.baseURL).href)}/`
  routeOptions(options)
  let pending: Promise<Client> | undefined
  const send: typeof fetch = async (input, init) => {
    const req = new Request(input, init)
    if (!req.url.startsWith(api)) throw new Error("opencode-tinfoil: unexpected inference URL")
    const body = new Uint8Array(await req.arrayBuffer())
    if (!body.byteLength) throw new Error("opencode-tinfoil: empty inference body")
    req.signal.throwIfAborted()
    pending ??= create(options).catch(error => { pending = undefined; throw error })
    const client = await pending
    const headers = new Headers(req.headers)
    for (const name of ["host", "content-length", "transfer-encoding"]) headers.delete(name)
    const target = new URL(`v1/${req.url.slice(api.length)}`, client.baseURL)
    return client.fetch(target, { method: req.method, headers, body, signal: req.signal, redirect: "error" })
  }
  return { fetch: send }
}
