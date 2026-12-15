// Google's Gemini API, through its own `generateContent` API, with an API key. Google's pilot that
// lets the AI plan of a person pay in other applications names the applications it admits, so it
// stays out: an admitted application describes that way itself.

import type { ReasoningLevel } from '@workers-intelligence-commons/harness'

import { readGeminiList } from '../catalog.ts'
import type { ModelInfo, Provider } from '../types.ts'

const BASE = 'https://generativelanguage.googleapis.com/v1beta'

const model = (
  id: string,
  name: string,
  reasoningLevels: ReasoningLevel[],
  input: number,
  cacheRead: number,
  output: number,
): ModelInfo => ({
  id,
  name,
  api: 'gemini',
  contextSize: 1_048_576,
  maxOutput: 65_536,
  reasoningLevels,
  // Gemini caches implicitly and charges nothing more for writing to its cache, until
  // 2027-01-12, when writes to the cache of Gemini 4 models cost 1.25 times the input price
  // (https://aistudio.google.com/docs/caching, read 2026-12-14).
  prices: { input, output, cacheRead, cacheWrite: input },
})

export const google: Provider = {
  id: 'google',
  name: 'Google Gemini',
  endpoints: { gemini: BASE },
  ways: [
    {
      id: 'api-key',
      name: 'API key',
      // The documented examples pass the key as the `key` query parameter.
      credential: { type: 'query', name: 'key' },
      terms: {
        url: 'https://aistudio.google.com/docs/terms',
        read: '2026-12-14',
        quote:
          'Use of Google AI Studio and Gemini API is for developers building with Google AI models for professional or business purposes, not for consumer use.',
      },
    },
  ],
  pricing: { url: 'https://aistudio.google.com/docs/pricing', read: '2026-12-14' },
  // Context sizes and thinking levels: https://aistudio.google.com/docs/models and
  // https://aistudio.google.com/docs/thinking, read 2026-12-14. Gemini 4 models always think.
  models: [
    model('gemini-4-carbon', 'Gemini 4 Carbon', ['low', 'medium', 'high'], 4, 0.2, 20),
    model('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 3, 0.15, 15),
    model(
      'gemini-4-hydrogen',
      'Gemini 4 Hydrogen',
      ['low', 'medium', 'high', 'xhigh'],
      1.5,
      0.075,
      7.5,
    ),
  ],
  modelList: { url: `${BASE}/models?pageSize=1000`, read: readGeminiList },
  check: `${BASE}/models?pageSize=1`,
}
