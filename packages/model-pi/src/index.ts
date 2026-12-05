// Model adapter for hosted providers, on the pi-ai library. The harness codecs give the transcript;
// this package turns it into pi-ai messages, and pi-ai's stream into model events.

import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Model,
  Provider,
  SimpleStreamOptions,
  ThinkingLevel,
} from '@earendil-works/pi-ai'
import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  normalizeContext,
} from '@earendil-works/pi-ai'
import {
  AdapterCrashed,
  ModelCutShort,
  type ModelEvent,
  ModelFailed,
  type ModelPort,
  type ModelRequest,
  type ModelUsage,
  type ReasoningLevel,
} from '@workers-intelligence-commons/harness'
import { isRetryableStatus } from '@workers-intelligence-commons/harness/codecs'
import { Effect, Stream } from 'effect'

import { fromPiMessage, nativeToolLoading, toPiContext } from './context.ts'
export type { PiOpaque, Target } from './context.ts'
export { fromPiMessage, nativeToolLoading, opaqueProvider, toPiContext } from './context.ts'

/** pi-ai APIs that cannot send their requests through a `fetch` the application gives. */
const APIS_WITHOUT_FETCH: ReadonlySet<string> = new Set([
  'google-generative-ai',
  'google-vertex',
  'bedrock-converse-stream',
  'openai-codex-responses',
])

/** pi-ai request options the application may set; authentication and transport stay out. */
export type PiRequestOptions = Omit<
  SimpleStreamOptions,
  | 'apiKey'
  | 'fetch'
  | 'env'
  | 'headers'
  | 'signal'
  | 'reasoning'
  | 'transport'
  | 'deferred'
  | 'onPayload'
  | 'onResponse'
  | 'onProviderStreamEvent'
>

export type PiModelOptions = {
  /** The pi-ai provider that owns the model, for example `anthropicProvider()`. */
  provider: Pick<Provider, 'streamSimple'>
  /** The pi-ai model, for example one of `anthropicProvider().getModels()`. */
  model: Model<Api>
  /**
   * The credential for a provider, read at the moment of each call and handed to pi-ai: an API
   * key, or a subscription token such as an Anthropic OAuth token, which pi-ai recognizes. The
   * application signs in, keeps and refreshes it; this adapter only passes it on.
   */
  credential: (provider: string) => string | Promise<string>
  /**
   * Sends every request to the provider, in place of the global `fetch`. The APIs that cannot use
   * it (Google, Vertex, Bedrock, OpenAI Codex) are refused when it is given.
   */
  fetch?: typeof fetch
  /** Tokens the model accepts in one request; the model's context window by default. */
  contextSize?: number
  /** Level when a request carries none; a request's own level comes first. */
  reasoning?: ReasoningLevel
  request?: PiRequestOptions
}

/**
 * Stop reasons, as providers name them and pi-ai passes them on, that mean a content filter or
 * a refusal stopped the response.
 */
const FILTERED: ReadonlySet<string> = new Set([
  'content_filter',
  'refusal',
  'sensitive',
  'SAFETY',
  'RECITATION',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
])

const usageOf = (message: AssistantMessage): ModelEvent => {
  const { input, output, cacheRead, cacheWrite } = message.usage
  const usage: ModelUsage = { input, output, cacheRead, cacheWrite }
  return { type: 'usage', usage }
}

/**
 * The level pi-ai sends for this model: the nearest one it supports, none for `off` or for a model
 * that does not reason.
 */
export function piReasoning(
  model: Model<Api>,
  level: ReasoningLevel | undefined,
): ThinkingLevel | undefined {
  if (!level || level === 'off' || !model.reasoning) return undefined
  const clamped = clampThinkingLevel(model, level)
  return clamped === 'off' ? undefined : clamped
}

