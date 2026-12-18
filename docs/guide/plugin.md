# 插件功能开发

本篇讲插件本身怎么写：注册命令、处理事件、存数据、跑定时任务、使用服务。工程与发布见 [package.md](package.md)，面板页见 [panel-ui.md](panel-ui.md)。

## 先选插件形态

| 形态 | 位置 | 适合 | 限制 |
| --- | --- | --- | --- |
| 文件插件 | `pluginLoader.dirs` 下的 `<name>.ts` / `<name>.js` 或 `<name>/index.ts` / `index.js` | 本机业务、快速迭代 | 由宿主直接加载，TypeScript 必须使用可擦除语法 |
| npm 包 | `<dataDir>/packages`，从面板或 `/plugin install` 安装 | 分发、复用、上架市场 | 需要编译出 JS 和 `.d.ts` |
| 内置插件 | `src/plugins/`，静态注册 | 框架自带能力 | 属于框架仓库，不可卸载 |

文件插件默认放在 `plugins/`（`pluginLoader.dirs` 的默认值）。修改入口及其相对导入后会自动热重载（非 production）。npm 包和框架同进程运行，拥有完整权限，只安装信任的包。

## 最小骨架

```ts
import { definePlugin } from '@asabot/core'

export default definePlugin({
  name: 'hello',
  setup(ctx) {
    ctx.command('hello [name=朋友]')
      .description('打个招呼')
      .action(({ args }) => `你好，${args.name}！`)
  },
})
```

文件插件的目录可以很简单：

```
plugins/
  hello.ts          # 单文件
  shop/
    index.ts        # 入口
    prices.ts       # 相对导入，如 './prices.ts'
    page/           # 可选的面板页静态文件
      index.html
```

发现规则：`<name>.ts`、`<name>.js`、`<name>/index.ts` 或 `<name>/index.js`；入口必须默认导出 `definePlugin(...)`。以 `_` 或 `.` 开头的文件、`*.test.*`、`*.spec.*`、`*.d.ts` 都会被忽略。

npm 包的结构、构建和 `package.json` 见 [package.md](package.md)。

命名规则：`/^[a-z0-9][a-z0-9_-]*$/`，全局唯一，`core` 是保留名。

## 插件定义字段

| 字段 | 用途 |
| --- | --- |
| `name` | 唯一名称，必填 |
| `version`、`description` | 面板展示 |
| `iconUrl` | 文件插件和内置插件的 HTTPS 图标；npm 包用 `asabot-icon:` 关键字 |
| `config` | zod schema，决定 `ctx.config` 的类型和默认值 |
| `depends` | 必须先加载的插件名 |
| `inject` | 必需或可选的服务：`['http']` 或 `{ required: [], optional: [] }` |
| `capabilities` | 平台能力需求，只用于面板兼容性提示 |
| `credentials` | 面板管理的凭据用途：`{ groupId: { title, description? } }` |
| `defaultOnNewBots` | 新机器人上的初始开关，默认关闭 |
| `setup(ctx)` | 注册资源，可以是 async |

## 生命周期

`loading → active | failed`，停用后是 `disabled`。卸载时的资源回收是内部过程，不会作为公开状态暴露。

- `setup` 抛异常、配置校验失败、命令冲突或依赖缺失都会回收已注册资源并标记 `failed`，不影响其他插件。
- 命令、事件、匹配器、中间件、定时器、服务和钩子返回移除函数；`ctx.route`、`ctx.panel.route`、`ctx.panel.push` 返回 `void`；`ctx.task` 返回任务句柄。所有资源都会随插件卸载回收。
- 定时器、事件处理器和其他异步工作应检查 `ctx.signal`，卸载时它会 abort。
- 需要额外清理时用 `ctx.onDispose(fn)`，清理函数逆序执行。
- `depends` 决定加载顺序；依赖未激活时插件进入 `failed`，依赖恢复后自动重新协调。
- 热重载先 import 新版本，成功后才卸载旧实例；新代码导入失败时旧实例继续运行。ESM 缓存无法清除，频繁热重载会累积内存，长时间开发后重启进程。

## 注册点选择

