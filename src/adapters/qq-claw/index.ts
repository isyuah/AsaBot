import { defineAdapter } from '../../core/adapter.ts'
import { QQClawAdapter } from './adapter.ts'
import { qqClawCapabilities } from './bot.ts'
import { platform, qqClawSchema } from './config.ts'
import { qqSetup } from './setup.ts'

export { QQClawAdapter, type QQClawOptions } from './adapter.ts'
export {
  isQQClawBot,
  isQQClawSession,
  type QQClawBot,
  type QQClawSession,
  qqClawCapabilities,
} from './bot.ts'
export { QQApiError } from './client.ts'
export { type QQClawConfig, qqClawSchema } from './config.ts'
export { isQQClawInteraction, isQQClawNotice, type QQClawNotice } from './events.ts'
export type { QQInteraction } from './interactions.ts'
export type { QQMessage } from './message.ts'

export const qqClawDefinition = defineAdapter({
  id: platform,
  platform,
  name: 'QQ Claw',
  version: '0.1.0',
  description: '通过 QQ 机器人开放平台收发单聊、群聊与频道消息，支持扫码或填写应用凭据。',
  limitations: [
    '单聊和群聊的每条消息可在 60 分钟内回复，单聊最多 4 次，群聊最多 5 次。开发者是群主或管理员时，群聊上限为 50 次。',
    '主动推送需对方允许，群聊需群主开启。每位好友或每个群每分钟最多 20 条、每天最多 1000 条，另受机器人账号频率限制。',
    '可用范围以机器人后台为准。未认证账号只能加入创建者担任群主或管理员的群。',
  ],
  connectionTypes: ['websocket', 'webhook'],
  capabilities: qqClawCapabilities,
  configSchema: qqClawSchema,
  setup: qqSetup,
  accountId: (config) => config.appId,
  botBinding: (config) => ({ key: config.appId }),
  create: (config, host) => new QQClawAdapter(config, host),
})
