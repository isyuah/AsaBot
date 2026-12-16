# Discord 接入

AsaBot 内置 `discord` 适配器，使用 discord.js 连接 Discord Gateway。运行主机需要能访问 Discord 的 HTTPS API、Gateway 和附件 CDN。机器人主动建立长连接，无需公网回调地址。

## 创建应用

1. 在 [Discord Developer Portal](https://discord.com/developers/applications) 创建应用，在 **Bot** 页面取得 Bot Token，交给运行 AsaBot 的进程或在面板添加连接时填写。
2. 在 **Installation** 的服务器安装配置中选择 `bot` 和 `applications.commands` 作用域。给机器人授予查看频道、发送消息和读取消息历史权限。发送附件需要 `Attach Files`，在线程里发言需要 `Send Messages in Threads`，私有线程还需要邀请机器人加入。打开安装链接，把应用安装到目标服务器。
3. 默认使用 Gateway 接收交互。若应用配置了 **Interactions Endpoint URL**，清除该地址后再用 Gateway 收取斜杠命令和组件回调。[交互接收方式](https://docs.discord.com/developers/interactions/receiving-and-responding)
4. 需要读取普通频道消息时，在 **Bot → Privileged Gateway Intents** 中启用 **Message Content Intent**，并将连接配置中的 `messageContent` 打开。Discord 对部分应用要求额外审批。[特权 Intent](https://docs.discord.com/developers/events/gateway#privileged-intents)
5. 需要完整成员列表或成员加入、离开、资料变更通知时，在同一页面启用 **Server Members Intent**，同时打开 `guildMembers`。单个成员查询可独立使用。[成员 Intent](https://docs.discord.com/developers/events/gateway#gateway-intents)

## 添加连接

在面板「适配器」中选择 Discord，添加连接并填写 Bot Token，或在项目配置的 `connections` 数组中加入以下条目。环境变量 `DISCORD_BOT_TOKEN` 存放原始 Bot Token。

```yaml
connections:
  - id: discord-main
    name: Discord
    adapter: discord
    enabled: true
    config:
      token: ${DISCORD_BOT_TOKEN}
      slashCommands: true
      messageContent: false
      guildMembers: false
      commandPrefix: '/'
      mediaMaxBytes: 10485760
```

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `token` | 必填 | 开发者后台的 Bot Token，直接填值，省略 `Bot ` 前缀 |
| `messageContent` | `false` | 请求普通频道的消息正文和附件。关闭时可用私信、直接 @机器人 和应用命令 |
| `guildMembers` | `false` | 请求 `GUILD_MEMBERS`，订阅服务器成员变化并启用 `bot.getGroupMembers()` |
| `slashCommands` | `true` | 登录后注册或更新 `/asa`，并接收对应命令 |
| `commandGuildId` | 全局 | 仅在指定服务器注册和接收 `/asa`，适合测试，ID 用带引号的十进制字符串 |
| `commandPrefix` | `/` | 将 `/asa` 输入转为 AsaBot 命令时添加的前缀，需匹配 `command.prefixes` 中的一个值 |
| `mediaMaxBytes` | `10485760` | 单个附件读取与上传的字节上限，最高 500 MiB，同时受框架读取限额和 Discord 实际上传限制约束 |

## 验收

连接时，适配器会检查 **Interactions Endpoint URL**。若已配置，Discord 会把整个应用的斜杠命令和组件点击发给该地址。此时 AsaBot 会提示配置冲突，跳过 `/asa` 注册并使用文字交互。已有的 `/asa` 仍可能出现在客户端。可以开启 Message Content 后使用普通文字命令，或在开发者后台清空该地址，保存并重连。切换会影响该应用的全部服务器和命令。[交互接收方式](https://docs.discord.com/developers/interactions/receiving-and-responding)

1. 连接显示在线后，在机器人设置中启用要使用的插件。输入 `/asa`，在 `command` 选项填 `help`，可选 `file` 上传附件。`help` 和 `/help` 都会转成框架命令 `/help`。若斜杠命令列表暂未更新，先检查安装作用域和注册范围，等待 Discord 同步。
2. 用私信、直接 @机器人、文字频道与线程分别触发同一个命令。默认关闭 `messageContent` 时，群内文本交互可通过 @机器人 提交。需要读取未提及机器人的任意回复或引用原文时开启对应权限。
3. 用带 `session.ui.confirm()` 或 `session.ui.select()` 的插件验证按钮和菜单，再用 `session.progress()` 验证原消息更新。重启后旧交互已过期，点击会收到仅自己可见的提示。
4. 用插件监听 `notice.discord`，编辑、删除一条旧消息，再加减表情、投票。检查线程事件的父频道与私信的 `channelId`。启用成员 Intent 后，用测试账号修改昵称，核对 `member.updated` 和 `bot.getGroupMember()`。

## 通知

插件可以订阅 `notice.discord`、中间层或完整名称。下表中的后缀均接在 `notice.discord.` 后面。适配器直接解析 Gateway dispatch，未缓存的旧消息也能触发删除、表情和投票通知。编辑消息只发送通知，避免再次执行命令。[Gateway 事件字段](https://docs.discord.com/developers/events/gateway-events)

| 后缀 | 数据 |
| --- | --- |
| `message.updated`、`message.deleted`、`message.bulkDeleted` | `messageId` 或批量 `messageIds` 均为 `频道ID:消息ID`。编辑是部分更新，可从 `raw` 读取可用的 `content`、`pinned`、`edited_timestamp`。删除事件通常缺少原作者 |
| `reaction.added`、`reaction.removed`、`reaction.cleared`、`reaction.emojiCleared` | `messageId`，按事件提供 `userId`、`raw.emoji`、`raw.burst` |
| `poll.voteAdded`、`poll.voteRemoved` | Discord 原生投票的 `messageId`、`userId`、`raw.answer_id` |
| `member.joined`、`member.updated`、`member.left` | `guildId`、`userId`，加入与更新包含当前 `raw.roles`，也可带昵称和禁言截止时间 |
| `member.banned`、`member.unbanned` | `guildId`、`userId`，受 Discord 的封禁或审计日志权限约束 |
| `guild.available`、`guild.updated`、`guild.unavailable`、`guild.removed` | 上线后的服务器变化，临时不可用与移除分别通知 |
| `role.created`、`role.updated`、`role.deleted` | `guildId`、`roleId`，创建与更新包含 `raw.role` |
| `channel.created`、`channel.updated`、`channel.deleted`、`channel.pinsUpdated` | `channelId`，存在时提供 `guildId`，置顶变化可含 `raw.last_pin_timestamp` |
| `thread.created`、`thread.updated`、`thread.deleted`、`thread.membersUpdated` | `channelId` 为线程 ID。Gateway 载荷或 SDK 缓存提供父频道时，`groupId` 为父频道并附带 `thread` |
| `self.updated` | 机器人账号的 `userId`、`raw.username` 和可选 `raw.global_name` |

从 `@asabot/core/discord` 导入 `isDiscordNotice` 后，按 `platformType` 收窄 `raw` 的类型。`raw` 仅保留表中相关的协议字段。服务器级通知使用 `guildId`，频道级通知使用 `channelId`，私信省略 `groupId`。线程父频道缺失时，`groupId` 使用当前频道 ID。

```ts
import { isDiscordNotice } from '@asabot/core/discord'

ctx.on('notice.discord.reaction.added', (event) => {
  if (!isDiscordNotice(event) || event.platformType !== 'MESSAGE_REACTION_ADD') return
  ctx.logger.info({ messageId: event.messageId, emoji: event.raw.emoji.name }, '收到表情')
})
```

## 频道与成员管理

`bot.getGroupList()` 从 SDK 缓存列出机器人可见且支持消息发送的服务器频道，附带 `guildId`、`guildName`。频道发言仍受实际权限约束。`bot.getGroupMember(groupId, userId)` 查询指定成员，`bot.getGroupMembers(groupId)` 开启成员 Intent 后每次按 1,000 人分页读取，保留具有该频道 `View Channel` 权限的成员。返回的 `role` 区分服务器所有者、拥有 Administrator 权限的管理员和普通成员，附带 `guildId`、`roleIds`、`timeoutUntil`。[服务器成员 API](https://docs.discord.com/developers/resources/guild#list-guild-members)

**成员管理作用于整个服务器。** `groupId` 填目标服务器中的可见频道 ID，线程传父频道。调用前由插件检查操作者授权，Discord 还会检查机器人的权限和角色层级。[Discord 权限与角色层级](https://docs.discord.com/developers/topics/permissions#permission-hierarchy)

| 方法 | 行为与权限 |
| --- | --- |
| `bot.muteMember(groupId, userId, duration)` | `Moderate Members`，毫秒，最大 28 天，`0` 解除 |
| `bot.kickMember(groupId, userId)` | `Kick Members`，传入 `rejectRequest: true` 会抛出 `UnsupportedError` |
| `bot.setMemberCard(groupId, userId, card)` | `Manage Nicknames`，最长 32 个字符，空字符串清除昵称 |

`bot.call(action, params)` 支持以下操作及上述三个同名管理方法的具名参数。未知操作抛出 `UnsupportedError`，请求错误仅包含 HTTP 状态和 Discord 数字错误码。所有 ID 使用十进制字符串，消息 ID 使用 `频道ID:消息ID`。[消息 API](https://docs.discord.com/developers/resources/message) · [频道和线程 API](https://docs.discord.com/developers/resources/channel)

| `action` | `params` | 说明 |
| --- | --- | --- |
| `listRoles` | `{ groupId }` | 返回角色 ID、名称、位置、托管状态和权限位字符串 |
| `addMemberRole`、`removeMemberRole` | `{ groupId, userId, roleId }` | `Manage Roles`，单独增删一个角色 |
| `addReaction`、`removeReaction` | `{ messageId, emoji }` | 添加或移除机器人自己的表情，支持 Unicode 表情及 `name:id` 自定义表情 |
| `pinMessage`、`unpinMessage` | `{ messageId }` | 置顶或取消置顶，需要置顶权限 |
| `endPoll` | `{ messageId }` | 结束机器人创建的 Discord 原生投票 |
| `startThread` | `{ messageId, name }` | 从已有消息开启公开线程，返回 `MessageThread` |
| `joinThread`、`leaveThread` | `{ groupId, threadId }` | 加入或离开指定父频道的线程 |
| `setThreadArchived` | `{ groupId, threadId, archived }` | 归档或恢复线程 |

## 消息与插件行为

- 私信目标使用用户 ID，频道目标使用频道 ID。线程目标中的 `id` 为父频道 ID，`thread.id` 和 `thread.rootMessageId` 均记录线程 ID。回复和定时消息使用完整 `session.target`，避免把线程消息发到父频道。线程 ID 是路由锚点，独立创建的线程可能没有对应的根消息。
- 普通消息 ID 为 `频道ID:消息ID`，可交给 `bot.getMessage()` 或 `bot.deleteMessage()`。斜杠命令事件 ID 使用 `interaction:交互ID`，交互本身没有可引用的原消息。`session.raw` 仅包含 `guildId`、`channelId`、`id` 和 `command` 标志。
- 斜杠命令先 `deferReply()` 确认，在同一事件、同一目标的第一条回复中更新原响应。后续回复走普通频道发送。按钮和选择菜单先 `deferUpdate()`，再按机器人、目标、操作者、消息和版本交给框架校验。Discord 首次响应窗口为 3 秒，交互凭据有效期为 15 分钟。[Discord 响应时限](https://docs.discord.com/developers/interactions/receiving-and-responding)
- 支持文字、Markdown、明确的用户提及、引用、图片、音频、视频和文件。仅 `seg.at(userId)` 允许通知对应用户，纯文本中的 `@everyone`、角色提及及引用不会自动通知。文字按 2,000 个 UTF-16 代码单元分段，避免截断代理对。一次最多发送 10 个附件，超出后分批发送。
- `session.media.list/read/open` 可以读取当前消息和同会话引用中的原始附件。附件以短期句柄交给插件，签名 CDN 地址仅保存在对应连接的内存中，最多保留最近 4,096 个。句柄过期、淘汰或连接重建后，重新获取原消息可刷新附件。读取权限取决于 Discord 对当前应用开放的消息内容。
- 读取和转发 Discord 返回的 `https://cdn.discordapp.com` 附件句柄时，驱动使用运行进程的默认网络连接，兼容代理的虚拟 IP 解析。插件直接传入的外链仍需解析到公网地址。两条路径都拒绝重定向，并限制实际下载字节数。
- `session.progress()` 和 `session.stream()` 通过编辑同一条消息更新进度，更新间隔至少 1 秒，预览帧上限为 2,000 字节，最终长回复由框架分段。取消会删除已发送的临时进度消息。
- 原生组件覆盖确认、单选、多选、分页、轮播、菜单和投票。表单及超出首屏限制的视图使用框架文字交互。每页最多 25 项，选项 ID 和标签各最多 100 个字符。动态分页和多层菜单的后续页面也需遵守这些限制。

## 常见问题

| 现象 | 检查项 |
| --- | --- |
| 认证失败 | 使用最新 Bot Token，检查环境变量展开和连接是否重复 |
| Gateway 关闭码 4014 | 使 `messageContent`、`guildMembers` 与开发者后台授权一致 |
| 已在线但没有 `/asa` | 检查应用命令安装作用域、命令注册范围、频道权限和连接日志。切换注册范围或关闭命令时，旧范围的注册需在 Discord 侧清理 |
| 频道消息缺失 | 检查频道可见性、应用读取消息权限与特权 Intent，先用私信或 `/asa` 验证 |
| 线程发送失败 | 检查父频道、线程状态、成员资格和线程发言权限 |
| 附件发送失败 | 检查单个附件大小、实际上传限制和 CDN 网络连通性 |

网关断线由 SDK 恢复，初始连接网络异常会按指数退避重试，间隔最高 60 秒。认证与 Intent 错误需修正配置后重连。每个连接在内存中记录最近 8,192 个消息和交互 ID 用于去重。好友列表、合并转发、任意 API 透传和 WAV 转换不在当前适配器能力范围内。