| 需求 | API | 要点 |
| --- | --- | --- |
| 命令与子命令 | `ctx.command(decl)` | 最长路径优先；别名可以是完整路径 |
| 观察事件 | `ctx.on(name, fn)` | 事件名分层匹配，`notice` 会收到 `notice.member.join` |
| 改写消息流 | `ctx.middleware(fn, { priority })` | 不调用 `next()` 即终止后续处理 |
| 按内容触发 | `ctx.match(pattern, fn)` | 字符串是包含匹配，也支持正则和函数 |
| 限定平台或群 | `ctx.platform(...).filter(...)` | 可继续链式叠加，资源仍随卸载回收 |
| 定时任务 | `ctx.cron` / `ctx.interval` / `ctx.timeout` | 回调收到 `AbortSignal`；异常由框架记录；上次未结束会跳过本次 |
| 可恢复的一次性任务 | `ctx.task(name, fn, options)` | 重启后恢复，至少一次语义，异常写入执行历史 |
| 插件 KV | `ctx.store` | JSON 值，支持 TTL，按插件隔离命名空间 |
| SQL | `ctx.db` + `ctx.migrate(steps)` | 表名用 `p_<插件名>_` 前缀，建表走 migrate |
| 提供服务 | `ctx.provide` / `ctx.provideScoped` | 使用方要先在 `inject` 声明 |
| 使用服务 | `ctx.inject` / `ctx.injectOptional` | 未声明的服务会抛 `PluginError` |
| HTTP 路由 | `ctx.route(app => ...)` | 挂载在 `/plugins/<name>/`，不经过面板登录 |
| 面板页面 | `ctx.panel.page` + `route` + `push` | 沙箱 iframe，数据走认证接口，见 [panel-ui.md](panel-ui.md) |
| 出站改写 | `ctx.beforeSend(fn)` | 可修改、拦截或接管发送 |
| 平台 API 拦截 | `ctx.interceptApi(fn)` | 按优先级执行，可改参数或结果 |
| 查询插件目录 | `ctx.plugins.list()` / `ctx.plugins.get(name)` | 只读快照，包含停用和失败插件 |
| 插件凭据 | `ctx.credentials.list/readAll/match/bearer` | 先在定义里声明 `credentials`，按插件隔离 |

## 常用配方

### 命令、参数与选项

```ts
ctx.command('repeat <text:rest>')
  .alias('复读一下')
  .description('重复消息')
  .option('times', '-n, --times <n:integer>', { default: 1, min: 1, max: 5 })
  .example('/repeat -n 2 你好')
  .cooldown('2s', { scope: 'user' })
  .action(({ args, options }) => {
    if (options.times < 1 || options.times > 5) return '次数必须在 1 到 5 之间'
    return Array.from({ length: options.times }, () => args.text).flat()
  })
```

- `<name:type>` 必填，`[name:type]` 可选，`[name:integer=3]` 带默认值。
- 类型：`string`、`number`、`integer`、`posint`、`natural`、`date`、`boolean`、`user`、`duration`、`image`、`rest`，以及 `<mode:on|off>` 枚举。
- `rest` 保留消息段，只能放最后；字符串始终作为纯文本。
- 权限：`.permission('superuser')`、`.permission('bot.admin')`、`.permission('group.owner')`、`.permission('group.admin')`，或 `perm` 组合。`bot.admin` 允许当前机器人的管理员和超管通过。
- 作用域：`.scope('group')` / `.scope('private')`。
- 冷却：`.cooldown('10s', { scope: 'user' | 'group' | 'global' })`，超管不受限。
- action 返回字符串或消息段时自动发送；返回 `undefined` 不发送。

### 事件

```ts
ctx.on('notice.member.join', async (event, signal) => {
  signal.throwIfAborted()
  await event.bot.sendGroup(event.groupId, `欢迎 ${event.userId}`)
})
```

常用事件：`notice.member.join/leave/mute/unmute/role`、`notice.message.recall`、`notice.poke`、`request.friend`、`request.group.join`、`request.group.invite`。请求事件可调用 `approve()` / `reject()`。平台专属通知用 `notice.<platform>.<type>`，原始数据在 `raw`。第二个参数是插件卸载时 abort 的 `AbortSignal`。

