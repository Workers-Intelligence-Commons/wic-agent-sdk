// Model adapter for hosted providers, on the pi-ai library. The harness codecs give the transcript;
// this package turns it into pi-ai messages, and pi-ai's stream into model events.

import type {
  Api,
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
  type ModelEvent,
  ModelFailed,
  type ModelPort,
  type ModelRequest,
  type ReasoningLevel,
} from '@workers-intelligence-commons/harness'
import type { ModelUsage } from '@workers-intelligence-commons/harness/codecs'
import { Effect, Stream } from 'effect'

import { fromPiMessage, nativeToolLoading, toPiContext } from './context.ts'

export type { ModelUsage } from '@workers-intelligence-commons/harness/codecs'
export type { PiOpaque, Target } from './context.ts'
export { fromPiMessage, nativeToolLoading, opaqueProvider, toPiContext } from './context.ts'

/**
 * The API key handed to pi-ai, which refuses to send a request without one. It reaches `fetch` in
 * the provider's authentication header, and the application's `fetch` replaces it with the real
 * credential. It starts with `sk-` because pi-ai reads any other OpenAI key as a ChatGPT sign-in.
 */
export const CREDENTIAL_PLACEHOLDER = 'sk-placeholder-set-by-fetch'

/**
 * pi-ai APIs that cannot send their requests through the given `fetch`: they would authenticate
 * on their own, or not at all.
 */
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
   * Sends every request to the provider. The application gives it, and it adds the credentials in
   * place of `CREDENTIAL_PLACEHOLDER`: this adapter never authenticates.
   */
  fetch: typeof fetch
  /** Tokens the model accepts in one request; the model's context window by default. */
  contextSize?: number
  /** Level when a request carries none; a request's own level comes first. */
  reasoning?: ReasoningLevel
  request?: PiRequestOptions
  /** Tokens of each response, as pi-ai reports them, given before its stream ends. */
  onUsage?: (usage: ModelUsage, request: ModelRequest) => void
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
    const reasoning = piReasoning(model, request.reasoning ?? options.reasoning)
    const toEvents = (event: AssistantMessageEvent): Stream.Stream<ModelEvent, ModelFailed> => {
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
          const { input, output, cacheRead, cacheWrite } = event.message.usage
          options.onUsage?.({ input, output, cacheRead, cacheWrite }, request)
          const parts = fromPiMessage(event.message, model, request, native)
          return Stream.fromIterable(parts.map((part): ModelEvent => ({ type: 'part', part })))
        }
        case 'error':
          finished = true
          return Stream.fail(
            new ModelFailed({
              message:
                event.error.errorMessage ??
                (event.reason === 'aborted' ? 'Model request cancelled.' : 'Provider error.'),
            }),
          )
        default:
          return Stream.empty
      }
    }
    return Stream.unwrap(
      Effect.gen(function* () {
        if (APIS_WITHOUT_FETCH.has(model.api)) {
          return yield* new ModelFailed({
            message: `The pi-ai API ${model.api} cannot send its requests through the given fetch.`,
          })
        }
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
                apiKey: CREDENTIAL_PLACEHOLDER,
                fetch: options.fetch,
                signal: controller.signal,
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
