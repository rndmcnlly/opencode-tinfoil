import { LanguageModel } from "@opencode/ai"
import { Api } from "@opencode/ai/internal"
import { OpenAICompatible } from "@opencode/ai/providers/openai-compatible"
import { Effect } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { SecureClient } from "tinfoil"
import type { TinfoilSecureClientOptions } from "./index.js"

type Settings = Parameters<typeof OpenAICompatible.model>[1] & {
  tinfoil?: TinfoilSecureClientOptions
}

type SecureFetch = Pick<SecureClient, "fetch">
type DropFirst<T extends readonly unknown[]> = T extends readonly [unknown, ...infer Rest] ? Rest : never

export function verifiedMiddleware(client: SecureFetch) {
  return (outgoing: HttpClientRequest.HttpClientRequest) => {
    const body = outgoing.body
    if (body._tag !== "Uint8Array") {
      return Effect.fail(new Error("opencode-tinfoil: unexpected inference body format"))
    }
    return Effect.tryPromise({
      try: async (signal) => {
        const headers = new Headers(outgoing.headers)
        // EHBP rewrites the request body. Let the secure transport frame the
        // encrypted bytes rather than forwarding the plaintext framing.
        headers.delete("content-length")
        headers.delete("transfer-encoding")
        const response = await client.fetch(outgoing.url, {
          method: outgoing.method,
          headers,
          body: body.body,
          signal,
        })
        return HttpClientResponse.fromWeb(outgoing, response)
      },
      catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
    })
  }
}

// An HTTP middleware is attached to the model's API transport itself: the
// ordinary HTTP handler is deliberately never invoked, even if attestation
// fails. OpenCode 2.4 keeps the transport under `api` (earlier 2.0.x builds
// called it `route`); a model without `api` fails to resolve in 2.4.
export const model = (modelID: string, settings: Settings): LanguageModel => {
  const { tinfoil, ...connection } = settings
  if (!tinfoil || typeof tinfoil !== "object" || Array.isArray(tinfoil)) {
    throw new Error("opencode-tinfoil: missing verified transport settings")
  }
  const baseURL = tinfoil.baseURL ?? connection.baseURL
  if (typeof connection.baseURL !== "string" || baseURL !== connection.baseURL) {
    throw new Error("opencode-tinfoil: transport and provider baseURL must match")
  }
  const transportMode = tinfoil.transport ?? "ehbp"
  if (transportMode !== "ehbp" && transportMode !== "tls") {
    throw new Error("opencode-tinfoil: invalid transport")
  }
  const client = new SecureClient({ ...tinfoil, baseURL, transport: transportMode })
  const base = OpenAICompatible.model(modelID, connection)
  const api = Api.record(base.api)
  const transport = api.transport
  // `with` spreads its patch over the API, so it replaces the transport while
  // keeping the protocol, path and connection. Its public patch type does not
  // name `transport`, hence the cast.
  const secured = api.with({
    transport: {
      ...transport,
      execute: (prepared: Parameters<typeof transport.execute>[0], ...rest: DropFirst<Parameters<typeof transport.execute>>) =>
        transport.execute({ ...prepared, middleware: verifiedMiddleware(client) }, ...rest),
    },
  } as Parameters<typeof api.with>[0])
  return LanguageModel.update(base, { api: secured })
}
