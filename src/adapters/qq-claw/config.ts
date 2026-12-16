import { z } from 'zod'

export const platform = 'qq_claw'
export const openid = z.string().regex(/^[\w-]+$/)
export const intents = {
  guilds: 1,
  guildMembers: 1 << 1,
  guildMessages: 1 << 9,
  reactions: 1 << 10,
  directMessages: 1 << 12,
  groupMembers: 1 << 24,
  groupAndC2C: 1 << 25,
  interactions: 1 << 26,
  messageAudit: 1 << 27,
  forums: 1 << 28,
  audio: 1 << 29,
  publicGuildMessages: 1 << 30,
}

export const qqClawSchema = z.object({
  appId: z
    .string()
    .trim()
    .regex(/^[1-9]\d*$/, '请填写 QQ 机器人 AppID')
    .meta({ title: 'AppID' }),
  appSecret: z
    .string()
    .trim()
    .regex(/^[\x21-\x7e]+$/)
    .meta({ title: 'AppSecret', writeOnly: true }),
  transport: z.enum(['websocket', 'webhook']).default('websocket').meta({ title: '事件接收方式' }),
  intents: z
    .array(z.enum(Object.keys(intents) as (keyof typeof intents)[]))
    .min(1)
    .default(['groupAndC2C', 'interactions'])
    .meta({
      title: 'WebSocket 订阅',
      description: '仅选择机器人已获授权的事件。群成员与申请需订阅 groupMembers。',
    }),
  webhookHost: z.string().min(1).default('127.0.0.1').meta({ title: 'Webhook 监听地址' }),
  webhookPort: z
    .int()
    .min(1)
    .max(65535)
    .default(8080)
    .meta({ title: 'Webhook 监听端口', description: '将公网 HTTPS 的 /qq-claw 路径转发到此端口。' }),
  progress: z
    .enum(['stream', 'typing', 'final'])
    .default('stream')
    .meta({ title: '单聊渐进式回复', description: '流式正文只能追加。需要反复改写内容时请选择 typing。' }),
  buttons: z.boolean().default(true).meta({ title: '启用原生按钮' }),
  maxMediaBytes: z
    .int()
    .positive()
    .max(200 * 1024 * 1024)
    .default(200 * 1024 * 1024)
    .meta({ title: '单个附件大小上限（字节）' }),
  requestTimeout: z.int().min(1000).max(300000).default(30000).meta({ title: '接口超时（毫秒）' }),
})
export type QQClawConfig = z.output<typeof qqClawSchema>
