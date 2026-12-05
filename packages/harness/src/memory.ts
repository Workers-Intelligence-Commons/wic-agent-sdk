import { Effect } from 'effect'

import { JournalConflict } from './failures.ts'
import type { Item } from './journal.ts'
import type { JournalPort } from './ports.ts'

/**
 * A journal held in memory, for tests and for applications that keep nothing. The application
 * holds it, not the harness, and it lives as long as the application keeps it.
 */
export function memoryJournal(): JournalPort & { items: (conversationId: string) => Item[] } {
  const conversations = new Map<string, Item[]>()
  const items = (conversationId: string) => structuredClone(conversations.get(conversationId) ?? [])
  return {
    items,
    read: (conversationId) => Effect.sync(() => items(conversationId)),
    append: (conversationId, expectedLast, added) =>
      Effect.suspend(() => {
        const current = conversations.get(conversationId) ?? []
        const last = current[current.length - 1]?.id ?? null
        if (last !== expectedLast) {
          return Effect.fail(new JournalConflict({ conversationId, expectedLast }))
        }
        conversations.set(conversationId, [...current, ...structuredClone(added)])
        return Effect.void
      }),
  }
}
