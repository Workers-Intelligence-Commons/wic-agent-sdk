// Anthropic, through the Messages API, with an API key or with linked billing, where a customer's
// Claude organization pays for the requests made on their behalf.

import type { ReasoningLevel } from '@workers-intelligence-commons/harness'

import { readAnthropicList } from '../catalog.ts'
import type { ModelInfo, Provider } from '../types.ts'

const BASE = 'https://api.anthropic.com/v1'

const EFFORTS: ReasoningLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']

const model = (
  id: string,
  name: string,
  reasoningLevels: ReasoningLevel[],
  prices: { input: number; cacheWrite: number; cacheRead: number; output: number },
): ModelInfo => ({
  id,
  name,
  api: 'anthropic-messages',
  contextSize: 1_000_000,
  maxOutput: 128_000,
  reasoningLevels,
  prices,
})

export const anthropic: Provider = {
  id: 'anthropic',
  name: 'Anthropic',
  endpoints: { 'anthropic-messages': BASE },
  // The version in the examples of https://platform.claude.com/docs/en/build-with-claude/streaming,
  // read 2026-12-14.
  headers: { 'anthropic-version': '2026-10-21' },
  ways: [
    {
      id: 'api-key',
      name: 'API key',
      credential: { type: 'header', name: 'x-api-key' },
      terms: {
        url: 'https://www.anthropic.com/legal/commercial-terms',
        read: '2026-12-14',
        quote:
          'Anthropic gives Customer permission to use the Services, including to power products',
      },
    },
    {
      // The application registers its own OAuth app in the Claude Console, links each customer,
      // and gives as the credential the access token its back end obtains, or the customer's own
      // OAuth access token. The call context names the customer's user profile in `userProfileId`.
      id: 'linked-billing',
      name: 'Linked billing',
      credential: { type: 'bearer' },
      terms: {
        url: 'https://platform.claude.com/docs/en/manage-claude/oauth-apps/linked-billing',
        read: '2026-12-14',
        quote:
          'The customer pays when the body’s `billing_policy` field sets `bill_to` to `user_profile`.',
      },
      headers: { 'anthropic-beta': 'user-profiles-billing-2026-10-01' },
      hook: ({ context, body }) => {
        const profile = context.userProfileId
        if (!profile) {
          return { refused: 'Linked billing needs the user profile to bill, as userProfileId.' }
        }
        return {
          headers: { 'anthropic-user-profile-id': profile },
          body: { ...body, billing_policy: { type: 'billing_policy', bill_to: 'user_profile' } },
        }
      },
    },
  ],
  pricing: { url: 'https://platform.claude.com/docs/en/about-claude/pricing', read: '2026-12-14' },
  // Context sizes, output limits and efforts: https://platform.claude.com/docs/en/about-claude/models/overview
  // and https://platform.claude.com/docs/en/build-with-claude/effort, read 2026-12-14. The cache
  // write price is the 5-minute one, the duration requests ask for. Opus 5.5, Fable 5.2 and Sonnet
  // 5.5 refuse to turn thinking off; Haiku 5.5 accepts it.
  models: [
    model('claude-fable-5-2', 'Claude Fable 5.2', EFFORTS, {
      input: 8,
      cacheWrite: 10,
      cacheRead: 0.2,
      output: 40,
    }),
    model('claude-opus-5-5', 'Claude Opus 5.5', EFFORTS, {
      input: 4,
      cacheWrite: 5,
      cacheRead: 0.2,
      output: 20,
    }),
    model('claude-sonnet-5-5', 'Claude Sonnet 5.5', EFFORTS, {
      input: 2,
      cacheWrite: 2.5,
      cacheRead: 0.1,
      output: 10,
    }),
    // Prices for prompts up to 100K tokens; longer prompts cost five times as much.
    model('claude-haiku-5-5', 'Claude Haiku 5.5', ['off', ...EFFORTS], {
      input: 0.1,
      cacheWrite: 0.125,
      cacheRead: 0.01,
      output: 0.5,
    }),
  ],
  modelList: { url: `${BASE}/models?limit=1000`, read: readAnthropicList },
  check: `${BASE}/models?limit=1`,
}
