# QQ Claw 接入

AsaBot 的 `qq_claw` 直接连接 QQ 机器人开放平台。QQ 的 Agent 快速创建入口、OpenClaw 插件和开发者后台共用机器人身份及接口。使用原有 AppID 就能接入，无需安装 OpenClaw 或 Hermes。OneBot 11 仍用于连接 NapCat 等协议端。[腾讯接入指南](https://bot.q.qq.com/wiki/) · [Agent 接入](https://bot.q.qq.com/wiki/agent-qqbot/)

## 建立连接

1. 在控制台打开「适配器 → QQ Claw → 添加连接」。选择「扫码授权」，用手机 QQ 确认要绑定的机器人，或手动填写该机器人的 AppID、AppSecret。扫码取得授权用户 OpenID 时，框架按已有扫码流程设置机器人管理员。续绑保留已有连接选项。
2. 开放平台的「开发基础设置 → 事件订阅与回调地址」选择 WebSocket。配置了服务器 IP 白名单时，将运行机器的公网出口加入白名单。
3. 连接在线后，为该账号启用所需插件。在机器人私聊里发送 `/help`。群聊可 @机器人并发送命令。收到哪些群消息由群主的「获取全部信息 / 仅接收 @」授权决定。

使用配置文件也可接入。以下示例从进程环境读取凭据。

```yaml
connections:
  - id: qq-main
    name: QQ Claw
    adapter: qq_claw
    enabled: true
    config:
      appId: "${QQ_CLAW_APP_ID}"
      appSecret: ${QQ_CLAW_APP_SECRET}
      transport: websocket
      intents: [groupAndC2C, interactions]
```

| 连接选项 | 默认值 | 用途 |
| --- | --- | --- |
| `appId`、`appSecret` | 必填或扫码 | AppID 按字符串填写，`appSecret` 在面板只写。同一 AppID 只能绑定一条连接 |
| `transport` | `websocket` | 主动连接并在断线后恢复会话。选 `webhook` 可改用 HTTP 回调 |
| `intents` | `groupAndC2C`、`interactions` | WebSocket 的单聊、群聊及按钮等交互事件。群成员进退与入群申请另加 `groupMembers` |
| `webhookHost`、`webhookPort` | `127.0.0.1`、`8080` | 独立 HTTP 监听地址和端口，每条 Webhook 连接使用独立端口 |
| `buttons` | `true` | 允许 `session.ui` 使用原生回调键盘。WebSocket 还需订阅 `interactions` |
| `progress` | `stream` | 单聊支持 `stream`、`typing`（显示输入中）、`final`（仅最终回复） |
| `maxMediaBytes` | `209715200` | 单个上传或转发文件的连接上限，可调低。媒体读取另受框架上限约束 |
| `requestTimeout` | `30000` | 单次开放平台接口请求超时，单位毫秒 |

频道相关订阅可选 `guilds`、`guildMembers`、`publicGuildMessages`、`guildMessages`、`directMessages`、`reactions`、`messageAudit`、`forums` 和 `audio`。公域频道消息选 `publicGuildMessages`，私域全量消息需要 `guildMessages` 权限。按权限选择，网关错误 4013、4014 表示订阅无效或未授权。[事件列表](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/payload.html) · [WebSocket](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html)

使用 Webhook 时，先保存并启用连接，将公网 HTTPS 地址转发至本地 `POST /qq-claw`。在开放平台填写该公网回调地址并选定事件。反向代理需保留原始请求体、`X-Bot-Appid`、`X-Signature-Timestamp` 和 `X-Signature-Ed25519`。使用正确的系统时间，驱动校验回调地址、验证签名并立即确认事件，插件异步执行。[Webhook](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/webhook.html)

## 服务范围与配额

每个机器人的可用场景以该账号管理端为准。未认证账号仅可加入创建者担任群主或管理员的群，个人认证暂限非公开使用。群主动发言、接收全部消息、管理员权限由群主分别授权。QQ 客户端版本也会影响入口是否可见。[服务范围与权限](https://bot.q.qq.com/wiki/)

| 场景 | 携带原消息 ID 的被动回复 | 主动推送 |
| --- | --- | --- |
| 单聊 | 每条 60 分钟内最多 4 次 | 用户可关闭，每位好友每分钟最多 20 条、每天最多 1000 条 |
| 群聊 | 每条 60 分钟内最多 5 次，开发者为群主或管理员时 50 次 | 群主开启后，每群每分钟最多 20 条、每天最多 1000 条 |
| 文字子频道 | 5 分钟内 | 默认每个子频道每天 20 条，每个频道每天限 2 个子频道，可由频道调整 |
| 频道私信 | 5 分钟内 | 每人每天 2 条，每个机器人每天共 200 条 |

主动推送还受机器人维度的频控限制。单聊已认证每秒 10 条，未认证每秒 5 条且每分钟 30 条。群聊已认证每分钟 60 条，未认证每分钟 30 条。文字子频道每秒最多发送 5 条。机器人可在 2 分钟内撤回自己的消息。互动召回单独计数，用户发起对话后，当天、1 至 3 天、3 至 7 天、7 至 30 天各可发送 1 条。[消息收发概述](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html) · [变更记录](https://bot.q.qq.com/wiki/develop/api-v2/changelog.html)

## 插件接入

从 `@asabot/core/qq-claw` 导入 `isQQClawSession`、`isQQClawBot`、`isQQClawNotice` 和平台类型。`selfId` 是 AppID。单聊使用用户 OpenID，群聊使用群 OpenID，文字子频道使用群目标 `channel:<channel_id>`，频道私信使用私聊目标 `dm:<私信会话 guild_id>`。普通群成员使用 `member_openid`，频道私信原始作者可从 `session.raw.author` 获取。不同 AppID 的 OpenID 各自独立。定时推送请保存完整的 `session.target`。

- `session.send` 和 `session.reply` 绑定原始消息，后者默认尽可能显示引用。每个出站分段分别占用回复次数。定时任务发到保存的目标时使用主动消息，平台明确拒绝时保留错误码。群聊中的 `session.replyPrivate` 需要双方为好友，与群内回复共享当前消息额度。
- `seg.text`、`seg.markdown`、`seg.at`、`seg.atAll`、`seg.reply`、`seg.button` 及图片、视频、语音、文件沿用统一消息段。群聊提及成员自动使用 Markdown。群 @全体需要管理员权限，每群每天 1 次。链接按钮和指令按钮用 `seg.button`，频道和超长标签会转成文字。频道接口支持文字、图片、频道表情、ARK、Embed 和经授权的 Markdown。[文本交互](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/trans/text-chain.html)
- `session.ui` 在单聊和群聊使用回调按钮，支持确认、单选、菜单、分页和单选投票。多选、表单、选项过多或标签超出 10 字符时走文字。换页和刷新会发新消息，旧按钮失效。回调仅对事件类型 11、12 自动应答，菜单、反馈、清空会话和授权变更可在 `notice.qq_claw.interaction_create` 处理。[互动事件](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/interaction_create.html)
- `session.stream` 和 `session.progress` 的原生流式通道仅用于单聊。使用 `append` 追加，已显示的前缀需要改写时，驱动先撤回前一条再开始新消息，计入回复额度。撤回超时会导致更新失败。频繁变化的状态文案可选 `typing`。群聊和频道只投递最终正文。[流式消息](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_stream_messages.post.html)
- `session.media.list({source:'reply'})` 使用引用中带回的原文。`read` 和 `open` 支持原格式，语音转 WAV 优先读平台 WAV，缺少时本地解码 SILK 为 24 kHz 单声道。语音识别结果可从 `session.raw.attachments` 的 `asr_refer_text` 读取。每件最多读取 20 MiB。连接内最多保留 4096 个媒体句柄，1 小时过期，下载链接可能更早失效。
- 媒体上传支持本地绝对路径、Buffer、Base64、公网链接、连接内的媒体句柄。5 MiB 起自动分片。图片、语音超过 20 MiB，视频超过 30 MiB 时按文件上传，总上限 200 MiB。Markdown 图片素材使用 `bot.call('uploadMaterial', { file, name })`，返回的 `url` 可放入 Markdown。单张最多 10 MB，每个机器人最多 100 张。[富媒体](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/rich-media.html) · [素材管理](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/material-management.html)

## 平台专属功能

`isQQClawInteraction(event)` 提供按钮、菜单和反馈事件的类型收窄。`bot.getGroupMember(groupId, bot.selfId)` 通过群状态接口返回角色、主动消息开关、收信范围与群主授权的管理员权限。

平台段使用 `{ type, data }`。`qq_claw:card` 的数据为 `{title, description, url, pic_url}`，链接与配图用 HTTPS。`qq_claw:keyboard` 传 `{text, keyboard}`，`keyboard` 使用开放平台的模板或自定义布局。`qq_claw:wakeup` 传 `{text}`，单独通过 `sendPrivate` 调用。频道消息的 `qq_claw:ark` 和 `qq_claw:embed` 使用对应原始对象。[发送单聊消息](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_messages.post.html)

群成员进退、角色变动、待审批的群申请和频道撤回进入框架通用事件。订阅 `notice.qq_claw` 可接收其他平台通知及映射前的通知，`platformType` 保留原始事件名，`eventId` 对应最外层事件 ID。群操作支持 `getGroupMember`、`getGroupMembers`、`muteMember`、`kickMember` 和入群请求的 `approve`、`reject`。成员查询和黑名单等接口受内邀权限限制。QQ 群与频道的管理接口不同。

机器人专属 REST 操作用 `bot.call('方法 /相对路径', 参数)`，支持 GET、POST、PUT、PATCH、DELETE。GET 参数作为查询字符串，其余作为 JSON。驱动固定请求腾讯开放平台域名，自动处理访问凭证。直接调用接口沿用框架 API 拦截器，发送前钩子与消息历史请使用常规发送接口。例子如下。

```ts
await bot.call('GET /v2/menu')
await bot.call('GET /v2/panels', { scope: 'c2c' })
await bot.call('GET /users/@me/guilds')
```

| 业务 | 对应接口 |
| --- | --- |
| 用户资料、分享链接 | `/v2/users/{openid}/info`、`/v2/generate_url_link` |
| 自定义菜单、指令面板及关联目标 | `/v2/menu`、`/v2/panels`、`/v2/panels/{id}`、`/v2/panels/{id}/target` |
| 群资料、群公告、主动发言开关和管理授权 | `/v2/groups/{id}/info`、`/announces`、`/bot_state`，后两项同样附加到群路径 |
| 入群策略、白名单及执行 | `/v2/groups/join_approval_strategy` 和对应策略子路径 |
| 频道、身份组、私信、表情表态等 | `/guilds`、`/channels`、`/users/@me/dms`、`/dms` 等官方子路径 |

接口参数、订阅和权限见 [API 调用指南](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html) · [群管理权限](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_bot_state.get.html) · [菜单](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_menu.get.html) · [指令面板](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_panels.get.html)。