监听平台通知时，从对应的适配器入口导入类型守卫，再按 `platformType` 收窄 `raw`。下面的插件分别统计 Telegram 原生投票变更和 Discord 批量删除中的条目数。

```ts
import { definePlugin } from '@asabot/core'
import { isDiscordNotice } from '@asabot/core/discord'
import { isTelegramNotice } from '@asabot/core/telegram'

export default definePlugin({
  name: 'notice-example',
  setup(ctx) {
    ctx.on('notice.telegram.poll_answer', (event) => {
      if (isTelegramNotice(event) && event.platformType === 'poll_answer') {
        ctx.logger.info({ selected: event.raw.option_ids.length }, '用户更新了投票选择')
      }
    })
    ctx.on('notice.discord.message.bulkDeleted', (event) => {
      if (isDiscordNotice(event) && event.platformType === 'MESSAGE_DELETE_BULK') {
        ctx.logger.info({ count: event.raw.ids.length }, '频道批量删除消息')
      }
    })
  },
})
```

Telegram 的 `poll_answer` 来自机器人发送的非匿名原生投票，撤票时选项列表为空。`session.ui.poll()` 使用框架交互计票。Discord 的服务器成员事件携带 `guildId`，向频道发消息时需要单独指定频道目标。消息删除事件可能只有频道和消息 ID。[Telegram 接入](../TELEGRAM.md) · [Discord 接入](../DISCORD.md)

### 消息段与会话回复

```ts
import { seg } from '@asabot/core'

ctx.command('hello').action(async ({ session }) => {
  await session.reply([seg.text('你好 '), seg.at(session.userId)])
})
```

- `session.reply(content, { quote, at })` 默认引用原消息；`session.send(content)` 直接发送。
- 内容可以是字符串、消息段或消息段数组；字符串按纯文本处理。
- 常用段：`seg.text`、`seg.at`、`seg.image`、`seg.audio`、`seg.markdown`、`seg.button`。
- 发送时会按机器人能力降级不支持的段，例如按钮变成「文本：命令」。

### 入站媒体

`session.media.list()` 枚举当前消息中的图片、语音、视频和文件，读取操作不会在枚举时提前发生。通过 `source: 'reply'` 或 `'all'` 可包含引用消息中的附件：

```ts
ctx.command('describe <image:image>').action(async ({ session, args, signal }) => {
  const result = await session.media.read(args.image, { signal })
  return `${result.mediaType}，${result.size} 字节`
})
```

`read()` 接受命令解析得到的原消息段，或 `list()` 返回的 `MediaRef`。框架拒绝插件自行构造、复制或从其他会话取得的媒体段。`open()` 返回 `chunks: AsyncIterable<Uint8Array>` 和 `close()`，可配合 `for await...of` 逐块处理。默认读取上限是 20 MiB，单次读取最长 30 秒，调用时可用 `maxBytes`、`timeout`、`format` 和 `signal` 覆盖默认值。处理器结束、超时、插件卸载及连接关闭时会取消读取并回收流。

读取失败会抛出 `MediaError`，根据 `error.code` 区分来源无效、过期、超限、超时、解密失败和平台不支持。跨平台能力可用 `supports(session.bot, 'media.read')` 检查；WAV 转换用 `media.wav` 能力判断。

### 选择、表单和投票

```ts
const result = await session.ui.form({
  title: '活动报名',
  fields: {
    seats: { type: 'number', label: '人数', required: true, min: 1, max: 8 },
    slot: { type: 'select', label: '场次', required: true, options: [
      { id: 'am', label: '上午', value: 9 }, { id: 'pm', label: '下午', value: 14 },
    ] },
  },
})
if (result.status === 'submitted') await session.reply(`${result.value.slot} 点，共 ${result.value.seats} 人`)
```

字段可用 `text`、`number`、`select`、`multiSelect`、`boolean`。`validate` 返回 `true` 或错误提示，支持异步校验。`defaultValue` 在跳过时生效，`retries` 默认 2。文字表单可回复“上一项”“跳过”，最后回复“修改 1”或“确认”。`paginate` 的 `load(cursor, signal)` 返回 `{ items, nextCursor? }`，首次游标为 `undefined`。`carousel` 每次展示一个选项。`menu` 的子项放入 `children`，结果包含标签路径。

