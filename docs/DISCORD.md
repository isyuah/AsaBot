# Discord 接入

AsaBot 内置 `discord` 适配器，使用 discord.js 连接 Discord Gateway。运行主机需要能访问 Discord 的 HTTPS API、Gateway 和附件 CDN。机器人主动建立长连接，无需公网回调地址。

## 创建应用

1. 在 [Discord Developer Portal](https://discord.com/developers/applications) 创建应用，在 **Bot** 页面取得 Bot Token，交给运行 AsaBot 的进程或在面板添加连接时填写。
2. 在 **Installation** 的服务器安装配置中选择 `bot` 和 `applications.commands` 作用域。给机器人授予查看频道、发送消息和读取消息历史权限。发送附件需要 `Attach Files`，在线程里发言需要 `Send Messages in Threads`，私有线程还需要邀请机器人加入。打开安装链接，把应用安装到目标服务器。
3. 默认使用 Gateway 接收交互。若应用配置了 **Interactions Endpoint URL**，清除该地址后再用 Gateway 收取斜杠命令和组件回调。[交互接收方式](https://docs.discord.com/developers/interactions/receiving-and-responding)
4. 需要读取普通频道消息时，在 **Bot → Privileged Gateway Intents** 中启用 **Message Content Intent**，并将连接配置中的 `messageContent` 打开。Discord 对部分应用要求额外审批。[特权 Intent](https://docs.discord.com/developers/events/gateway#privileged-intents)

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
      commandPrefix: '/'
      mediaMaxBytes: 10485760
```

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `token` | 必填 | 开发者后台的 Bot Token，直接填值，省略 `Bot ` 前缀 |
| `messageContent` | `false` | 请求普通频道的消息正文和附件。关闭时可用私信、直接 @机器人 和应用命令 |
| `slashCommands` | `true` | 登录后注册或更新 `/asa`，并接收对应命令 |
| `commandGuildId` | 全局 | 仅在指定服务器注册和接收 `/asa`，适合测试，ID 用带引号的十进制字符串 |
| `commandPrefix` | `/` | 将 `/asa` 输入转为 AsaBot 命令时添加的前缀，需匹配 `command.prefixes` 中的一个值 |
| `mediaMaxBytes` | `10485760` | 单个附件读取与上传的字节上限，最高 500 MiB，同时受框架读取限额和 Discord 实际上传限制约束 |

## 验收

1. 连接显示在线后，在机器人设置中启用要使用的插件。输入 `/asa`，在 `command` 选项填 `help`，可选 `file` 上传附件。`help` 和 `/help` 都会转成框架命令 `/help`。若斜杠命令列表暂未更新，先检查安装作用域和注册范围，等待 Discord 同步。
2. 用私信、直接 @机器人、文字频道与线程分别触发同一个命令。默认关闭 `messageContent` 时，群内文本交互可通过 @机器人 提交。需要读取未提及机器人的任意回复或引用原文时开启对应权限。
3. 用带 `session.ui.confirm()` 或 `session.ui.select()` 的插件验证按钮和菜单，再用 `session.progress()` 验证原消息更新。重启后旧交互已过期，点击会收到仅自己可见的提示。

## 消息与插件行为

- 私信目标使用用户 ID，频道目标使用频道 ID。线程目标中的 `id` 为父频道 ID，`thread.id` 和 `thread.rootMessageId` 均记录线程 ID。回复和定时消息使用完整 `session.target`，避免把线程消息发到父频道。线程 ID 是路由锚点，独立创建的线程可能没有对应的根消息。
- 普通消息 ID 为 `频道ID:消息ID`，可交给 `bot.getMessage()` 或 `bot.deleteMessage()`。斜杠命令事件 ID 使用 `interaction:交互ID`，交互本身没有可引用的原消息。`session.raw` 仅包含 `guildId`、`channelId`、`id` 和 `command` 标志。
- 斜杠命令先 `deferReply()` 确认，在同一事件、同一目标的第一条回复中更新原响应。后续回复走普通频道发送。按钮和选择菜单先 `deferUpdate()`，再按机器人、目标、操作者、消息和版本交给框架校验。Discord 首次响应窗口为 3 秒，交互凭据有效期为 15 分钟。[Discord 响应时限](https://docs.discord.com/developers/interactions/receiving-and-responding)
- 支持文字、Markdown、明确的用户提及、引用、图片、音频、视频和文件。仅 `seg.at(userId)` 允许通知对应用户，纯文本中的 `@everyone`、角色提及及引用不会自动通知。文字按 2,000 个 UTF-16 代码单元分段，避免截断代理对。一次最多发送 10 个附件，超出后分批发送。
- `session.media.list/read/open` 可以读取当前消息和同会话引用中的原始附件。附件以短期句柄交给插件，签名 CDN 地址仅保存在对应连接的内存中，最多保留最近 4,096 个。句柄过期、淘汰或连接重建后，重新获取原消息可刷新附件。读取权限取决于 Discord 对当前应用开放的消息内容。
- `session.progress()` 和 `session.stream()` 通过编辑同一条消息更新进度，更新间隔至少 1 秒，预览帧上限为 2,000 字节，最终长回复由框架分段。取消会删除已发送的临时进度消息。
- 原生组件覆盖确认、单选、多选、分页、轮播、菜单和投票。表单及超出首屏限制的视图使用框架文字交互。每页最多 25 项，选项 ID 和标签各最多 100 个字符。动态分页和多层菜单的后续页面也需遵守这些限制。

## 常见问题

| 现象 | 检查项 |
| --- | --- |
| 认证失败 | 使用最新 Bot Token，检查环境变量展开和连接是否重复 |
| Gateway 关闭码 4014 | 使 `messageContent` 与开发者后台授权一致 |
| 已在线但没有 `/asa` | 检查应用命令安装作用域、命令注册范围、频道权限和连接日志。切换注册范围或关闭命令时，旧范围的注册需在 Discord 侧清理 |
| 频道消息缺失 | 检查频道可见性、应用读取消息权限与特权 Intent，先用私信或 `/asa` 验证 |
| 线程发送失败 | 检查父频道、线程状态、成员资格和线程发言权限 |
| 附件发送失败 | 检查单个附件大小、实际上传限制和 CDN 网络连通性 |

网关断线由 SDK 恢复，初始连接网络异常会按指数退避重试，间隔最高 60 秒。认证与 Intent 错误需修正配置后重连。每个连接在内存中记录最近 8,192 个事件 ID 用于去重。群列表、成员枚举、群管理、合并转发、任意 API 透传和 WAV 转换不在当前适配器能力范围内。
