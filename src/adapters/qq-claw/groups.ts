import { z } from 'zod'
import type { Bot, GroupMemberInfo } from '../../core/bot.ts'
import { UnsupportedError } from '../../core/errors.ts'
import type { AnyEvent } from '../../core/event/index.ts'
import type { QQClient } from './client.ts'
import { openid, platform } from './config.ts'

const role = z.enum(['member', 'admin', 'owner'])
const botState = z.looseObject({
  member_openid: openid,
  member_role: role,
  allow_proactive_msg: z.boolean(),
  recv_msg_setting: z.string(),
  admin_permissions: z.array(z.object({ permission: z.string(), group_authorized: z.boolean() })).optional(),
})
const member = z.object({
  member_openid: openid,
  username: z.string(),
  member_role: role,
  member_nickname: z.string().optional(),
  avatar: z.string().optional(),
})
const page = z.object({ members: z.array(member), next_cursor: z.string().optional() })
const restrictions = z.object({ members: z.array(z.object({ member_openid: openid })).optional() })
const removed = z.object({ remove_members_result: z.literal('success') })
const blacklist = z.object({ fail_openids: z.array(openid) })

function groupPath(groupId: string, operation: string) {
  if (groupId.startsWith('channel:')) throw new UnsupportedError(platform, operation)
  return `/v2/groups/${openid.parse(groupId)}`
}

function memberInfo(groupId: string, value: z.output<typeof member>): GroupMemberInfo {
  return {
    groupId,
    userId: value.member_openid,
    nickname: value.username,
    role: value.member_role,
    card: value.member_nickname,
    avatar: value.avatar,
  }
}

export class QQGroups {
  readonly #client: Pick<QQClient, 'request'>
  readonly #changes = new Map<string, Promise<void>>()

  constructor(client: Pick<QQClient, 'request'>) {
    this.#client = client
  }

  async botState(groupId: string) {
    const path = groupPath(groupId, 'getGroupMember')
    return botState.parse(await this.#client.request('GET', `${path}/bot_state`))
  }

  async getGroupMember(groupId: string, userId: string) {
    const path = groupPath(groupId, 'getGroupMember')
    const result = member.parse(await this.#client.request('GET', `${path}/members/${openid.parse(userId)}`))
    if (result.member_openid !== userId) throw new Error('QQ 返回的群成员与请求不匹配')
    return memberInfo(groupId, result)
  }

  async getGroupMembers(groupId: string): Promise<GroupMemberInfo[]> {
    const path = `${groupPath(groupId, 'getGroupMembers')}/members`
    const members = new Map<string, GroupMemberInfo>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
      const result = page.parse(await this.#client.request('GET', path + query))
      for (const item of result.members) members.set(item.member_openid, memberInfo(groupId, item))
      cursor = result.next_cursor
      if (cursor) {
        if (cursors.has(cursor)) throw new Error('QQ 群成员分页游标重复')
        cursors.add(cursor)
      }
    } while (cursor)
    return [...members.values()]
  }

  // 禁言要先查后改，移除后才能拉黑。同一成员的管理操作串行执行。
  async #change(key: string, work: () => Promise<void>) {
    const previous = this.#changes.get(key)
    const current = previous ? previous.then(work, work) : work()
    this.#changes.set(key, current)
    try {
      await current
    } finally {
      if (this.#changes.get(key) === current) this.#changes.delete(key)
    }
  }

  async muteMember(groupId: string, userId: string, duration: number) {
    const path = `${groupPath(groupId, 'muteMember')}/restrict_chat_setting`
    const member_openid = openid.parse(userId)
    if (!Number.isSafeInteger(duration) || duration < 0 || duration > 30 * 86400_000)
      throw new RangeError('QQ 禁言时长最多 30 天，0 表示解除禁言')
    return this.#change(`${groupId}:${userId}`, async () => {
      if (duration === 0) {
        await this.#client.request('POST', path, { members: [{ op: 'del', member_openid }] })
        return
      }
      const current = restrictions.parse(await this.#client.request('GET', path))
      const muted = current.members?.some((item) => item.member_openid === member_openid)
      const mute_expire_at = new Date(Date.now() + duration).toISOString()
      await this.#client.request('POST', path, {
        members: [{ op: muted ? 'update' : 'add', member_openid, mute_expire_at }],
      })
    })
  }

  async kickMember(groupId: string, userId: string, options?: { rejectRequest?: boolean }) {
    const path = groupPath(groupId, 'kickMember')
    const member_openids = [openid.parse(userId)]
    return this.#change(`${groupId}:${userId}`, async () => {
      removed.parse(await this.#client.request('POST', `${path}/batch_remove_members`, { member_openids }))
      if (!options?.rejectRequest) return
      try {
        const result = blacklist.parse(
          await this.#client.request('POST', `${path}/member_blacklist`, { op: 'add', member_openids }),
        )
        if (result.fail_openids.length) throw new Error('QQ 群黑名单操作失败')
      } catch (error) {
        throw new Error('已移除该成员，未能确认已加入群黑名单', { cause: error })
      }
    })
  }
}