`await session.ui.poll({ title, options, multiple: true, allowChange: true, timeout: '5m' })` 创建多人投票。群成员用卡片或“投票 短码 编号”参与，按用户计票。投票可持续到命令结束之后，卸载或重启会结束这次交互。

需要跨重启与插件重载的长周期投票或审批流，用 `ctx.interaction(name, handler)` 注册命名持久化交互（与 `ctx.task` 类似，状态与选票保存在 SQLite 中，默认有效 24 小时、最长 30 天）：

```ts
const approval = ctx.interaction<{ orderId: string }>('deploy-approval', async (event, ic) => {
  if (event.type === 'submit') {
    await ic.send(event.value ? `订单 ${event.payload.orderId} 已批准` : `订单 ${event.payload.orderId} 已驳回`)
  } else if (event.type === 'close' && event.reason === 'expired') {
    await ic.send(`订单 ${event.payload.orderId} 审批已超时`)
  }
})

ctx.command('approve <orderId:string>').action(async ({ session, args }) => {
  await approval.confirm({
    session,
    allowedUsers: ['admin-1'],
    title: '发布审批',
    prompt: `确认发布 ${args.orderId}？`,
    payload: { orderId: args.orderId },
    timeout: '24h',
  })
})
```

除 `confirm` 外，句柄还支持 `select`、`multiSelect`、`form`（不含函数式 `validate`）、`menu`、`poll`，以及 `get`、`list`、`snapshot`、`close`、`cancel`；在非投票交互的 `submit` 回调里调用 `await ic.update(nextView)` 可流转到下一张持久化卡片。

### 渐进式回复

`session.progress()` 返回与当前消息及平台回复通道绑定的句柄。通过 `update()` 替换状态快照，或用 `append()` 累积增量，最后调用 `finish()` 交付完整正文：

```ts
ctx.command('inspect <image:image>').action(async ({ session, args, signal }) => {
  const reply = await session.progress('正在读取图片…', { signal })
  const image = await session.media.read(args.image, { signal })
  await reply.update('正在整理识别结果…')
  return reply.finish(`识别到 ${image.mediaType} 图片，共 ${image.size} 字节`)
})
```

`finish(text?)` 不传正文时使用累计内容，并返回最终 `SendResult`。进度句柄提供 `mode`，可为 `stream`、`edit`、`typing` 或 `final`。`stream()` 接收 `AsyncIterable<string>`，按增量输出并在成功后自动完成。默认最短更新间隔为 500 毫秒，累计正文上限为 1 MiB，可用 `minInterval`、`maxBytes`、`format` 和 `signal` 调整。

企业微信和 QQ Claw 单聊使用原生流式回复，飞书、Telegram 和 Discord 发送并编辑原消息，微信 ClawBot 显示输入状态后发送一次最终正文。OneBot 11 和不支持更新的适配器会只发送最终正文。更新失败后保留平台的投递错误结果，只有首次更新被明确判定为未发送且不支持时才回退到最终回复。处理器结束、取消、超时或插件卸载时会终止活动进度并关闭平台资源。

QQ 单聊流式正文适合用 `append` 追加。改写已显示的前缀会撤回前一条并占用新的回复次数。需要连续改写时，连接可选 `typing`。从 `@asabot/core/qq-claw` 导入 `isQQClawSession` 后，可用群消息的 `session.replyPrivate?.(content)` 私聊发送者。订阅 `notice.qq_claw` 并用 `isQQClawNotice` 读取平台事件，`eventId` 是 QQ 事件包外层 ID。[QQ Claw 接入](../QQ-CLAW.md)

发送钩子默认只参与最终投递。需要检查中间快照的钩子可在 `ctx.beforeSend` 的 options 中声明 `{ progress: true }`，此类钩子仍可修改快照或阻止发送，不能接管中间更新。存在其他启用的普通发送钩子时，框架选用最终回复路径，保证最终内容仍经过全部现有策略。

### 多轮对话

```ts
ctx.command('greet').action(async ({ session }) => {
  const reply = await session.prompt('你叫什么名字？', { timeout: '30s' })
  if (!reply) return '等待超时'
  return `你好，${reply.text}！`
})
```

