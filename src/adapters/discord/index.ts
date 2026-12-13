import { createHash } from 'node:crypto'
import { defineAdapter } from '../../core/adapter.ts'
import { DiscordAdapter } from './adapter.ts'
import { discordCapabilities } from './bot.ts'
import { discordSchema, platform } from './config.ts'

export type { DiscordOperation } from './actions.ts'
export { DiscordAdapter, type DiscordAdapterOptions } from './adapter.ts'
export { discordCapabilities } from './bot.ts'
export { type DiscordConfig, discordSchema } from './config.ts'
export { type DiscordNotice, type DiscordNoticeEvent, isDiscordNotice } from './events.ts'
export type {
  DiscordAction,
  DiscordAttachment,
  DiscordChannel,
  DiscordCommand,
  DiscordDelivery,
  DiscordHandlers,
  DiscordMessage,
  DiscordTransport,
} from './transport.ts'

export const discordDefinition = defineAdapter({
  id: platform,
  platform,
  name: 'Discord',
  version: '0.1.0',
  description: '使用 Gateway 接入私信、文字频道和线程，支持斜杠命令与交互组件。',
  connectionTypes: ['gateway'],
  capabilities: discordCapabilities,
  configSchema: discordSchema,
  botBinding: ({ token }) => ({ key: createHash('sha256').update(token).digest('hex') }),
  create: (config, host) => new DiscordAdapter(config, host),
})
