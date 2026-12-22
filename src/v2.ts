import type { Plugin } from "@opencode/plugin"
import { verifiedClient } from "./transport.js"
import type { TinfoilSecureClientOptions } from "./index.js"

export const V2_PACKAGE = "opencode-tinfoil/provider"

// This install's own provider, as a file URL. OpenCode resolves a bare package
// name such as V2_PACKAGE by installing npm's `latest` and keeping that copy,
// whatever version this plugin was pinned to. A file URL is imported as is, so
// the version a user pins is also the version that attests and encrypts.
export const PINNED_PACKAGE = new URL("./provider.js", import.meta.url).href

// The host's own OpenAI-compatible provider. The host builds the model with its
// own `@opencode/ai` and `effect`, so no Effect object from this package ever
// crosses into the host. OpenChamber's built-in OpenCode (Node) gives plugins a
// separate copy of `effect`, and models built with that copy fail to decode
// streams (bayleaf#193, openchamber#8599). What crosses instead is a standard
// Web `Request` and `Response`, the same objects in every runtime.
export const HOST_PACKAGE = "@opencode/ai/providers/openai-compatible"

// Upgraded models point here instead of their real endpoint. Only the
// `http.request` hook below maps it back, and only through the attested,
// encrypted client: a request that ever skips the hook fails to resolve
// (`.invalid` is reserved, RFC 6761) instead of going out in plaintext.
export const SENTINEL_ORIGIN = "https://unencrypted.opencode-tinfoil.invalid"

type Route = { baseURL: string, key: string, client: { fetch: typeof fetch } }
type ClientFactory = (options: TinfoilSecureClientOptions) => Route["client"]

// The same checks the in-process provider (provider.ts) makes before it builds a model.
export function secureClientOptions(settings: Record<string, unknown> | undefined): TinfoilSecureClientOptions {
  const { tinfoil, ...connection } = settings ?? {}
  if (!tinfoil || typeof tinfoil !== "object" || Array.isArray(tinfoil)) {
    throw new Error("opencode-tinfoil: missing verified transport settings")
  }
  const options = tinfoil as TinfoilSecureClientOptions
  for (const field of ["proxyURL", "attestationBundleURL", "enclaveURL", "configRepo", "userCacheSecret"] as const) {
    const value = options[field]
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new Error(`opencode-tinfoil: ${field} must be a non-empty string`)
    }
  }
  const baseURL = options.baseURL ?? connection.baseURL
  if (typeof connection.baseURL !== "string" || baseURL !== connection.baseURL) {
    throw new Error("opencode-tinfoil: transport and provider baseURL must match")
  }
  const transport = options.transport ?? "ehbp"
  if (transport !== "ehbp" && transport !== "tls") {
    throw new Error("opencode-tinfoil: invalid transport")
  }
  // Only transport fields, so nothing else rides along.
  return {
    baseURL,
    transport,
    ...(options.proxyURL !== undefined ? { proxyURL: options.proxyURL } : {}),
    ...(options.attestationBundleURL !== undefined ? { attestationBundleURL: options.attestationBundleURL } : {}),
    ...(options.enclaveURL !== undefined ? { enclaveURL: options.enclaveURL } : {}),
    ...(options.configRepo !== undefined ? { configRepo: options.configRepo } : {}),
    ...(options.userCacheSecret !== undefined ? { userCacheSecret: options.userCacheSecret } : {}),
  }
}

// The real URL for a request the host addressed to the sentinel.
export function targetURL(requestURL: string, baseURL: string): string {
  const url = new URL(requestURL)
  const target = new URL(baseURL)
  target.pathname = `${target.pathname.replace(/\/+$/, "")}${url.pathname}`
  for (const [key, value] of url.searchParams) target.searchParams.append(key, value)
  return target.href
}