- `session.confirm(text)` 返回 `boolean | null`；`session.choose(text, choices)` 返回选中的值或 `null`。
- `prompt` 默认等待同一会话的同一用户；`scope: 'channel'` 等任意用户，`filter` 进一步筛选。
- 回答会被 prompt 消费，不再进入命令或匹配器；观察者仍会收到事件。
- 插件卸载或框架关闭会中止等待。

### KV 与迁移

```ts
ctx.store.set('key', value, { ttl: '1h' })
const value = ctx.store.get<Value>('key')
const keys = ctx.store.keys('user:')

ctx.migrate([
  'CREATE TABLE p_scores_best (user_id TEXT PRIMARY KEY, score INTEGER NOT NULL)',
])
ctx.db.prepare('INSERT OR REPLACE INTO p_scores_best (user_id, score) VALUES (?, ?)')
  .run(session.userId, 3)
```

KV 读取时惰性删除过期项。迁移按插件记录版本，只执行新增步骤；通过 `ctx.db.exec` 直接建的表，在清除插件数据时不会被自动删除。

### 向通知中心提交通知

在插件定义中声明 `inject: ['notifications']`，使用按调用方绑定的服务。框架从插件身份生成来源 `plugin:插件名`，管理员在「通知中心」中选择接收会话。插件只需提交业务数据。

```ts
import { definePlugin } from '@asabot/core'

export default definePlugin({
  name: 'checkin',
  inject: ['notifications'],
  setup(ctx) {
    const notifications = ctx.inject('notifications')
    ctx.command('checkin-test').action(async () => {
      const result = await notifications.publish({
        title: '签到失败', content: '需要重新登录', category: 'checkin', level: 'error',
        tags: ['daily'], data: { service: '签到服务' },
      })
      return result.status
    })
  },
})
```

`NotificationInput` 只要求非空 `content`。可用 `key` 给同一来源下的业务事件去重，记录保留期间同键返回原结果。返回值含 `id`、`status`、`delivered`、`failed`、`pending`。状态包括 `sent`、`partial`、`failed`、`pending`、`unmatched`、`ignored` 和 `suppressed`。需要可选依赖时声明 `inject: { optional: ['notifications'] }` 并调用 `ctx.injectOptional('notifications')`。

### 订阅业务事件

在 `setup` 中注册订阅，框架在插件激活后投递事件。定义中的名称以发布插件名开头，以 `.v1` 等主版本结尾。事件定义适合放在独立模块，供多个插件引用。

```ts
const completed = defineBusinessEvent('signup.completed.v1', z.object({ activityId: z.string() }))
ctx.events.on(completed, async (event, signal) => {
  signal.throwIfAborted()
  if (event.target) await ctx.send(event.target, `已报名 ${event.data.activityId}`)
}, { scope: 'target', timeout: '5s' })
```

发布插件在保存报名记录后调用 `await ctx.events.emit(completed, { activityId })`。各订阅并行执行，逐项检查 `results` 中的 `handled`、`failed`、`timeout`、`cancelled` 和 `skipped`。跨重启的提醒应按业务 ID 登记持久任务，并在启动时从已保存记录对账。

### 定时与持久任务

周期提醒在 `setup` 注册处理器，再按业务记录登记计划。持久化完整目标让重启后的提醒仍回到原账号和话题。

```ts
const reminders = ctx.task<string>('weekly', async (text, run) => {
  run.signal.throwIfAborted()
  const target = run.occurrence?.target
  if (target) await ctx.send(target, text)
})
ctx.command('订阅提醒').permission('bot.admin').action(({ session }) => {
  reminders.repeat('读书会即将开始', {
    key: session.channelKey, target: session.target,
    schedule: { cron: '0 8 * * 6', timezone: 'Asia/Shanghai' },
    misfire: { mode: 'latest', maxAge: '2h' }, overlap: 'skip',
  })
  return '已订阅每周六的提醒'
})
```

`misfire` 支持 `skip`、`latest` 和 `{ mode: 'catchUp', limit: 3 }`。`overlap` 默认 `skip`，可选 `queueLatest` 或 `parallel` 搭配 `maxConcurrent`。`run.occurrence` 包含计划、修订号、触发方式、计划时刻、目标和稳定的 `occurrenceId`。外部投递按实例 ID 和业务 ID 去重，回执未知时从任务中心核对已确认消息再重试。

