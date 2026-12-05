// Model adapter for a service that speaks Open Responses, wic-serving first. The conversion lives in
// the harness codecs; this package only does the networking: the request, retries before the
// stream starts, reading the stream, and cancellation.

import {
  type ModelEvent,
  ModelFailed,
  type ModelPort,
  type ModelRequest,
  type ReasoningLevel,
} from '@workers-intelligence-commons/harness'
import {
  createOpenResponsesDecoder,
  createSseDecoder,
  type ModelUsage,
  type RequestOptions,
  toOpenResponsesRequest,
} from '@workers-intelligence-commons/harness/codecs'
import { Data, Effect, Schedule, Stream } from 'effect'

export type { ModelUsage } from '@workers-intelligence-commons/harness/codecs'

export type OpenResponsesModelOptions = {
  /** Base address of the API, for example `http://localhost:8000/v1`. */
  baseUrl: string
  model: string
  /**
   * Sends every request. The application gives it, and it adds the credentials: this adapter
   * never authenticates.
   */
  fetch: typeof fetch
  /** Tokens the model accepts in one request. */
  contextSize: number
  /** Levels the model accepts. */
  reasoningLevels: readonly ReasoningLevel[]
  /** Name written into opaque reasoning data, which goes back only to this provider. */
  provider?: string
  /** Summary setting, and the effort used when a request names no level. */
  reasoning?: RequestOptions['reasoning']
  maxOutputTokens?: number
  temperature?: number
  /** Retries of a request that fails before its stream starts; 3 by default. */
  retries?: number
  /** Wait before the first retry, doubled at each next one; 500 by default. */
  retryDelayMs?: number
  /** Tokens of each response, when the service reports them, given before its stream ends. */
  onUsage?: (usage: ModelUsage, request: ModelRequest) => void
}

/** HTTP statuses after which the same request may succeed later. */
export const isRetryableStatus = (status: number) =>
  status === 408 || status === 409 || status === 429 || status >= 500

/** A failure before the stream starts that a new attempt may cure. Never leaves this module. */
class Transient extends Data.TaggedError('Transient')<{ message: string }> {}

async function errorMessage(response: Response): Promise<string> {
  const body = await response.text().catch(() => '')
  let message = body || response.statusText || 'no detail'
  let code: string | undefined
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string; code?: string } }
    if (parsed.error?.message) message = parsed.error.message
    if (parsed.error?.code) code = parsed.error.code
  } catch {
    // A body that is not JSON keeps its text as the message.
  }
  return `${message} (HTTP ${response.status}${code ? `, ${code}` : ''})`
}

export function openResponsesModel(options: OpenResponsesModelOptions): ModelPort {
  const provider = options.provider ?? 'wic-serving'
  const url = `${options.baseUrl.replace(/\/+$/, '')}/responses`
  const retry = {
    schedule: Schedule.exponential(`${options.retryDelayMs ?? 500} millis`),
    times: options.retries ?? 3,
  }

  /** One attempt: the response body, or a failure marked transient or final. */
  const attempt = (body: string) =>
    Effect.tryPromise({
      try: (signal) =>
        options.fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
          body,
          signal,
        }),
      catch: (error) => new Transient({ message: `Model service unreachable: ${String(error)}` }),
    }).pipe(
      Effect.flatMap((response) =>
        response.ok && response.body
          ? Effect.succeed(response.body)
          : Effect.promise(() => errorMessage(response)).pipe(
              Effect.flatMap((message) =>
                Effect.fail(
                  isRetryableStatus(response.status)
                    ? new Transient({ message })
                    : new ModelFailed({ message }),
                ),
              ),
            ),
      ),
    )

  const connect = (request: ModelRequest) =>
    Effect.suspend(() => {
      const body = toOpenResponsesRequest(request, {
        model: options.model,
        provider,
        ...(options.reasoning ? { reasoning: options.reasoning } : {}),
        ...(options.maxOutputTokens !== undefined
          ? { maxOutputTokens: options.maxOutputTokens }
          : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      })
      if ('_tag' in body) {
        return Effect.fail(
          new ModelFailed({ message: `The service refuses the tool name "${body.name}".` }),
        )
      }
      return attempt(JSON.stringify(body)).pipe(
        Effect.retry({ ...retry, while: (error) => error._tag === 'Transient' }),
        Effect.mapError((error) =>
          error._tag === 'Transient' ? new ModelFailed({ message: error.message }) : error,
        ),
      )
    })

  /** The events of one response body. The decoders live as long as the stream of that response. */
  const events = (request: ModelRequest, body: ReadableStream<Uint8Array>) => {
    const sse = createSseDecoder()
    const decoder = createOpenResponsesDecoder({ provider })
    const decode = (text: string): Effect.Effect<ModelEvent[], ModelFailed> => {
      const out: ModelEvent[] = []
      for (const message of sse.push(text)) {
        if (decoder.finished) break
        if (message.data === '[DONE]') continue
        let event: unknown
        try {
          event = JSON.parse(message.data)
        } catch {
          return Effect.fail(
            new ModelFailed({ message: 'The model stream sent an unreadable event.' }),
          )
        }
        for (const chunk of decoder.push(event)) {
          if (chunk.type === 'failed') {
            const code = chunk.code ? ` (${chunk.code})` : ''
            return Effect.fail(new ModelFailed({ message: `${chunk.message}${code}` }))
          }
          if (chunk.type === 'done') {
            if (chunk.usage) options.onUsage?.(chunk.usage, request)
          } else out.push(chunk)
        }
      }
      return Effect.succeed(out)
    }
    return Stream.fromReadableStream({
      evaluate: () => body,
      onError: (error) => new ModelFailed({ message: `The model stream broke: ${String(error)}` }),
    }).pipe(
      Stream.decodeText,
      Stream.mapEffect(decode),
      // Whatever the service sends after its final event is not read.
      Stream.takeUntil(() => decoder.finished),
      Stream.flattenIterable,
      Stream.concat(
        Stream.suspend(() =>
          decoder.finished
            ? Stream.empty
            : Stream.fail(
                new ModelFailed({ message: 'The model stream stopped without a final response.' }),
              ),
        ),
      ),
    )
  }

  return {
    contextSize: options.contextSize,
    reasoningLevels: options.reasoningLevels,
    stream: (request) =>
      Stream.unwrap(Effect.map(connect(request), (body) => events(request, body))),
  }
}
