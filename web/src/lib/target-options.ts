import type { SchemaOption, SchemaOptions, SchemaOptionsResolver } from '@asabot/panel-ui'
import { useQuery } from '@tanstack/react-query'
import { api } from './api.ts'
import { botDisplayName } from './management.ts'
import { platformName } from './platform.ts'
import type { BotView, ChannelTarget, GroupView } from './types.ts'

/** history 插件 /channels 返回的最小字段；历史插件可关闭，因此只作可选数据源。 */
interface HistoryChannel extends ChannelTarget {
  channel: string
  platform: string
  selfId: string
  last: { nickname?: string; time: number }
}

/** 选择器里的一个已知会话，同时保留拆开的字段供发送对话框等复用。 */
export interface KnownTarget extends SchemaOption {
  platform: string
  selfId: string
  type: 'group' | 'private'
  id: string
}

interface KnownTargets {
  state: 'loading' | 'error' | 'ready'
  targets: KnownTarget[]
  retry: () => void
}

function botLabel(bot: BotView | undefined, platform: string, selfId: string): string {
  if (bot) return botDisplayName(bot)
  return `${platformName(platform)} · ${selfId}`
}

function groupLabel(name: string | undefined, id: string): string {
  return name ?? `群 ${id}`
}

/**
 * 汇总机器人、群组和最近会话，供目标选择器使用。
 * groups 与 history 都按需加载；history 关闭或报错时仍能用群组和自定义输入。
 */
export function useKnownTargets(enabled = true): KnownTargets {
  const bots = useQuery({ queryKey: ['bots'], queryFn: api.bots, enabled })
  const groups = useQuery({ queryKey: ['groups'], queryFn: () => api.groups(), enabled })
  const history = useQuery({
    queryKey: ['history', 'channels'],
    queryFn: () => api.ext<HistoryChannel[]>('history', 'GET', '/channels'),
    retry: false,
    staleTime: 30_000,
    enabled,
  })

  const retry = () => {
    void bots.refetch()
    void groups.refetch()
    void history.refetch()
  }

  const hasData = bots.data !== undefined || groups.data !== undefined || history.data !== undefined
  if (!hasData && (bots.isPending || groups.isPending || history.isPending))
    return { state: 'loading', targets: [], retry }
  if (!hasData && bots.isError && groups.isError && history.isError)
    return { state: 'error', targets: [], retry }

  const botMap = new Map((bots.data ?? []).map((bot) => [`${bot.platform}:${bot.selfId}`, bot]))
  const groupNames = new Map<string, string>()
  for (const group of groups.data ?? []) {
    if (group.name) groupNames.set(`${group.platform}:group:${group.groupId}`, group.name)
  }

  const options = new Map<string, KnownTarget>()
  const addGroup = (group: GroupView) => {
    const option: KnownTarget = {
      value: group.groupKey,
      label: groupLabel(group.name, group.groupId),
      description: group.groupKey,
      group: botLabel(botMap.get(`${group.platform}:${group.selfId}`), group.platform, group.selfId),
      keywords: `${group.groupId} ${group.name ?? ''}`,
      platform: group.platform,
      selfId: group.selfId,
      type: 'group',
      id: group.groupId,
    }
    options.set(option.value, option)
  }
  for (const group of groups.data ?? []) addGroup(group)

  for (const channel of history.data ?? []) {
    const base =
      channel.type === 'group'
        ? groupLabel(groupNames.get(`${channel.platform}:group:${channel.id}`), channel.id)
        : channel.last.nickname
          ? `${channel.last.nickname}（私聊）`
          : `私聊 ${channel.id}`
    const thread = channel.thread ? ` · 话题 ${channel.thread.id}` : ''
    const option: KnownTarget = {
      value: channel.channel,
      label: `${base}${thread}`,
      description: channel.channel,
      group: botLabel(botMap.get(`${channel.platform}:${channel.selfId}`), channel.platform, channel.selfId),
      keywords: `${channel.id} ${channel.last.nickname ?? ''} ${channel.thread?.id ?? ''}`,
      platform: channel.platform,
      selfId: channel.selfId,
      type: channel.type,
      id: channel.id,
    }
    // 群组列表里的名称更完整；同一目标的重复历史记录只保留第一次出现的标签。
    if (!options.has(option.value)) options.set(option.value, option)
  }

  const targets = [...options.values()].sort(
    (a, b) => (a.group ?? '').localeCompare(b.group ?? '') || a.label.localeCompare(b.label),
  )
  return { state: 'ready', targets, retry }
}

/** 供 SchemaForm 的 `x-asabot-options: { source: 'targets' }` 使用。 */
export function useTargetConfigOptions(): SchemaOptionsResolver {
  const known = useKnownTargets()
  return (source): SchemaOptions => {
    if (source.source !== 'targets') return { state: 'loading' }
    if (known.state === 'loading') return { state: 'loading' }
    if (known.state === 'error') return { state: 'error', retry: known.retry }
    return {
      state: 'ready',
      options: source.platform
        ? known.targets.filter((target) => target.platform === source.platform)
        : known.targets,
    }
  }
}