```ts
ctx.cron('0 9 * * *', async (signal) => {
  signal.throwIfAborted()
  await ctx.send('onebot11:group:123456', '早上好')
})

const remind = ctx.task<{ target: string; text: string }>(
  'remind',
  async (payload, { signal }) => {
    signal.throwIfAborted()
    await ctx.send(payload.target, payload.text)
  },
  { retry: { maxRetries: 2, delay: '5s', maxDelay: '5m' }, timeout: '1m' },
)
remind.schedule({ target: 'onebot11:group:123456', text: '开会了' }, { delay: '10m', key: 'meeting' })
```

- `cron/interval/timeout` 的异常由框架捕获并记录，上次未结束会跳过本次。
- 需要重启恢复和执行历史用 `ctx.task`；异常写入执行历史，按配置重试。处理器应该抛出异常而不是吞掉。
- 持久任务是至少一次语义，涉及外部副作用时自己保证幂等。
- 句柄还提供 `get(key)`、`attempts(key)`、`retry(key, options)`、`cancel(key)`。
- 自动重试默认关闭；`remind.retry(key, { confirmDelivery: true })` 用于已确认可以重试的未知投递。

### 服务

```ts
// 提供方，写在 setup 内
ctx.provide('coins', { get: (userId: string) => 0, add: (userId: string, n: number) => {} })

// 使用方
export default definePlugin({
  name: 'shop',
  inject: { optional: ['coins'] },
  setup(ctx) {
    const coins = ctx.injectOptional('coins')
    ctx.logger.info({ hasCoins: coins !== undefined }, '服务状态')
  },
})
```

必需服务缺失时插件等待服务恢复；可选服务缺失时正常加载。服务出现、消失或重载时，使用方自动重载。

### 配置

```ts
export default definePlugin({
  name: 'echo',
  config: z.object({
    maxLen: z.number().int().positive().default(200),
    welcome: z.boolean().default(false),
  }),
  setup(ctx) {
    ctx.config.maxLen          // 全局配置，只读
    ctx.configFor(session)     // 机器人覆盖 + 群覆盖后的有效配置
  },
})
```

- 没有声明 `config` 时 `ctx.config` 是 `undefined`。
- 覆盖按「全局原始输入 → 机器人 → 当前机器人的群」递归合并；对象逐字段合并，数组整体替换，最后执行 schema。
- 保存父级配置前会校验所有受影响的子级，任何一个失败都不写入。

字符串字段可以显示为插件选择框：

```ts
const config = z.object({
  plugin: z.string().meta({
    title: '使用的 AI 插件',
    'x-asabot-options': { source: 'plugins', consumes: 'ai' },
  }).optional(),
})
```

- `consumes` 匹配必需或可选服务；省略时列出所有已发现插件。
- 保存的是插件名；所选插件卸载后原值保留，面板会标记为不可用。
- 运行时用 `ctx.plugins.get(name)` 判断插件是否仍在目录中。

字符串或字符串数组字段也可以显示为会话目标选择器：

```ts
const config = z.object({
  target: z.string().meta({
    title: '通知目标',
    'x-asabot-options': { source: 'targets' },
  }),
  targets: z.array(z.string().meta({
    'x-asabot-options': { source: 'targets' },
  })).default([]),
})
```

- 选项来自机器人、群组和最近会话，支持搜索；`platform` 可只列出某个平台的目标。
- 选择器仍允许手动输入完整的 `platform[:selfId]:type:id`；数组字段把元数据放在 `items` 的 schema 上。
- 目标字段仍按普通字符串保存，插件按 `ctx.config` / `ctx.configFor` 读取即可。

### 查询其他插件

```ts
const catalog = ctx.plugins.list()
const ai = ctx.plugins.get('ai')
if (ai?.state === 'active') {
  // 使用 ai 插件
}
```

- 返回名称、版本、描述、来源、状态以及提供和依赖的服务；不含配置、路径和错误详情。
- 目录包含停用和加载失败的插件；`provides` 只包含当前已注册的服务。
- `get` 在插件不存在时返回 `undefined`。

### 插件凭据

