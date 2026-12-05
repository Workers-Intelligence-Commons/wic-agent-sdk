// Model adapter for a service that speaks Open Responses, wic-serving first. The conversion lives in
// the harness codecs; this package only does the networking: the request, retries before the
// stream starts, reading the stream, and cancellation.

import {
  ModelCutShort,
  type ModelEvent,
  ModelFailed,
  type ModelPort,
  type ModelRequest,
  type ReasoningLevel,
} from '@workers-intelligence-commons/harness'
import {
  createOpenResponsesDecoder,
  createSseDecoder,
  isRetryableStatus,
  type RequestOptions,
  toOpenResponsesRequest,
} from '@workers-intelligence-commons/harness/codecs'
import { Data, Effect, Schedule, Stream } from 'effect'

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
}

/**
 * Error codes a failed response may carry, after which the same request may succeed later. Other
 * codes describe the request itself.
 */
const RETRYABLE_CODES: ReadonlySet<string> = new Set(['server_error', 'rate_limit_exceeded'])

/** A failure before the stream starts that a new attempt may cure. Never leaves this module. */
class Transient extends Data.TaggedError('Transient')<{ failure: ModelFailed }> {}

/** The failure an error status stands for, with the message and code of its body when it has them. */
async function statusFailure(response: Response): Promise<ModelFailed> {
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
  return new ModelFailed({
    message,
    status: response.status,
    ...(code ? { code } : {}),
    retryable: isRetryableStatus(response.status),
  })
}

/** Why the service stopped a response early, as the harness names it. */
function cutShort(reason: string): ModelCutShort {
  const named =
    reason === 'max_output_tokens'
      ? 'output_limit'
      : reason === 'content_filter'
        ? 'content_filter'
        : 'other'
  return new ModelCutShort({ reason: named, message: `The response stopped early: ${reason}.` })
}

/** A failure of the stream itself, after it started. */
const streamFailed = (message: string, retryable: boolean) =>
  new ModelFailed({ message, retryable })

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
      catch: (error) =>
        new Transient({
          failure: new ModelFailed({
            message: `Model service unreachable: ${String(error)}`,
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
          new ModelFailed({
            message: `The service refuses the tool name "${body.name}".`,
            retryable: false,
          }),
        )
      }
      return attempt(JSON.stringify(body)).pipe(
        Effect.retry({ ...retry, while: (error) => error._tag === 'Transient' }),
        Effect.mapError((error) => (error._tag === 'Transient' ? error.failure : error)),
      )
    })

  /** The events of one response body. The decoders live as long as the stream of that response. */
  const events = (body: ReadableStream<Uint8Array>) => {
    const sse = createSseDecoder()
    const decoder = createOpenResponsesDecoder({ provider })
    /**
     * The events of a piece of the stream. A response cut short or failed fails without its parts,
     * but after its usage, which the tokens it spent still count.
     */
    const decode = (text: string): Stream.Stream<ModelEvent, ModelFailed | ModelCutShort> => {
      const out: ModelEvent[] = []
      for (const message of sse.push(text)) {
        if (decoder.finished) break
        if (message.data === '[DONE]') continue
        let event: unknown
        try {
          event = JSON.parse(message.data)
        } catch {
          return Stream.fail(streamFailed('The model stream sent an unreadable event.', false))
        }
        const chunks = decoder.push(event)
        const failed = chunks.find((c) => c.type === 'failed')
        if (failed) {
          const usage: ModelEvent[] = failed.usage ? [{ type: 'usage', usage: failed.usage }] : []
          return Stream.concat(
            Stream.fromIterable([...out, ...usage]),
            Stream.fail(
              new ModelFailed({
                message: failed.message,
                ...(failed.code ? { code: failed.code } : {}),
                retryable: failed.code !== null && RETRYABLE_CODES.has(failed.code),
              }),
            ),
          )
        }
        const done = chunks.find((c) => c.type === 'done')
        const usage: ModelEvent[] = done?.usage ? [{ type: 'usage', usage: done.usage }] : []
        if (done?.incomplete !== undefined) {
          return Stream.concat(
            Stream.fromIterable([...out, ...usage]),
            Stream.fail(cutShort(done.incomplete)),
          )
        }
        for (const chunk of chunks) {
          if (chunk.type !== 'done' && chunk.type !== 'failed') out.push(chunk)
        }
        out.push(...usage)
      }
      return Stream.fromIterable(out)
    }
    return Stream.fromReadableStream({
      evaluate: () => body,
      onError: (error) => streamFailed(`The model stream broke: ${String(error)}`, true),
    }).pipe(
      Stream.decodeText,
      Stream.map(decode),
      // Whatever the service sends after its final event is not read.
      Stream.takeUntil(() => decoder.finished),
      Stream.flatten(),
      Stream.concat(
        Stream.suspend(() =>
          decoder.finished
            ? Stream.empty
            : Stream.fail(streamFailed('The model stream stopped without a final response.', true)),
        ),
      ),
    )
  }

  return {
    contextSize: options.contextSize,
    reasoningLevels: options.reasoningLevels,
    stream: (request) => Stream.unwrap(Effect.map(connect(request), events)),
  }
}
