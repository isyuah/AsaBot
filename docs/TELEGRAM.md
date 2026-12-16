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
| `allowedUpdates` | 全部 29 种 | 非空数组，按 Bot API 10.5 的 `Update` 字段名订阅，例如 `[message, channel_post, callback_query]`。未列入的历史排队更新也会被过滤。使用 `session.ui` 内联键盘需要保留 `callback_query` |

每个账号由一个长轮询进程接收更新。先关闭该账号已有的 Webhook 或其他轮询程序，再启用连接。多账号使用独立连接 ID 和各自的 Token。更换同一机器人的 Token 后，账号绑定和轮询进度沿用机器人 ID。

群组隐私模式默认只允许机器人接收一部分消息，包括明确发给它的命令和对它的回复。文字表单等多轮输入推荐直接回复机器人的提示消息。如果业务需要读取普通群消息，可在 BotFather 用 `/setprivacy` 配置并按 Telegram 提示将机器人重新加入群。机器人主动私聊前，用户需先联系机器人。[Telegram FAQ](https://core.telegram.org/bots/faq)

## 频道联调

验收单人按钮时请用个人身份发起命令，在同一话题点击。发卡响应返回前收到的点击会在核对原消息后处理。回调缺少话题字段时，适配器从已登记的按钮恢复原话题。

把机器人添加到频道管理员，授予发布消息权限，然后在频道发布一条新帖 `/ping@机器人用户名`。确保已启用 `status` 插件。命令回复发回原频道，关联讨论群的评论使用讨论群自己的会话。编辑旧帖不会再次触发命令。

频道映射为 `group` 目标，`session.groupId` 为频道 ID。以频道身份发帖时，`session.userId` 表示发帖方的频道 ID，无法从匿名帖识别个人管理员。需要个人确认的操作应在私聊中发起，或给按钮指定允许操作的用户 ID。频道投票可用 `session.ui.poll()`。

频道的私信聊天使用独立的聊天 ID 和 `direct_messages_topic`。适配器将话题保存为 `dm:<topic_id>` 并在发送时填写 `direct_messages_topic_id`。跨任务发送请保留完整 `session.target`，其中的 `thread.rootMessageId` 是定位此话题的框架标识。[DirectMessagesTopic](https://core.telegram.org/bots/api#directmessagestopic)

## 消息和插件

- `session.userId`、`selfId` 和群 ID 都使用字符串。匿名管理员或以频道身份发言时保留 `sender_chat.id` 作为发言者 ID。用户的角色可通过 `bot.getGroupMember()` 按需查询，查询他人时 Telegram 可能要求机器人具有管理员权限。
- 同一聊天内的 Telegram 消息序号会和聊天 ID 一起组成 `session.messageId`，例如 `-10012345:42`。`session.reply()`、`seg.reply()` 和 `bot.deleteMessage()` 都使用完整 ID。`/help@本机器人名` 解析为发给本机器人的 `/help`，明确指定其他机器人的命令会跳过。
- 论坛话题的 `thread.id` 是话题 ID，`thread.rootMessageId` 是聊天 ID 和话题 ID 拼成的消息 ID。请保存 `session.target` 并按完整目标主动发送，话题内回复和任务提醒会回到原话题。普通聊天的引用消息沿用当前聊天。
- 图片取 Telegram 提供的最大尺寸，音频、语音、视频、视频便笺、动画、贴纸和文档转换成中立媒体段。使用 `session.media.list({ source: 'all' })` 获取当前消息和同一会话中引用消息随附的媒体，`read` 和 `open` 通过 `getFile` 按需下载原件。Telegram 公共 Bot API 的下载限制为 20 MB，框架或调用方设置的更小限制同样生效。相册按 Telegram 更新逐条分发。
- 实况照片提供静态图片和动态视频两个媒体项。将原视频段交给 `session.send()` 时，适配器使用配套图片 ID 调用 `sendLivePhoto`。原生投票、联系人、位置、地点、骰子和 Web App 数据分别使用 `telegram:poll`、`telegram:contact`、`telegram:location`、`telegram:venue`、`telegram:dice` 和 `telegram:web_app_data` 入站消息段。地点附带的坐标保存在 `venue.location`。
- 图片、音频、视频和文件可通过 Buffer、绝对文件路径、HTTP(S) 公网地址或当前账号已有的 `file_id` 发送。上传图片上限 10 MiB，其他媒体 50 MiB，平台另有格式限制。文本支持加粗、斜体、下划线、删除线、代码和剧透样式。Markdown 走框架的纯文本降级。多段消息按顺序发送，引用附在首段。
- `session.progress()` 和 `session.stream()` 通过编辑首条消息更新进度，更新最小间隔为 1 秒，取消会尝试撤回已发进度。`session.ui` 的确认、单选、分页、轮播、菜单、单选投票使用原生内联键盘。表单、多选、多选投票、首屏超过 96 个选项或 4096 个 UTF-16 单元的交互走文字模式。按钮只携带短随机标识，业务值由服务端保存。交互关闭时移除按钮，进程重启后原按钮失效。
- 插件可以从 `@asabot/core/telegram` 导入 `isTelegramSession` 和 `isTelegramBot`。前者收窄 `session.raw` 到 Telegram 消息类型，后者提供 `bot.username` 和支持 `FormData` 上传的 `bot.call()`。`bot.call()` 也接受 JSON 参数对象，返回 Bot API 的 `result`。平台错误可用导出的 `TelegramApiError` 读取 `code` 和毫秒单位的 `retryAfter`。`getUpdates`、`setWebhook`、`deleteWebhook`、`logOut` 和 `close` 由连接生命周期管理。

## 插件事件

适配器按 `telegramUpdateTypes` 显式订阅 Bot API 10.5 的全部更新类型，包含需要额外指定的 `chat_member`、`message_reaction`、`message_reaction_count`。实际可接收的更新取决于机器人权限和 Telegram 端的功能设置。[Update](https://core.telegram.org/bots/api#update) · [getUpdates](https://core.telegram.org/bots/api#getupdates)

普通新消息和频道新帖进入 `message`。其余通知使用 `notice.telegram.<Update 字段名>`，可通过 `isTelegramNotice(event)` 收窄为 `TelegramNotice`。`event.updateId` 是字符串，`event.raw` 保留该字段的完整载荷及 Telegram 原生 ID；`event.platformType` 用于收窄其类型。聊天、操作人或目标消息可识别时，框架会提供 `groupId`、`userId`、`operatorId`、`messageId` 和 `thread`。机器人通过 `bot.call()` 发出的自定义按钮由插件自行应答。

```ts
import { isTelegramNotice } from '@asabot/core/telegram'

// 在插件 setup(ctx) 内注册
ctx.on('notice.telegram.callback_query', async (event) => {
  if (!isTelegramNotice(event) || event.platformType !== 'callback_query') return
  if (event.raw.data !== 'show-info') return
  await event.bot.call('answerCallbackQuery', {
    callback_query_id: event.raw.id,
    text: '已收到操作',
  })
})
```

| Update 字段 | 行为与权限 |
| --- | --- |
| `message`、`channel_post` | 新文字、媒体和支持的结构化消息分发 `Session`。服务消息及其他未转换的内容走对应平台通知，保留置顶、论坛、付款等原生字段 |
| `edited_message`、`edited_channel_post` | 编辑仅发通知，时间优先取 `edit_date`，避免重新执行原命令 |
| `my_chat_member`、`chat_member` | 自身状态及成员变更。接收其他成员的更新需要管理员身份，私聊封锁或解除封锁走 `my_chat_member` |
| `chat_join_request` | 需要 `can_invite_users`。同时分发 `request.group.join`，`comment` 来自用户简介。调用 `approve()` 或 `reject()` 即可。携带 `query_id` 的请求使用 `answerChatJoinRequestQuery`，应在 10 秒内处理 |
| `message_reaction`、`message_reaction_count` | 需要管理员身份。前者读取 `old_reaction` 和 `new_reaction`，后者提供匿名反应统计，平台可能聚合延迟数分钟 |
| `poll`、`poll_answer` | `poll` 返回机器人发起或手动结束的原生投票状态。机器人发起的非匿名投票才会收到选票变更，`option_ids` 为空表示撤票。框架 `session.ui.poll()` 使用内联按钮独立计票 |
| `callback_query`、`inline_query`、`chosen_inline_result` | `asa:` 前缀留给框架按钮，其他按钮、游戏与内联消息回调交给插件。内联搜索需在 BotFather 启用 inline mode，选中反馈还需开启 inline feedback |
| `business_connection`、`business_message`、`edited_business_message`、`deleted_business_messages` | 以商业账号身份处理消息时，插件调用对应方法需带 `business_connection_id` |
| `guest_message`、`widget_query`、`shared_widget_query` | 访客消息使用 `answerGuestQuery`，小组件查询使用 `answerWidgetQuery` |
| `shipping_query`、`pre_checkout_query`、`purchased_paid_media`、`subscription` | 插件按业务校验运费、订单、付费媒体和订阅变更。预结账需在 10 秒内调用 `answerPreCheckoutQuery` |
| `chat_boost`、`removed_chat_boost`、`managed_bot`、`stopped_message_generation` | 提供管理员可见的助力变更、受管机器人变更和用户停止草稿生成的原始数据 |

## 群管理

成员加入和离开映射为 `notice.member.join` 和 `notice.member.leave`，同一聊天、成员、秒和方向的服务消息与状态变更在当前连接内去重。管理员身份变化触发 `notice.member.role`。受限成员仍在群中时，发送文字权限变化触发 `notice.member.mute` 或 `notice.member.unmute`，前者的 `duration` 单位为毫秒，永久禁言为 `0`。

- `bot.muteMember(groupId, userId, duration)` 使用超级群 `restrictChatMember`，要求管理员有 `can_restrict_members`。`0` 解除成员限制，正数范围为 30 秒至 366 天。Telegram 会将超出范围的时间当作永久限制，适配器会拒绝越界值，在重试时重新计算截止时间，并将 30 至 35 秒的请求按 35 秒发送以留出传输时间。[restrictChatMember](https://core.telegram.org/bots/api#restrictchatmember)
- `bot.kickMember(groupId, userId)` 使用 `unbanChatMember` 移出成员并允许重新加入，适用于超级群和频道。传入 `{ rejectRequest: true }` 时改用 `banChatMember` 封禁，超级群和频道会同时删除该用户的历史消息。两种操作都需要限制成员权限。[unbanChatMember](https://core.telegram.org/bots/api#unbanchatmember) · [banChatMember](https://core.telegram.org/bots/api#banchatmember)
- `bot.setMemberCard(groupId, userId, card)` 设置群或超级群内普通成员的标签，要求 `can_manage_tags`。最多 16 个字符，Telegram 禁用表情符号，传空字符串清除。管理员自定义头衔使用 `bot.call('setChatAdministratorCustomTitle', params)`。[setChatMemberTag](https://core.telegram.org/bots/api#setchatmembertag)

公共 Bot API 提供按用户查询成员、列出管理员以及计数等方法。完整群列表、完整成员列表、好友列表、按 ID 读取任意历史消息和框架合并转发缺少对应平台方法，调用这些通用接口会抛出 `UnsupportedError`。转发已有消息可用 `bot.call('forwardMessage', params)`，批量转发可用 `forwardMessages`。

## 连接与排障

| 现象 | 处理 |
| --- | --- |
| 401 或 404 | 检查 Token、账号和环境变量，必要时在 BotFather 重新生成 Token 并更新连接 |
| 409 | 检查同一账号的其他 `getUpdates` 进程或已配置的 Webhook，解除冲突后重新启用连接 |
| 403 | 检查用户是否屏蔽机器人、机器人是否仍在群中以及目标话题的发送权限 |
| 429 | 驱动按 `retry_after` 退避，在请求预算内最多重试两次。预算不足时返回 `RATE_LIMITED` |
| 断线重试 | 检查到 `api.telegram.org` 的网络。临时故障按指数退避重连，连接状态显示下次重试时间 |

驱动在向框架分发后按连接和账号保存下一次更新的 `offset`。Telegram 最长保留未收取更新 24 小时，连续一周无更新后可能重新随机生成更新序号，驱动会在 6 天无更新后让本地游标过期。插件对外产生副作用时，应按账号和完整消息 ID 做业务去重。投递失败时先检查 `DeliveryError.outcome`，`partial` 会列出已确认的消息 ID，网络超时返回的 `unknown` 需要先确认平台实际投递结果。[Bot API](https://core.telegram.org/bots/api#getupdates)
