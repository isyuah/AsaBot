import { z } from 'zod'

export const platform = 'discord'

export const discordSchema = z.object({
  token: z.string().trim().min(1).regex(/^\S+$/).meta({ title: 'Bot Token', writeOnly: true }),
  messageContent: z
    .boolean()
    .default(false)
    .meta({ title: '读取普通频道消息（需要 Message Content Intent）' }),
  guildMembers: z
    .boolean()
    .default(false)
    .meta({ title: '订阅成员变化和读取成员列表（需要 Server Members Intent）' }),
  slashCommands: z.boolean().default(true).meta({ title: '注册并接收 /asa 命令' }),
  commandGuildId: z
    .string()
    .regex(/^\d{1,20}$/)
    .optional()
    .meta({ title: '命令注册服务器 ID（留空时全局注册）' }),
  commandPrefix: z.string().trim().min(1).default('/').meta({ title: '斜杠命令转发前缀' }),
  mediaMaxBytes: z
    .number()
    .int()
    .positive()
    .max(500 * 1024 * 1024)
    .default(10 * 1024 * 1024)
    .meta({ title: '单个附件大小上限（字节）' }),
})

export type DiscordConfig = z.output<typeof discordSchema>
