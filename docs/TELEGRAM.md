# Telegram 接入

AsaBot 内置 `telegram` 适配器。驱动通过 HTTPS 长轮询接收私聊、群聊、超级群、论坛话题、频道新帖和内联键盘回调。运行主机需要能访问 `api.telegram.org:443`。连接由 AsaBot 主动发起，无需公网入口。

## 创建和连接机器人

1. 在 Telegram 打开 [@BotFather](https://t.me/BotFather)，发送 `/newbot`，按提示设置名称和以 `bot` 结尾的用户名，保存 Bot Token。
2. 在控制台「适配器」选择 Telegram，添加连接并填入 Bot Token。也可以在启动进程的环境里配置 `TELEGRAM_BOT_TOKEN`，将以下连接加入 `asabot.config.yaml` 的 `connections` 列表。
3. 确认连接显示在线。在机器人私聊中点 Start，发送 `/help`。在群聊中发送 `/help@你的机器人用户名`。如果从未启用帮助插件，先在该机器人下启用所需插件。

```yaml
connections:
  - id: tg-main
    name: Telegram 主账号
    adapter: telegram
    enabled: true
    config:
      token: ${TELEGRAM_BOT_TOKEN}
      pollTimeout: 25
      requestTimeout: 30000
```

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `token` | 必填 | BotFather 提供的 Bot Token，控制台按只写字段处理 |
| `pollTimeout` | 25 | 每轮 `getUpdates` 在服务端等待的秒数，1 到 50 |
| `requestTimeout` | 30000 | 普通 API 请求及限流重试的总预算，1000 到 300000 毫秒。长轮询另加 `pollTimeout` |

每个账号由一个长轮询进程接收更新。先关闭该账号已有的 Webhook 或其他轮询程序，再启用连接。多账号使用独立连接 ID 和各自的 Token。更换同一机器人的 Token 后，账号绑定和轮询进度沿用机器人 ID。

群组隐私模式默认只允许机器人接收一部分消息，包括明确发给它的命令和对它的回复。文字表单等多轮输入推荐直接回复机器人的提示消息。如果业务需要读取普通群消息，可在 BotFather 用 `/setprivacy` 配置并按 Telegram 提示将机器人重新加入群。机器人主动私聊前，用户需先联系机器人。[Telegram FAQ](https://core.telegram.org/bots/faq)

## 频道联调

把机器人添加到频道管理员，授予发布消息权限，然后在频道发布一条新帖 `/ping@机器人用户名`。确保已启用 `status` 插件。命令回复发回原频道，关联讨论群的评论使用讨论群自己的会话。编辑旧帖不会再次触发命令。

频道映射为 `group` 目标，`session.groupId` 为频道 ID。以频道身份发帖时，`session.userId` 表示发帖方的频道 ID，无法从匿名帖识别个人管理员。需要个人确认的操作应在私聊中发起，或给按钮指定允许操作的用户 ID。频道投票可用 `session.ui.poll()`。

## 消息和插件

- `session.userId`、`selfId` 和群 ID 都使用字符串。匿名管理员或以频道身份发言时保留 `sender_chat.id` 作为发言者 ID。用户的角色可通过 `bot.getGroupMember()` 按需查询，查询他人时 Telegram 可能要求机器人具有管理员权限。
- 同一聊天内的 Telegram 消息序号会和聊天 ID 一起组成 `session.messageId`，例如 `-10012345:42`。`session.reply()`、`seg.reply()` 和 `bot.deleteMessage()` 都使用完整 ID。`/help@本机器人名` 解析为发给本机器人的 `/help`，明确指定其他机器人的命令会跳过。
- 论坛话题的 `thread.id` 是话题 ID，`thread.rootMessageId` 是聊天 ID 和话题 ID 拼成的消息 ID。请保存 `session.target` 并按完整目标主动发送，话题内回复和任务提醒会回到原话题。普通聊天的引用消息沿用当前聊天。
- 图片取 Telegram 提供的最大尺寸，音频、语音、视频、视频便笺、动画、贴纸和文档转换成中立媒体段。使用 `session.media.list({ source: 'all' })` 获取当前消息和同一会话中引用消息随附的媒体，`read` 和 `open` 通过 `getFile` 按需下载原件。Telegram 公共 Bot API 的下载限制为 20 MB，框架或调用方设置的更小限制同样生效。相册按 Telegram 更新逐条分发。
- 图片、音频、视频和文件可通过 Buffer、绝对文件路径、HTTP(S) 公网地址或当前账号已有的 `file_id` 发送。上传图片上限 10 MiB，其他媒体 50 MiB，平台另有格式限制。文本支持加粗、斜体、下划线、删除线、代码和剧透样式。Markdown 走框架的纯文本降级。多段消息按顺序发送，引用附在首段。
- `session.progress()` 和 `session.stream()` 通过编辑首条消息更新进度，更新最小间隔为 1 秒，取消会尝试撤回已发进度。`session.ui` 的确认、单选、分页、轮播、菜单、单选投票使用原生内联键盘。表单、多选、多选投票、首屏超过 96 个选项或 4096 个 UTF-16 单元的交互走文字模式。按钮只携带短随机标识，业务值由服务端保存。交互关闭时移除按钮，进程重启后原按钮失效。
- 插件可以从 `@asabot/core/telegram` 导入 `isTelegramSession` 和 `isTelegramBot`。前者收窄 `session.raw` 到 Telegram 消息类型，后者提供 `bot.username`。`bot.call()` 支持 JSON 形式的 Bot API 调用，`getUpdates`、`setWebhook`、`deleteWebhook`、`logOut` 和 `close` 由连接生命周期管理。

## 连接与排障

| 现象 | 处理 |
| --- | --- |
| 401 或 404 | 检查 Token、账号和环境变量，必要时在 BotFather 重新生成 Token 并更新连接 |
| 409 | 检查同一账号的其他 `getUpdates` 进程或已配置的 Webhook，解除冲突后重新启用连接 |
| 403 | 检查用户是否屏蔽机器人、机器人是否仍在群中以及目标话题的发送权限 |
| 429 | 驱动按 `retry_after` 退避，在请求预算内最多重试两次。预算不足时返回 `RATE_LIMITED` |
| 断线重试 | 检查到 `api.telegram.org` 的网络。临时故障按指数退避重连，连接状态显示下次重试时间 |

驱动在向框架分发后按连接和账号保存下一次更新的 `offset`。Telegram 最长保留未收取更新 24 小时，连续一周无更新后可能重新随机生成更新序号，驱动会在 6 天无更新后让本地游标过期。插件对外产生副作用时，应按账号和完整消息 ID 做业务去重。投递失败时先检查 `DeliveryError.outcome`，`partial` 会列出已确认的消息 ID，网络超时返回的 `unknown` 需要先确认平台实际投递结果。[Bot API](https://core.telegram.org/bots/api#getupdates)
