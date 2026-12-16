import { defineAdapter } from '../../core/adapter.ts'
import { WeixinAdapter } from './adapter.ts'
import { weixinCapabilities } from './bot.ts'
import { accountSchema, platform } from './protocol.ts'
import { weixinSetup } from './setup.ts'

export { isWeixinClawBot, type WeixinBot } from './bot.ts'

export const weixinClawbot = defineAdapter({
  id: platform,
  platform,
  name: '微信 ClawBot',
  version: '0.1.0',
  description: '用微信扫码授权，通过 iLink 长轮询收发私聊消息。',
  limitations: ['对方发消息后，机器人可在 24 小时内回复或定时推送。对方再次发消息时重新计时。'],
  connectionTypes: ['long-polling'],
  capabilities: weixinCapabilities,
  configSchema: accountSchema,
  accountId: (config) => config.selfId,
  setup: weixinSetup,
  create: (config, host) => new WeixinAdapter(config, host),
})
