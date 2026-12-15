// What a credential reaches, asked of the provider: one light call to check it, and the list of the
// models it can use. Neither signs in, refreshes or keeps anything.

import { REASONING_LEVELS, type ReasoningLevel } from '@workers-intelligence-commons/harness'
import { Data, Effect } from 'effect'

import { errorOf, openWay, placeCredential, readCredential } from './model.ts'
import { isRetryableStatus } from './status.ts'
import type { ConditionId, CredentialSource, ModelInfo, Provider } from './types.ts'

/** The provider refused the credential: it is wrong, expired or lacks a right. */
export class CredentialRefused extends Data.TaggedError('CredentialRefused')<{
  status: number
  message: string
  code?: string
}> {}

/** The provider could not answer, or answered something else than the list. */
export class ProviderFailed extends Data.TaggedError('ProviderFailed')<{
  message: string
  retryable: boolean
  status?: number
}> {}

/** The way does not exist, or its condition is not declared met; nothing was sent. */
export class WayRefused extends Data.TaggedError('WayRefused')<{
  way: string
  condition?: ConditionId
}> {}

/** The provider has no address for this question. */
export class NotOffered extends Data.TaggedError('NotOffered')<{ provider: string }> {}

export type CatalogFailure = CredentialRefused | ProviderFailed | WayRefused | NotOffered

export type CatalogOptions = {
  provider: Provider
  way: string
  credential: CredentialSource
  fetch: typeof fetch
  conditionsMet?: readonly ConditionId[]
}

/** A `GET` with the way's credential, and its body read as JSON. */
function get(options: CatalogOptions, url: string): Effect.Effect<unknown, CatalogFailure> {
  const { provider } = options
  return Effect.gen(function* () {
    const way = openWay(provider, options.way, options.conditionsMet)
    if ('_tag' in way) {
      return yield* new WayRefused({
        way: options.way,
        ...(way._tag === 'WayClosed' ? { condition: way.condition } : {}),
      })
    }
    const credential =
      way.credential.type === 'none'
        ? undefined
        : yield* Effect.tryPromise({
            try: () => readCredential(options.credential, provider.id, way.id),
            catch: (cause) =>
              new ProviderFailed({ message: `No credential: ${String(cause)}`, retryable: false }),
          })
    const placed = placeCredential(url, way, credential)
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        options.fetch(placed.url, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            ...provider.headers,
            ...way.headers,
            ...placed.headers,
          },
          signal,
        }),
      catch: (cause) =>
        new ProviderFailed({
          message: `${provider.name} unreachable: ${String(cause)}`,
          retryable: true,
        }),
    })
    const text = yield* Effect.promise(() => response.text().catch(() => ''))
    if (response.status === 401 || response.status === 403) {
      const { message, code } = errorOf(text)
      return yield* new CredentialRefused({
        status: response.status,
        message: message ?? (text || 'refused'),
        ...(code ? { code } : {}),
      })
    }
    if (!response.ok) {
      return yield* new ProviderFailed({
        message: errorOf(text).message ?? (text || response.statusText),
        retryable: isRetryableStatus(response.status),
        status: response.status,
      })
    }
    return yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: () => new ProviderFailed({ message: 'The answer is not JSON.', retryable: false }),
    })
  })
}

/** Passes when the provider accepts the credential, with one light call. */
export function checkCredential(options: CatalogOptions): Effect.Effect<void, CatalogFailure> {
  const url = options.provider.check ?? options.provider.modelList?.url
  if (!url) return Effect.fail(new NotOffered({ provider: options.provider.id }))
  return Effect.asVoid(get(options, url))
}

/**
 * The models the credential reaches. A model the provider's description knows keeps what the
 * description says, and the listing fills what it leaves out.
 */
export function listModels(options: CatalogOptions): Effect.Effect<ModelInfo[], CatalogFailure> {
  const { provider } = options
  const list = provider.modelList
  if (!list) return Effect.fail(new NotOffered({ provider: provider.id }))
  return get(options, list.url).pipe(
    Effect.flatMap((body) =>
      Effect.try({
        try: () => list.read(body, provider),
        catch: (cause) =>
          new ProviderFailed({
            message: `The model list is unreadable: ${String(cause)}`,
            retryable: false,
          }),
      }),
    ),
    Effect.map((listed) =>
      listed.map((model) => {
        const known = provider.models.find((m) => m.id === model.id)
        return known ? { ...model, ...known } : model
      }),
    ),
  )
}

/** The levels of a list of effort names, `none` as `off`, in the harness's order. */
export function levelsOf(efforts: readonly unknown[] | undefined): ReasoningLevel[] {
  const names = new Set((efforts ?? []).map((e) => (e === 'none' ? 'off' : e)))
  return REASONING_LEVELS.filter((l) => names.has(l))
}

const asArray = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((v) => typeof v === 'object' && v !== null) : []

const num = (value: unknown): number | undefined =>
  typeof value === 'number'
    ? value
    : typeof value === 'string' && value !== ''
      ? Number(value)
      : undefined

/** A list in the shape OpenAI gives: `{ data: [{ id }] }`, every model speaking `api`. */
export const readIdList =
  (api: ModelInfo['api']) =>
  (body: unknown): ModelInfo[] =>
    asArray((body as { data?: unknown }).data).flatMap((m) =>
      typeof m.id === 'string' ? [{ id: m.id, api, reasoningLevels: [] }] : [],
    )

/** Anthropic's list: `{ data: [{ id, display_name, max_input_tokens, max_tokens }] }`. */
export const readAnthropicList = (body: unknown): ModelInfo[] =>
  asArray((body as { data?: unknown }).data).flatMap((m) => {
    if (typeof m.id !== 'string') return []
    const contextSize = num(m.max_input_tokens)
    const maxOutput = num(m.max_tokens)
    return [
      {
        id: m.id,
        ...(typeof m.display_name === 'string' ? { name: m.display_name } : {}),
        api: 'anthropic-messages' as const,
        ...(contextSize !== undefined ? { contextSize } : {}),
        ...(maxOutput !== undefined ? { maxOutput } : {}),
        reasoningLevels: [],
      },
    ]
  })

/** Gemini's list: `{ models: [{ name: 'models/…', inputTokenLimit, supportedGenerationMethods }] }`. */
export const readGeminiList = (body: unknown): ModelInfo[] =>
  asArray((body as { models?: unknown }).models).flatMap((m) => {
    const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : []
    if (typeof m.name !== 'string' || !methods.includes('generateContent')) return []
    const contextSize = num(m.inputTokenLimit)
    const maxOutput = num(m.outputTokenLimit)
    return [
      {
        id: m.name.replace(/^models\//, ''),
        ...(typeof m.displayName === 'string' ? { name: m.displayName } : {}),
        api: 'gemini' as const,
        ...(contextSize !== undefined ? { contextSize } : {}),
        ...(maxOutput !== undefined ? { maxOutput } : {}),
        reasoningLevels: [],
      },
    ]
  })