export function piModel(options: PiModelOptions): ModelPort {
  const { model } = options
  const native = nativeToolLoading(model)

  const events = (request: ModelRequest) => {
    let finished = false
    /** HTTP status of the provider's answer, once it came. */
    let status: number | undefined
    const reasoning = piReasoning(model, request.reasoning ?? options.reasoning)
    const toEvents = (
      event: AssistantMessageEvent,
    ): Stream.Stream<ModelEvent, ModelFailed | ModelCutShort> => {
      switch (event.type) {
        case 'text_delta':
          return event.delta === ''
            ? Stream.empty
            : Stream.succeed({ type: 'text_delta', text: event.delta })
        case 'thinking_delta':
          return event.delta === ''
            ? Stream.empty
            : Stream.succeed({ type: 'reasoning_delta', text: event.delta })
        case 'done': {
          finished = true
          const usage = Stream.succeed(usageOf(event.message))
          // A response cut at the output limit keeps none of its parts, so no truncated call
          // reaches the harness.
          if (event.reason === 'length') {
            return Stream.concat(
              usage,
              Stream.fail(
                new ModelCutShort({
                  reason: 'output_limit',
                  message: 'The response reached the output token limit.',
                }),
              ),
            )
          }
          const parts = fromPiMessage(event.message, model, request, native)
          return Stream.concat(
            Stream.fromIterable(parts.map((part): ModelEvent => ({ type: 'part', part }))),
            usage,
          )
        }
        case 'error': {
          finished = true
          const { errorMessage, rawStopReason } = event.error
          const usage = Stream.succeed(usageOf(event.error))
          if (rawStopReason !== undefined && FILTERED.has(rawStopReason)) {
            return Stream.concat(
              usage,
              Stream.fail(
                new ModelCutShort({
                  reason: 'content_filter',
                  message: errorMessage ?? `The provider stopped with: ${rawStopReason}.`,
                }),
              ),
            )
          }
          const message =
            errorMessage ??
            (event.reason === 'aborted' ? 'Model request cancelled.' : 'Provider error.')
          // Only a status says the same request may succeed later: pi-ai names no other cause.
          const failed = status !== undefined && status >= 400 ? status : undefined
          const retryable =
            event.reason !== 'aborted' && failed !== undefined && isRetryableStatus(failed)
          return Stream.concat(
            usage,
            Stream.fail(
              new ModelFailed({
                message,
                retryable,
                ...(failed !== undefined ? { status: failed } : {}),
              }),
            ),
          )
        }
        default:
          return Stream.empty
      }
    }
    return Stream.unwrap(
      Effect.gen(function* () {
        if (options.fetch && APIS_WITHOUT_FETCH.has(model.api)) {
          return yield* new ModelFailed({
            message: `The pi-ai API ${model.api} cannot send its requests through the given fetch.`,
            retryable: false,
          })
        }
        const apiKey = yield* Effect.tryPromise({
          try: async () => options.credential(model.provider),
          catch: (cause) =>
            new ModelFailed({
              message: `No credential for ${model.provider}: ${String(cause)}`,
              retryable: false,
            }),
        })
        const controller = new AbortController()
        yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()))
        const source = yield* Effect.try({
          try: () =>
            options.provider.streamSimple(
              model,
              normalizeContext(toPiContext(request, model, native)),
              {
                ...options.request,
                // The conversation is the unit whose prefix the provider can cache.
                sessionId: request.conversationId,
                apiKey,
                ...(options.fetch ? { fetch: options.fetch } : {}),
                signal: controller.signal,
                onResponse: (response) => {
                  status = response.status
                },
                ...(reasoning ? { reasoning } : {}),
              },
            ),
          catch: (cause) => new AdapterCrashed({ port: 'model', cause }),
        })
        return Stream.fromAsyncIterable(
          source,
          (cause) => new AdapterCrashed({ port: 'model', cause }),
        ).pipe(
          Stream.flatMap(toEvents),
          Stream.concat(
            Stream.suspend(() =>
              finished
                ? Stream.empty
                : Stream.fail(
                    new ModelFailed({
                      message: 'The model stream stopped without a final response.',
                      retryable: true,
                    }),
                  ),
            ),
          ),
        )
      }),
    )
  }

  return {
    contextSize: options.contextSize ?? model.contextWindow,
    reasoningLevels: getSupportedThinkingLevels(model),
    stream: events,
  }
}
