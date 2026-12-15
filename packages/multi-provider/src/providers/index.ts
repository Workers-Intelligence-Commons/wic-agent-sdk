// The providers this package describes.

import type { Provider } from '../types.ts'
import { anthropic } from './anthropic.ts'
import { google } from './google.ts'
import { openai } from './openai.ts'
import { opencodeGo } from './opencode-go.ts'
import { openrouter } from './openrouter.ts'
import { xai } from './xai.ts'

export { anthropic, google, openai, opencodeGo, openrouter, xai }
export { genericProvider, type GenericProviderOptions } from './generic.ts'

export const PROVIDERS: readonly Provider[] = [
  openai,
  anthropic,
  google,
  xai,
  opencodeGo,
  openrouter,
]
