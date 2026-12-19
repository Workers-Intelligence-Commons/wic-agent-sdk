// The model port of one model of a provider, reached one way: it reads the credential at each
// call, puts it where the way says, sends the request through the application's `fetch`, retries
// before the stream starts, and turns the stream into model events with the model's API.

import {
  ModelCutShort,
  type ModelEvent,
  ModelFailed,
  type ModelPort,
  type ModelRequest,
  type ReasoningLevel,
} from '@workers-intelligence-commons/harness'
import { Data, Effect, Schedule, Stream } from 'effect'

import type { Chunk, ModelApi } from './apis/api.ts'
import { API } from './apis/index.ts'
import { createSseDecoder } from './sse.ts'
import { isRetryableStatus } from './status.ts'
import type {
  CallContext,
  ConditionId,
  Credential,
  CredentialSource,
  ModelInfo,
  Provider,
  Way,
} from './types.ts'

/** Why a model port could not be made; nothing was sent. */
export type ModelRefused =
  | { readonly _tag: 'UnknownWay'; readonly way: string }
  | { readonly _tag: 'UnknownModel'; readonly model: string }
  | { readonly _tag: 'WayClosed'; readonly way: string; readonly condition: ConditionId }
  | { readonly _tag: 'NoEndpoint'; readonly api: string }
  | { readonly _tag: 'NoContextSize'; readonly model: string }

/** The way of a provider, if it exists and the application opened its condition. */
export function openWay(
  provider: Provider,
  way: string,
  conditionsMet: readonly ConditionId[] = [],
): Way | Extract<ModelRefused, { _tag: 'UnknownWay' | 'WayClosed' }> {
  const found = provider.ways.find((w) => w.id === way)
  if (!found) return { _tag: 'UnknownWay', way }
  if (found.condition && !conditionsMet.includes(found.condition.id)) {
    return { _tag: 'WayClosed', way, condition: found.condition.id }
  }
  return found
}

/** The ways of a provider the application may use, given the conditions it declares it meets. */
export const openWays = (provider: Provider, conditionsMet: readonly ConditionId[] = []) =>
  provider.ways.filter((w) => !w.condition || conditionsMet.includes(w.condition.id))

export type MultiProviderModelOptions = {
  provider: Provider
  /** The identifier of one of the provider's ways. */
  way: string
  /** A model the provider describes, by identifier, or one the application describes. */
  model: string | ModelInfo
  /** The credential of the way, read at each call. Not called for a way that takes none. */
  credential: CredentialSource
  /** Sends every request; it may go through another machine. */
  fetch: typeof fetch
  /** The context of a call; by default, the conversation of the request. */
  context?: (request: ModelRequest) => CallContext
  /** The conditions the application meets, which open the ways that carry them. */
  conditionsMet?: readonly ConditionId[]
  /** Replaces the model's context size, or gives one a listing did not. */
  contextSize?: number
  /** Level when a request carries none. */
  reasoning?: ReasoningLevel
  maxOutputTokens?: number
  temperature?: number
  /** Retries of a request that fails before its stream starts; the way's number by default. */
  retries?: number
  /** Wait before the first retry, doubled at each next one; 500 by default. */
  retryDelayMs?: number
}

/** A failure before the stream starts that a new attempt may cure. Never leaves this module. */
class Transient extends Data.TaggedError('Transient')<{ failure: ModelFailed }> {}

/** The message and code of an error body, whichever of the APIs' shapes it has. */
export function errorOf(body: string): { message?: string; code?: string } {
  try {
    const parsed = JSON.parse(body) as {
      error?: {
        message?: string
        code?: string | number
        type?: string
        status?: string
        details?: { error_code?: string }
      }
      detail?: unknown
    }
    const e = parsed.error
    const code =
      e?.details?.error_code ??
      (typeof e?.code === 'string' ? e.code : undefined) ??
      e?.status ??
      e?.type
    // Mistral lists what is wrong with a request in `detail`: the whole body then says it.
    const message = e?.message ?? (typeof parsed.detail === 'string' ? parsed.detail : undefined)
    return { ...(message ? { message } : {}), ...(code ? { code } : {}) }
  } catch {
    return {}
  }
}

