import { z } from 'zod'

export const platform = 'telegram'
export const telegramSchema = z.object({
  token: z
    .string()
    .regex(/^[1-9]\d{0,15}:[\w-]+$/, '请填写 BotFather 提供的 Bot Token')
    .meta({ title: 'Bot Token', writeOnly: true }),
  pollTimeout: z.int().min(1).max(50).default(25).meta({ title: '长轮询等待秒数' }),
  requestTimeout: z.int().min(1000).max(300000).default(30000).meta({ title: '请求超时（毫秒）' }),
})

export type TelegramConfig = z.output<typeof telegramSchema>

export function accountId(config: TelegramConfig): string {
  return config.token.slice(0, config.token.indexOf(':'))
}
