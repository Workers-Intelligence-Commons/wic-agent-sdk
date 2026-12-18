// Every model API, by name.

import type { ApiName } from '../types.ts'
import { anthropicMessagesApi } from './anthropic-messages.ts'
import type { ModelApi } from './api.ts'
import { chatCompletionsApi } from './chat-completions.ts'
import { geminiApi } from './gemini.ts'
import { responsesApi } from './responses.ts'

export const API: Record<ApiName, ModelApi> = {
  'chat-completions': chatCompletionsApi,
  responses: responsesApi,
  'anthropic-messages': anthropicMessagesApi,
  gemini: geminiApi,
}