export function createTinfoilV2(createClient: ClientFactory = verifiedClient): Plugin.Plugin {
  return {
    id: "opencode-tinfoil",
    async setup(ctx) {
      const defaultProvider = ctx.options.defaultProvider !== false
      if (ctx.options.defaultProvider !== undefined && typeof ctx.options.defaultProvider !== "boolean") {
        throw new Error("opencode-tinfoil: defaultProvider must be a boolean")
      }
      // providerID -> its verified route; rebuilt on every transform. `managed` holds
      // every provider this plugin owns, including ones whose models it removed: a
      // request for one of them is answered here or refused, never passed through.
      let routes = new Map<string, Route>()
      let managed = new Set<string>()

      // The V1 well-known config format remains supported by V2. Its provider
      // registrations may run after ours, so upgrade models only after all providers
      // are available. Reject marked providers with an unexpected package.
      await ctx.model.transform((editor) => {
        const next = new Map<string, Route>()
        const owned = new Set<string>()
        const candidates = editor.provider.list()
          .map(({ provider }) => provider)
          .filter((provider) => provider.settings?.tinfoil !== undefined || (defaultProvider && provider.id === "tinfoil"))
        // Claim every candidate before anything below can throw.
        for (const provider of candidates) owned.add(String(provider.id))
        managed = new Set([...managed, ...owned])
        for (const provider of candidates) {
          const providerID = String(provider.id)
          let route: Route | undefined
          try {
            const marked = provider.settings?.tinfoil !== undefined
            const supported = marked && (provider.package === V2_PACKAGE || provider.package === PINNED_PACKAGE || provider.package === HOST_PACKAGE)
            if (supported) {
              const options = secureClientOptions(provider.settings as Record<string, unknown>)
              // Keep an attested client across transforms unless its settings changed.
              const key = JSON.stringify(options)
              const previous = routes.get(providerID)
              route = previous?.key === key ? previous : { baseURL: options.baseURL!, key, client: createClient(options) }
            }
          } catch {
            route = undefined
          }
          for (const model of editor.list(providerID)) {
            const modelID = String(model.id)
            if (!route) {
              editor.remove(providerID, modelID)
              continue
            }
            editor.update(providerID, modelID, (draft) => {
              draft.package = HOST_PACKAGE
              // Sessionless clients can recover the verified route from the
              // marker even when the original marker omitted baseURL.
              draft.settings = { ...draft.settings, baseURL: `${SENTINEL_ORIGIN}/`,
                tinfoil: { ...(provider.settings?.tinfoil as object), baseURL: route!.baseURL } }
              // A variant's settings win over the model's: give each the sentinel too.
              for (const variant of Array.isArray(draft.variants) ? draft.variants : []) {
                variant.settings = { ...variant.settings, baseURL: `${SENTINEL_ORIGIN}/` }
              }
            })
          }
          if (route) next.set(providerID, route)
        }
        routes = next
        managed = owned
      })

      await ctx.session.hook("http.request", async (input) => {
        const providerID = String(input.model.providerID)
        const url = new URL(input.request.url)
        const sentinel = url.origin === SENTINEL_ORIGIN
        if (!sentinel && !managed.has(providerID)) return
        // Something rewrote a managed request's address, or the provider lost its
        // route: refuse rather than let the host send it as is.
        const route = routes.get(providerID)
        if (!sentinel || !route) throw new Error("opencode-tinfoil: no verified transport for this request")
        if (input.response !== undefined) throw new Error("opencode-tinfoil: another plugin answered a verified request")
        if (!input.request.body) throw new Error("opencode-tinfoil: unexpected inference request without a body")
        const headers = new Headers(input.request.headers)
        // EHBP rewrites the request body. Let the secure transport frame the
        // encrypted bytes rather than forwarding the plaintext framing.
        headers.delete("content-length")
        headers.delete("transfer-encoding")
        headers.delete("host")
        // Read a clone, so later hooks can still read the request.
        const body = new Uint8Array(await input.request.clone().arrayBuffer())
        // EHBP treats an empty body as no body and sends it unencrypted.
        if (body.byteLength === 0) throw new Error("opencode-tinfoil: unexpected inference request without a body")
        input.response = await route.client.fetch(targetURL(input.request.url, route.baseURL), {
          method: input.request.method,
          headers,
          body,
          signal: input.request.signal,
        })
      })
    },
  }
}

export const TinfoilV2: Plugin.Plugin = createTinfoilV2()
