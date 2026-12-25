/**
 * Typed Delta SSE event contracts pushed from /api/dsh-channel-octo/events.
 * Portable across server and browser.
 */
import { s, type Infer } from './schema.ts'
import { AccountIdSchema } from './config.ts'
import { AccountMetricsSchema, AccountStatusSchema, AccountSummarySchema, ConversationSummarySchema } from './api.ts'

export const SseReadyEventSchema = s.object({
  type: s.literal('ready'),
  version: s.integer({ min: 1 }),
  ts: s.integer({ min: 0 }),
})

export const SseAccountStatusEventSchema = s.object({
  type: s.literal('account.status'),
  version: s.integer({ min: 1 }),
  accountId: AccountIdSchema,
  status: AccountStatusSchema,
  connectionIssue: s.optional(s.string({ max: 128 })),
  ts: s.integer({ min: 0 }),
})

export const SseAccountUpdatedEventSchema = s.object({
  type: s.literal('account.updated'),
  version: s.integer({ min: 1 }),
  account: AccountSummarySchema,
  ts: s.integer({ min: 0 }),
})

export const SseMetricsUpdatedEventSchema = s.object({
  type: s.literal('metrics.updated'),
  version: s.integer({ min: 1 }),
  accountId: AccountIdSchema,
  metrics: AccountMetricsSchema,
  ts: s.integer({ min: 0 }),
})

export const SseConversationUpdatedEventSchema = s.object({
  type: s.literal('conversation.updated'),
  version: s.integer({ min: 1 }),
  conversation: ConversationSummarySchema,
  ts: s.integer({ min: 0 }),
})

export const SseReviewUpdatedEventSchema = s.object({
  type: s.literal('review.updated'),
  version: s.integer({ min: 1 }),
  accountId: AccountIdSchema,
  reviewCount: s.integer({ min: 0 }),
  ts: s.integer({ min: 0 }),
})

export const SseServerUpdatedEventSchema = s.object({
  type: s.literal('server.updated'),
  version: s.integer({ min: 1 }),
  current: s.string({ max: 2048 }),
  pending: s.string({ max: 2048 }),
  ts: s.integer({ min: 0 }),
})

export const SseSnapshotStaleEventSchema = s.object({
  type: s.literal('snapshot.stale'),
  version: s.integer({ min: 1 }),
  reason: s.string({ max: 64 }),
  ts: s.integer({ min: 0 }),
})

export const SseEventSchema = s.union([
  SseReadyEventSchema,
  SseAccountStatusEventSchema,
  SseAccountUpdatedEventSchema,
  SseMetricsUpdatedEventSchema,
  SseConversationUpdatedEventSchema,
  SseReviewUpdatedEventSchema,
  SseServerUpdatedEventSchema,
  SseSnapshotStaleEventSchema,
])
export type SseEvent = Infer<typeof SseEventSchema>
