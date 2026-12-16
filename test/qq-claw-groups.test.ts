import { describe, expect, it, vi } from 'vitest'
import type { QQClient } from '../src/adapters/qq-claw/client.ts'
import { groupEvent, QQGroups } from '../src/adapters/qq-claw/groups.ts'
import { UnsupportedError } from '../src/core/errors.ts'
import { FakeBot } from '../src/testing/fake-bot.ts'

describe('QQ 群管理', () => {
  it('分页读取成员，保留角色并检测循环游标', async () => {
    const owner = { member_openid: 'u1', username: '甲', member_role: 'owner' }
    const admin = { member_openid: 'u2', username: '乙', member_role: 'admin' }
    const request = vi
      .fn<QQClient['request']>()
      .mockResolvedValueOnce({ members: [owner], next_cursor: 'a+b=' })
      .mockResolvedValueOnce({ members: [owner, admin], next_cursor: '' })
      .mockResolvedValue({ members: [owner], next_cursor: 'same' })
    const groups = new QQGroups({ request })
    await expect(groups.getGroupMembers('g')).resolves.toEqual([
      { groupId: 'g', userId: 'u1', nickname: '甲', role: 'owner' },
      { groupId: 'g', userId: 'u2', nickname: '乙', role: 'admin' },
    ])
    expect(request).toHaveBeenCalledWith('GET', '/v2/groups/g/members?cursor=a%2Bb%3D')
    await expect(groups.getGroupMembers('g')).rejects.toThrow('分页游标重复')
  })

  it('频道和无效的目标不会被当作群管理地址', async () => {
    const request = vi.fn<QQClient['request']>()
    const groups = new QQGroups({ request })
    await expect(groups.getGroupMember('channel:123', 'u')).rejects.toBeInstanceOf(UnsupportedError)
    await expect(groups.kickMember('../g', 'u')).rejects.toThrow()
    await expect(groups.muteMember('g', 'u', 31 * 86400_000)).rejects.toBeInstanceOf(RangeError)
    expect(request).not.toHaveBeenCalled()
  })

  it('并发调整禁言时按已有状态更新，0 表示解除', async () => {
    const now = Date.parse('2026-01-01T00:00:00Z')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const muted = { member_openid: 'u' }
    let active = false
    const request = vi.fn<QQClient['request']>(async (method) => {
      if (method === 'GET') return { members: active ? [muted] : [] }
      active = true
      return {}
    })
    try {
      const groups = new QQGroups({ request })
      await Promise.all([groups.muteMember('g', 'u', 3000), groups.muteMember('g', 'u', 5000)])
      await groups.muteMember('g', 'u', 0)
      const path = '/v2/groups/g/restrict_chat_setting'
      expect(request).toHaveBeenCalledWith('POST', path, {
        members: [{ ...muted, op: 'add', mute_expire_at: '2026-01-01T00:00:03.000Z' }],
      })
      expect(request).toHaveBeenCalledWith('POST', path, {
        members: [{ ...muted, op: 'update', mute_expire_at: '2026-01-01T00:00:05.000Z' }],
      })
      expect(request).toHaveBeenCalledWith('POST', path, { members: [{ ...muted, op: 'del' }] })
    } finally {
      clock.mockRestore()
    }
  })

  it('移除后拉黑失败须报告部分成功', async () => {
    const request = vi
      .fn<QQClient['request']>()
      .mockResolvedValueOnce({ remove_members_result: 'success' })
      .mockResolvedValueOnce({ fail_openids: ['u'] })
    const groups = new QQGroups({ request })
    await expect(groups.kickMember('g', 'u', { rejectRequest: true })).rejects.toThrow('已移除')
    expect(request).toHaveBeenCalledWith('POST', '/v2/groups/g/member_blacklist', {
      op: 'add',
      member_openids: ['u'],
    })
  })
})

describe('QQ 群事件', () => {
  it('区分操作者、成员和机器人，保留平台事件时间', () => {
    const bot = new FakeBot()
    const change = { group_openid: 'g', timestamp: 1784276757, op_member_openid: 'owner' }
    const role = { ...change, member_openid: 'u', member_role: 'admin' }
    expect(groupEvent(bot, 'GROUP_MEMBER_ROLE_CHANGE', role, 'evt')).toMatchObject({
      name: 'notice.member.role',
      groupId: 'g',
      userId: 'u',
      operatorId: 'owner',
      role: 'admin',
      time: 1784276757000,
    })
    expect(groupEvent(bot, 'GROUP_ADD_ROBOT', change, 'join')).toMatchObject({
      name: 'notice.member.join',
      userId: bot.selfId,
      operatorId: 'owner',
    })
  })

  it('回复原始入群申请，保留核验问答，跳过自动审批', async () => {
    const bot = new FakeBot()
    const call = vi.spyOn(bot, 'call')
    const data = {
      group_openid: 'g',
      member_openid: 'u',
      join_request_id: 'req',
      apply_at: '2026-08-05T16:36:32+08:00',
      apply_source: 'invited',
      invited_by: 'other',
      verify_info: { review_qa_list: [{ question: '来源？', answer: '朋友' }] },
    }
    const request = groupEvent(bot, 'GROUP_JOIN_REQUEST', data, 'event')
    if (request?.kind !== 'request' || request.name !== 'request.group.join') throw new Error('缺少入群申请')
    expect(request).toMatchObject({ userId: 'u', groupId: 'g', comment: '来源？ 朋友' })
    await request.reject('信息不全')
    expect(call).toHaveBeenCalledWith('POST /v2/groups/g/approval_join_request/u', {
      op: 'decline',
      join_request_id: 'req',
      reject_reason: '信息不全',
    })
    const approved = { ...data, auto_approved: { strategy_id: 'strategy' } }
    expect(groupEvent(bot, 'GROUP_JOIN_REQUEST', approved, 'auto')).toBeUndefined()
  })
})