/** The failure an error status stands for, with the message and code of its body. */
export async function statusFailure(response: Response): Promise<ModelFailed> {
  const body = await response.text().catch(() => '')
  const { message, code } = errorOf(body)
  return new ModelFailed({
    message: message ?? (body || response.statusText || 'no detail'),
    status: response.status,
    ...(code ? { code } : {}),
    retryable: isRetryableStatus(response.status),
  })
}

/** Reads the credential of a way, as a credential whatever form the application gave. */
export async function readCredential(
  source: CredentialSource,
  provider: string,
  way: string,
): Promise<Credential> {
  const given = await source({ provider, way })
  return typeof given === 'string' ? { secret: given } : given
}

/** The address and headers of a request, with the credential where the way puts it. */
export function placeCredential(
  url: string,
  way: Way,
  credential: Credential | undefined,
): { url: string; headers: Record<string, string> } {
  const headers: Record<string, string> = { ...credential?.headers }
  const placement = way.credential
  if (!credential || placement.type === 'none') return { url, headers }
  switch (placement.type) {
    case 'bearer':
      headers.authorization = `Bearer ${credential.secret}`
      return { url, headers }
    case 'header':
      headers[placement.name.toLowerCase()] = `${placement.prefix ?? ''}${credential.secret}`
      return { url, headers }
    case 'query': {
      const parsed = new URL(url)
      parsed.searchParams.set(placement.name, credential.secret)
      return { url: parsed.toString(), headers }
    }
  }
}

/** A request this package refuses to send. */
const refuse = (message: string) => Effect.fail(new ModelFailed({ message, retryable: false }))

/**
 * Turns chunks into events. A response cut short or failed fails without its parts, but after
 * its usage, which the tokens it spent still count.
 */
const settle = (chunks: Chunk[]): Stream.Stream<ModelEvent, ModelFailed | ModelCutShort> => {
  const out: ModelEvent[] = []
  for (const chunk of chunks) {
    if (chunk.type === 'failed') {
      return Stream.concat(
        Stream.fromIterable([
          ...out,
          ...(chunk.usage ? [{ type: 'usage' as const, usage: chunk.usage }] : []),
        ]),
        Stream.fail(
          new ModelFailed({
            message: chunk.message,
            retryable: chunk.retryable,
            ...(chunk.code ? { code: chunk.code } : {}),
          }),
        ),
      )
    }
    if (chunk.type === 'done') {
      const usage: ModelEvent[] = chunk.usage ? [{ type: 'usage', usage: chunk.usage }] : []
      if (chunk.cut) {
        // The parts already gathered are dropped: none of a cut response reaches the harness.
        return Stream.concat(
          Stream.fromIterable([...out.filter((e) => e.type !== 'part'), ...usage]),
          Stream.fail(
            new ModelCutShort({
              reason: chunk.cut,
              message: `The response stopped early: ${chunk.incomplete ?? chunk.cut}.`,
            }),
          ),
        )
      }
      out.push(...usage)
    } else out.push(chunk)
  }
  return Stream.fromIterable(out)
}

/** The key under which a response's opaque reasoning is written, and read back. */
export const opaqueKey = (provider: Provider, model: ModelInfo) =>
  `${provider.id}:${model.api}:${model.id}`

