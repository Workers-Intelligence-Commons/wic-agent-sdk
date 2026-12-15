// A provider the application describes: a model server at an address that speaks Chat Completions
// or Responses, such as a model a person runs on their own machine.

import { readIdList } from '../catalog.ts'
import type { CredentialPlacement, ModelInfo, Provider } from '../types.ts'

export type GenericProviderOptions = {
  id: string
  name: string
  /** The API's base address, for example `http://localhost:8080/v1`. */
  baseUrl: string
  api: 'chat-completions' | 'responses'
  /** Where its key goes; none by default, for a server that asks for none. */
  credential?: CredentialPlacement
  headers?: Record<string, string>
  /** The models it serves, when the application knows them; its `/models` list finds the others. */
  models?: readonly ModelInfo[]
}

/** A provider with one way, `default`, whose description the application gives. */
export function genericProvider(options: GenericProviderOptions): Provider {
  const base = options.baseUrl.replace(/\/+$/, '')
  return {
    id: options.id,
    name: options.name,
    endpoints: { [options.api]: base },
    ...(options.headers ? { headers: options.headers } : {}),
    ways: [
      { id: 'default', name: options.name, credential: options.credential ?? { type: 'none' } },
    ],
    models: options.models ?? [],
    modelList: { url: `${base}/models`, read: readIdList(options.api) },
  }
}