const membership = z.object({
  group_openid: openid,
  timestamp: z.int().nonnegative(),
  op_member_openid: openid.optional(),
})
const changedMember = membership.extend({ member_openid: openid })
const changedRole = changedMember.extend({ member_role: role })
const joinRequest = z.object({
  group_openid: openid,
  member_openid: openid,
  join_request_id: z.string().min(1),
  apply_at: z.iso.datetime({ offset: true }),
  auto_approved: z.object({ strategy_id: z.string() }).optional(),
  verify_info: z
    .object({
      verify_message: z.string().optional(),
      review_qa_list: z.array(z.object({ question: z.string(), answer: z.string() })).optional(),
    })
    .optional(),
})

export function groupEvent(bot: Bot, type: string, data: unknown, eventId: string): AnyEvent | undefined {
  const base = { id: eventId, bot, platform, selfId: bot.selfId, raw: data }
  if (type === 'GROUP_JOIN_REQUEST') {
    const request = joinRequest.parse(data)
    // 平台策略已通过的申请只保留原生通知，避免插件重复审批。
    if (request.auto_approved) return
    const { group_openid: groupId, member_openid: userId, join_request_id, verify_info } = request
    const action = `POST /v2/groups/${groupId}/approval_join_request/${userId}`
    const answers = verify_info?.review_qa_list?.map(({ question, answer }) => `${question} ${answer}`)
    return {
      ...base,
      kind: 'request',
      name: 'request.group.join',
      time: Date.parse(request.apply_at),
      groupId,
      userId,
      comment: verify_info?.verify_message ?? answers?.join('\n') ?? '',
      async approve() {
        await bot.call(action, { op: 'approve', join_request_id })
      },
      async reject(reason) {
        await bot.call(action, { op: 'decline', join_request_id, ...(reason && { reject_reason: reason }) })
      },
    }
  }

  const notice = (change: z.output<typeof membership>, userId: string) => ({
    ...base,
    kind: 'notice' as const,
    time: change.timestamp * 1000,
    groupId: change.group_openid,
    userId,
    operatorId: change.op_member_openid,
  })
  switch (type) {
    case 'GROUP_MEMBER_ADD':
    case 'GROUP_MEMBER_REMOVE': {
      const change = changedMember.parse(data)
      const member = notice(change, change.member_openid)
      // 退群事件没有区分主动退群和被移出。
      return type === 'GROUP_MEMBER_ADD'
        ? { ...member, name: 'notice.member.join', joinType: 'join' }
        : { ...member, name: 'notice.member.leave', reason: 'unknown' }
    }
    case 'GROUP_MEMBER_ROLE_CHANGE': {
      const change = changedRole.parse(data)
      return {
        ...notice(change, change.member_openid),
        name: 'notice.member.role',
        role: change.member_role === 'member' ? 'member' : 'admin',
      }
    }
    case 'GROUP_ADD_ROBOT':
    case 'GROUP_DEL_ROBOT': {
      const self = notice(membership.parse(data), bot.selfId)
      return type === 'GROUP_ADD_ROBOT'
        ? { ...self, name: 'notice.member.join', joinType: 'invite' }
        : { ...self, name: 'notice.member.leave', reason: 'kick' }
    }
  }
}
