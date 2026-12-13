import { z } from 'zod'
import { UnsupportedError } from '../../core/errors.ts'
import { platform } from './config.ts'
import { DiscordError } from './transport.ts'

export const snowflake = z.string().regex(/^\d{1,20}$/)
const member = { groupId: snowflake, userId: snowflake }
const messageId = z.string().regex(/^\d{1,20}:\d{1,20}$/)
const emoji = z
  .string()
  .min(1)
  .max(100)
  .regex(/^(?:[a-zA-Z0-9_]{1,32}:\d{1,20}|\p{RGI_Emoji})$/v)
const operations = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('muteMember'),
    ...member,
    duration: z
      .number()
      .int()
      .min(0)
      .max(28 * 86400_000),
  }),
  z.strictObject({ action: z.literal('kickMember'), ...member }),
  z.strictObject({ action: z.literal('setMemberCard'), ...member, card: z.string().max(32) }),
  z.strictObject({ action: z.enum(['addMemberRole', 'removeMemberRole']), ...member, roleId: snowflake }),
  z.strictObject({ action: z.literal('listRoles'), groupId: snowflake }),
  z.strictObject({ action: z.enum(['addReaction', 'removeReaction']), messageId, emoji }),
  z.strictObject({ action: z.enum(['pinMessage', 'unpinMessage', 'endPoll']), messageId }),
  z.strictObject({ action: z.literal('startThread'), messageId, name: z.string().trim().min(1).max(100) }),
  z.strictObject({ action: z.enum(['joinThread', 'leaveThread']), groupId: snowflake, threadId: snowflake }),
  z.strictObject({
    action: z.literal('setThreadArchived'),
    groupId: snowflake,
    threadId: snowflake,
    archived: z.boolean(),
  }),
])

export type DiscordOperation = z.output<typeof operations>

const supported = new Set<string>(
  operations.options.flatMap((schema) => {
    const action = schema.shape.action
    return action instanceof z.ZodEnum ? action.options : [action.value]
  }),
)

export function operation(action: string, params: Record<string, unknown>): DiscordOperation {
  if (!supported.has(action)) throw new UnsupportedError(platform, 'call')
  const parsed = operations.safeParse({ ...params, action })
  if (!parsed.success) throw new DiscordError(400)
  return parsed.data
}