需要 API key、webhook secret 等敏感值时，在插件定义中声明用途，然后通过 `ctx.credentials` 读取。不要写进配置 schema 或日志。

```ts
export default definePlugin({
  name: 'incoming-hook',
  credentials: {
    webhook: { title: 'Webhook', description: '调用 /notify 时放在 Authorization: Bearer 中' },
  },
  setup(ctx) {
    ctx.route((app) =>
      app.post('/notify', async (c) => {
        if (!ctx.credentials.bearer(c.req.raw, { group: 'webhook' }))
          return c.json({ error: 'Invalid credential' }, 401)
        return c.body(null, 204)
      }),
    )
  },
})
```

- 面板会为每个用途显示生成、导入、查看和撤销入口；生成值是 32 字节随机值的 base64url 编码。
- `list()` 返回有效凭据的元数据；`readAll({ group })` 返回原值，适合 HMAC；`match(value, { group })` 做安全比较；`bearer(request, { group })` 解析标准 Bearer 头。
- 凭据用 AES-GCM 加密后存入 SQLite，主密钥保存在 `data/plugin-credentials.key`；备份时要一起保留。
- 移除用途不会删除凭据，只会停用；`/plugin uninstall` 默认保留凭据，清除插件数据（purge）时删除。
- 凭据保护数据库和面板默认响应，不隔离同进程的插件代码。
- 完整的部署密钥和 GitHub HMAC 验签示例见 `plugins/_examples/release-notifier.ts`。

### 主动发送与查找 Bot

```ts
import { seg } from '@asabot/core'

await ctx.send({ platform: 'onebot11', type: 'group', id: '123456' }, '定时提醒')
await ctx.send('onebot11:private:42', [seg.text('你好')])
const results = await ctx.broadcast(['onebot11:private:42', 'feishu:private:abc'], '通知', { interval: 1000 })

const bot = ctx.bot() // 第一个在线且启用了本插件的 Bot；找不到时抛 NoBotOnlineError
const bots = ctx.bots // 当前启用了本插件的 Bot，包括离线
```

发送失败用 `DeliveryError` 识别，`code` 区分离线、限流、会话不可用、回执超时；`outcome` 区分确定未发出、结果未知和部分送达。`ctx.bots` 列出当前启用了本插件的 Bot（包括离线）。

### 本地文件

需要保存文件时用 `ctx.dataDir`，它指向 `data/plugins/<插件名>/` 并在首次访问时创建：

```ts
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

await writeFile(join(ctx.dataDir, 'snapshot.json'), JSON.stringify(data))
```

卸载插件默认保留数据；选择清除数据（purge）时会一并删除插件的数据目录、KV、迁移记录等。

## 常见功能问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 插件状态 `failed` | 命令冲突、配置校验失败、依赖缺失、入口没有默认导出 `definePlugin(...)` | 看 `error` 和面板日志 |
| 修改后不生效 | 生产环境默认关闭热重载 | 用开发模式启动（`npm run dev` 或 `asabot dev`），或 `/plugin reload <name>` |
| 重启后任务丢失 | 用了 `ctx.timeout` 而不是 `ctx.task` | 需要恢复的任务改用 `ctx.task` |
| 卸载后定时器还在跑 | 用了裸 `setInterval` | 改用 `ctx.interval`；保留裸定时器时在 `ctx.onDispose` 里 `clearInterval` |
| 读取 `ctx.config` 得到 `undefined` | 没有声明 `config` schema | 声明 `config: z.object({...})` |
| 注入服务报 `PluginError` | 没在 `inject` 里声明 | 在插件定义里声明必需或可选服务 |
| 多轮对话收不到回复 | 回复被 prompt 消费 | 这是设计行为；旁路逻辑放观察者 |
| 群内命令不触发 | 插件在该群或该机器人上未启用 | 检查 `/plugin on <name>` 和机器人插件开关 |
| 凭据读取为空 | 没有声明 `credentials`，或面板里还没生成 | 先声明用途，再在面板生成或导入 |
| 配置里的插件选择失效 | 所选插件已卸载或停用 | 值会保留；用 `ctx.plugins.get(name)` 判断并降级 |

## 下一步

- 面板页：[panel-ui.md](panel-ui.md)
- 测试、构建和发布：[package.md](package.md)
