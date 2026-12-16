import { defineAdapter } from '../../core/adapter.ts'
import { TelegramAdapter } from './adapter.ts'
import { telegramCapabilities } from './bot.ts'
import { accountId, platform, telegramSchema } from './config.ts'

export { TelegramAdapter } from './adapter.ts'
export {
  isTelegramBot,
  isTelegramSession,
  type TelegramBot,
  type TelegramSession,
  telegramCapabilities,
} from './bot.ts'
export { TelegramApiError } from './client.ts'
export { type TelegramConfig, telegramSchema } from './config.ts'
export type { TelegramCallback, TelegramMessage } from './incoming.ts'
export {
  isTelegramNotice,
  type TelegramNotice,
  type TelegramUpdateType,
  telegramUpdateTypes,
} from './updates.ts'

export const telegramDefinition = defineAdapter({
  id: platform,
  platform,
  name: 'Telegram',
  version: '0.1.0',
  description: '通过 Telegram Bot API 长轮询接收私聊、群聊、频道、话题消息、交互和成员事件。',
  connectionTypes: ['long-polling'],
  configSchema: telegramSchema,
  capabilities: telegramCapabilities,
  accountId,
  botBinding: (config) => ({ key: accountId(config) }),
  create: (config, host) => new TelegramAdapter(config, host),
})
