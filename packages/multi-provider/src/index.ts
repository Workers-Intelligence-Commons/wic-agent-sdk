// Model adapter for the providers it describes as data, through four model APIs each written once:
// Chat Completions, Responses, Anthropic Messages and Gemini.

export type * from './types.ts'
export type { MultiProviderModelOptions, ModelRefused } from './model.ts'
export { multiProviderModel, openWay, openWays } from './model.ts'
export type { CatalogFailure, CatalogOptions } from './catalog.ts'
export {
  checkCredential,
  CredentialRefused,
  listModels,
  NotOffered,
  ProviderFailed,
  WayRefused,
} from './catalog.ts'
export * from './providers/index.ts'
export type { Chunk, CutReason, Decoder, ModelApi, ToolNameRefused } from './apis/api.ts'
export { API } from './apis/index.ts'
export type { TranscriptEntry } from './transcript.ts'
export { toTranscript } from './transcript.ts'
export type { SseMessage } from './sse.ts'
export { createSseDecoder } from './sse.ts'
export { isRetryableStatus } from './status.ts'