export function multiProviderModel(options: MultiProviderModelOptions): ModelPort | ModelRefused {
  const { provider } = options
  const way = openWay(provider, options.way, options.conditionsMet)
  if ('_tag' in way) return way
  const model =
    typeof options.model === 'string'
      ? provider.models.find((m) => m.id === options.model)
      : options.model
  if (!model) return { _tag: 'UnknownModel', model: String(options.model) }
  const base = provider.endpoints[model.api]
  if (!base) return { _tag: 'NoEndpoint', api: model.api }
  const contextSize = options.contextSize ?? model.contextSize
  if (contextSize === undefined) return { _tag: 'NoContextSize', model: model.id }
  const api: ModelApi = API[model.api]
  const key = opaqueKey(provider, model)
  const compat = model.compat ?? {}
  const retry = {
    schedule: Schedule.exponential(`${options.retryDelayMs ?? 500} millis`),
    times: options.retries ?? way.retries ?? 3,
  }

  /** One attempt: the response body, or a failure marked transient or final. */
  const attempt = (url: string, headers: Record<string, string>, body: string) =>
    Effect.tryPromise({
      try: (signal) => options.fetch(url, { method: 'POST', headers, body, signal }),
      catch: (error) =>
        new Transient({
          failure: new ModelFailed({
            message: `${provider.name} unreachable: ${String(error)}`,
            retryable: true,
          }),
        }),
    }).pipe(
      Effect.flatMap((response) =>
        response.ok && response.body
          ? Effect.succeed(response.body)
          : Effect.promise(() => statusFailure(response)).pipe(
              Effect.flatMap((failure) =>
                Effect.fail(failure.retryable ? new Transient({ failure }) : failure),
              ),
            ),
      ),
    )

  const connect = (request: ModelRequest) =>
    Effect.gen(function* () {
      const encoded = api.encode(request, {
        model,
        opaqueKey: key,
        compat,
        ...(options.reasoning ? { reasoning: options.reasoning } : {}),
        ...(options.maxOutputTokens !== undefined
          ? { maxOutputTokens: options.maxOutputTokens }
          : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      })
      if ('_tag' in encoded) {
        return yield* refuse(`${provider.name} refuses the tool name "${String(encoded.name)}".`)
      }
      const context = options.context?.(request) ?? { conversationId: request.conversationId }
      const hooked = way.hook?.({ context, body: encoded, model }) ?? {}
      if ('refused' in hooked) return yield* refuse(hooked.refused)
      const credential =
        way.credential.type === 'none'
          ? undefined
          : yield* Effect.tryPromise({
              try: () => readCredential(options.credential, provider.id, way.id),
              catch: (cause) =>
                new ModelFailed({
                  message: `No credential for ${provider.name}: ${String(cause)}`,
                  retryable: false,
                }),
            })
      const placed = placeCredential(`${base}${api.path(model.id)}`, way, credential)
      const headers = {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        ...provider.headers,
        ...way.headers,
        ...hooked.headers,
        ...placed.headers,
      }
      const body = JSON.stringify(hooked.body ?? encoded)
      return yield* attempt(placed.url, headers, body).pipe(
        Effect.retry({ ...retry, while: (error) => error._tag === 'Transient' }),
        Effect.mapError((error) => (error._tag === 'Transient' ? error.failure : error)),
      )
    })

  /** The events of one response body. The decoders live as long as the stream of that response. */
  const events = (body: ReadableStream<Uint8Array>) => {
    const sse = createSseDecoder()
    const decoder = api.decoder({ opaqueKey: key, compat })
    const decode = (text: string) => {
      const chunks: Chunk[] = []
      for (const message of sse.push(text)) {
        if (decoder.finished) break
        let data: unknown = message.data
        if (message.data !== '[DONE]') {
          try {
            data = JSON.parse(message.data)
          } catch {
            return Stream.fail(
              new ModelFailed({
                message: 'The model stream sent an unreadable event.',
                retryable: false,
              }),
            )
          }
        }
        chunks.push(...decoder.push({ ...(message.event ? { event: message.event } : {}), data }))
      }
      return settle(chunks)
    }
    return Stream.fromReadableStream({
      evaluate: () => body,
      onError: (error) =>
        new ModelFailed({ message: `The model stream broke: ${String(error)}`, retryable: true }),
    }).pipe(
      Stream.decodeText,
      Stream.map(decode),
      // Whatever the provider sends after its final event is not read.
      Stream.takeUntil(() => decoder.finished),
      Stream.flatten(),
      Stream.concat(
        Stream.suspend(() => {
          const last = decoder.finished ? [] : decoder.end()
          return decoder.finished
            ? settle(last)
            : Stream.fail(
                new ModelFailed({
                  message: 'The model stream stopped without a final response.',
                  retryable: true,
                }),
              )
        }),
      ),
    )
  }

  return {
    contextSize,
    reasoningLevels: model.reasoningLevels,
    stream: (request) => Stream.unwrap(Effect.map(connect(request), events)),
  }
}
