# AsaBot

AsaBot 是一个协议无关的 TypeScript 聊天机器人框架，支持 OneBot 11、飞书、企业微信、微信 ClawBot、QQ Claw、Telegram 和 Discord。

[更新记录与升级指南](CHANGELOG.md)

## 特性

- 协议无关：每个适配器可以配置多条独立连接。
- 插件热重载：修改插件后自动加载，开发无需反复重启。
- 命令系统：支持参数、选项、权限、冷却和多轮对话。
- Web 面板：首次设置、管理机器人与插件、查看日志和调试消息。
- 插件市场：搜索、安装和管理 npm 插件包。
- 消息与存储：统一消息段、能力降级、SQLite 存储和定时任务。
- 飞书企业自建应用：长连接、多账号、私聊、群聊与话题，支持原生媒体、卡片表单、历史、转发和常用群管理。配置与权限见 [飞书接入](docs/FEISHU.md)。
- 企业微信智能机器人：API 长连接，无需公网回调，支持私聊、群内 @、主动推送、媒体、流式回复和模板卡片。见 [企业微信接入](docs/WECOM.md)。
- 微信 ClawBot：扫码授权，无需 OpenClaw 或公网回调，支持私聊、媒体和语音接收。操作与能力见 [微信 ClawBot 接入](docs/WEIXIN-CLAWBOT.md)。
- QQ Claw 使用 QQ 机器人开放平台，可扫码或填写 AppID 和 AppSecret，支持 WebSocket、Webhook、单聊、群聊、频道、原生按钮、媒体和单聊流式回复。[QQ Claw 接入与消息额度](docs/QQ-CLAW.md)
- Telegram 通过 Bot API 长轮询接收私聊、群聊、论坛话题和频道帖，支持内联按钮、入群审批、成员管理、消息反应和原生投票更新。[Telegram 接入](docs/TELEGRAM.md)
- Discord 通过 Gateway 接收私信、频道与线程消息，支持斜杠命令、原生组件、消息变更、反应、投票和服务器成员管理。[Discord 接入](docs/DISCORD.md)

## 快速开始

需要 Node.js **24 或更高版本**和 npm：

```sh
npm create @asabot@latest
cd asabot-bot
npm install
npm run dev
```

按提示选择 bot 模板和目录；使用自定义目录时，将上面的 `cd` 改为对应路径。首次启动后打开 <http://127.0.0.1:5140>，输入终端显示的一次性设置码并设置面板密码，再到「机器人 → 连接」添加平台连接。框架管理员在「设置」中添加，机器人管理员在具体机器人的设置中添加。`npm run dev` 会开启插件热重载，正式运行使用 `npm start`。

默认数据保存在 `data/`，配置保存在 `asabot.config.yaml`。向导将面板密码写入配置文件，之后可以改成环境变量引用。更多连接和备份说明见 [部署文档](docs/DEPLOY.md)。

## 配置参考

完整配置及每项说明见 [asabot.config.example.yaml](asabot.config.example.yaml)。`asabot.config.yaml` 是默认配置文件，也可通过 `ASABOT_CONFIG` 环境变量或 `asabot start --config <path>` 指定其他路径，命令行参数优先。`asabot dev --config <path>` 强制开启插件热重载；`asabot --help` 显示用法，`asabot --version` 显示版本号。日志在 stdout 是终端时使用易读格式，重定向时输出 JSON。启动时从当前工作目录加载 `.env`；配置字符串支持 `${VAR}` 和 `${VAR:-默认值}`，未设置且没有默认值的变量会导致启动失败。

| 配置项 | 用途 |
| --- | --- |
| `log`、`timezone`、`dataDir`、`superusers` | 日志、时区、数据目录、框架管理员 `{ platform, selfId, userId }` 列表 |
| `command` | 前缀、@机器人触发方式，以及错误和权限提示 |
| `dispatch` | 处理器超时、忽略自身消息、prompt 默认和最大超时 |
| `connections` | 独立连接 `{ id, name, adapter, enabled, config }`，每条连接分别配置、启停与重连 |
| `adapterModules` | 已安装的外部适配器包名，启动时加载 |
| `pluginLoader` | 插件目录和热重载开关；`auto` 在 `NODE_ENV` 不是 `production` 时开启 |
| `packages` | 插件包目录、npm registry、npm 可执行文件和安装超时时间 |
| `plugins.<name>.enabled` | 插件全局开关，缺省为 `true`；关闭后在所有机器人上停用 |
| `plugins.<name>.defaultOnNewBots` | 新机器人的初始开关，首次安装时按插件声明填入，未声明则为 `false` |
| `plugins.<name>.config` | 对应插件的配置，字段由插件的 schema 定义 |
| `server` | HTTP 监听地址和端口、面板密码、对外 API token；密码或 token 为空时分别关闭对应功能 |

时长可以写毫秒数或 `10s`、`5m`、`1h30m` 等字符串。内置插件也使用 `plugins` 配置。通过管理命令修改全局插件开关时会写回配置文件；按群开关和访问控制保存在 SQLite 中。

每个飞书应用单独创建一条连接；OneBot 正向连接和反向监听也分别创建。反向监听可接入多个机器人，地址为 `ws://主机:5140/connections/<连接ID>/onebot/v11/ws`。旧的根配置 `adapters` 已移除，现有配置需改为 `connections`，详见示例配置。

框架会记住已识别的机器人账号。断线、停用连接或重启后，可以继续从「机器人」进入该账号，修改管理员、插件开关和配置。详情会显示最近上线时间；发送消息和刷新群列表需要机器人在线。删除连接或换号会解除原有的连接关联，账号和设置仍会保留。

在「机器人 → 选择机器人 → 设置」可保存面板别名，便于区分同一平台的多个账号。清空并保存后，面板恢复显示平台昵称或机器人 ID。别名只影响 AsaBot 面板上的显示名称。

## 开发和加载适配器

内置适配器在 `src/adapters/<平台>/` 独立实现，在 [内置注册表](src/adapters/index.ts) 加一项；公开平台能力时可增加 npm 子路径。第三方适配器可以独立开发成 ESM npm 包，不需要修改框架。通过 `@asabot/core` 导入 `defineAdapter` 和类型，默认导出适配器定义，声明 `id`、`platform`、名称、版本、连接方式、能力、配置 schema 以及 `create(config, host)`。驱动实现 `start()`、`stop()` 和 `reconfigure(config)`；框架在调用前校验配置，每条连接分别创建实例。见 [AdapterHost 契约](src/core/adapter.ts)。

驱动通过 host 注册和注销 Bot、发送事件及上报连接状态；通过 `prepareOutgoing`、`invokeApi` 接入统一发送钩子与 API 管线。被动 WebSocket 使用 `registerUpgrade`，框架自动加上连接 ID 路径前缀。停止时需要回收连接、监听器和在途请求。

配置中已含固定账号的适配器可在定义上声明 `accountId(config)`，从已校验配置中提取 Bot ID；框架据此查重，换号时重建驱动并隔离账号状态。扫码适配器还需声明 `setup: { kind: 'qr', start }`。`start(signal)` 返回用于本地生成二维码的 `content` 和 `poll(verifyCode?)`；申请和轮询均应响应 `signal` 取消。授权结果返回 `{ status: 'authorized', config, adminUserId? }`。框架负责扫码会话隔离、验证码提交和保存；面板只显示接入方式，不接收授权配置。可通过 `host.connection.store` 持久化本连接的私有状态。

在运行 AsaBot 的项目目录通过包管理器安装适配器包，再将真实包名加入 `adapterModules`，重启后即可在「适配器」页面查看并添加连接。适配器包和业务插件包使用各自的注册契约。

## 内置插件

`help`、`status`、`admin` 提供帮助、状态和管理命令；`http`、`history`、`long-message` 默认启用，可以在 `plugins.<name>.enabled` 中停用。

- `http` 提供 `fetch`、`json`、`text`、`buffer` 服务，支持代理、超时和响应体大小限制。需要缓存时可用 `ctx.store.set(key, value, { ttl: '1h' })`。
- `history` 记录收到和发出的消息及分发追踪，并提供按会话查询、搜索、分页和 JSONL 导出接口。默认保留 7 天、最多 100000 条消息，忽略调试台的 `virtual` 平台。
- `webhook-inbox` 提供[通知中心](#通知中心)，从 Webhook 和插件接收通知，按来源、凭据、分类和内容投递到指定的机器人会话。默认启用。
- `long-message` 对过长的纯文本消息优先使用合并转发；可配置为图片或分段发送，并为不同群覆盖配置。图片策略及不支持 Markdown 的平台可使用可选的 `render` 服务。

插件可以声明 `inject: ['http']` 或 `inject: ['history']`，然后通过 `ctx.inject('http')` 或 `ctx.inject('history')` 使用相应服务。完整默认配置见示例配置文件。

## 官方插件

`@asabot/plugin-ai` 为业务插件提供统一的对话、生图、语音合成和结构化决策服务。启用后，从「插件页面 → AI 管理」配置 API 渠道、模型、默认分配和白名单，查看来源、请求及用量。用法及本地构建见 [AI 插件文档](packages/plugin-ai/README.md)。

`@asabot/plugin-render` 将文本、Markdown 和 satori HTML 渲染为 PNG，也可通过配置 Chrome 或 Edge 使用网页截图。可在插件市场安装，或由超管发送 `/plugin install @asabot/plugin-render`。在插件中声明 `inject: ['render']` 后即可使用：

```ts
const render = ctx.inject('render')
const image = await render.markdown('# 你好\n\n- AsaBot\n- Markdown')
await session.send(seg.image(image))
```

字体、emoji、浏览器配置及完整服务 API 见 [render 插件 npm 页面](https://www.npmjs.com/package/@asabot/plugin-render)。

## 管理面板与对外 API

「机器人」分别展示账号和连接。连接尚未登录或登录失败时也会保留状态、异常及重试时间；进入机器人详情可管理该机器人的插件应用、群规则和管理员。「适配器」展示版本、来源、实现能力和配置字段。

插件详情包含概览、全局配置、命令、机器人和群组，可查看每台机器人的能力匹配与配置来源，并跳转到该插件的日志和任务。在「机器人」标签可设置该插件对新机器人的初始开关。全局启用后，只有机器人也启用了该插件，它的事件、命令、发送钩子、API 拦截及后台 Bot API 调用才会在该机器人上生效。插件实例、服务、定时器和任务调度仍是全局资源。

配置非空的 `server.panelPassword` 可启用面板，配置 `server.apiToken` 可启用对外 API；配置值可以用 `${ASABOT_PANEL_PASSWORD}` 等语法引用环境变量或 `.env`。两者相互独立；都为空且未配置反向 WebSocket 时不监听 HTTP 端口。默认地址为 `http://127.0.0.1:5140`。安装的框架包已包含面板，访问该地址即可。面板登录会创建 7 天有效的会话 cookie，进程重启后需要重新登录。

对外 API 使用 `Authorization: Bearer <token>`。例如，在设置 `ASABOT_API_TOKEN` 的 shell 中：

```sh
curl -H "Authorization: Bearer $ASABOT_API_TOKEN" http://127.0.0.1:5140/api/v1/bots
curl -X POST http://127.0.0.1:5140/api/v1/send \
  -H "Authorization: Bearer $ASABOT_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"target":{"platform":"onebot11","type":"group","id":"123456"},"message":"你好"}'
```

`target.type` 可为 `group` 或 `private`；`target.platform` 指定平台，可选的 `target.selfId` 指定账号，否则使用该平台第一个在线 Bot。也可以将目标写成 `"onebot11:group:123456"`。`message` 接受纯文本字符串或消息段数组，成功时返回 `{ "messageId": "..." }`。插件可以通过 `ctx.route(app => ...)` 注册 Hono 路由，地址为 `/plugins/<插件名>/...`；这些路由不使用面板登录鉴权，插件卸载后立即失效。

## 通知中心

1. 在「运维 → 通知中心 → 消息来源」创建来源，选择接入格式并绑定一个或多个入站凭据。可直接在编辑页生成或导入凭据。每个凭据只绑定一个来源。
2. 在「路由规则」添加条件和接收会话。在目标机器人及群组上启用 `webhook-inbox`。可用「目标组」复用会话，手动输入时使用完整的 `platform:selfId:group:id` 或 `platform:selfId:private:id`，也可选择已知话题。
3. 在「测试路由」选择来源、凭据和样例，检查标准化结果、每个条件和各会话的消息预览。模拟只读。确认发送测试消息后会立即发送到真实会话，跳过限流、去重、延时和汇总。测试记录单独标记。
4. 从来源复制接收地址，向 `POST /plugins/webhook-inbox/in/<来源 ID>` 发送 UTF-8 JSON。使用反向代理时需要公开该路径。通用 JSON 的最小请求体是 `{"content":"服务已恢复"}`，请求头使用 `Authorization: Bearer <入站凭据>`。

| 接入格式 | 鉴权和字段 |
| --- | --- |
| 通用 JSON | Bearer。支持 `title`、`content`、`category`、`level`、`tags`、`data`、`key`。级别依次为 `debug`、`info`、`warning`、`error`、`critical` |
| Gotify | Bearer、`X-Gotify-Key` 或 `token` 查询参数。`message` 为正文，`priority` 达到 5、8 时分别映射为警告、严重 |
| GitHub | 使用绑定凭据作为 Secret，按原始正文验证 `X-Hub-Signature-256`。事件名作为分类，交付 ID 用于去重，ping 仅应答 |
| Grafana | Bearer。提取告警标题、消息和标签，`firing`、`resolved` 等状态作为分类 |
| Uptime Kuma | 选择 JSON Webhook 并添加 Bearer 请求头。读取 `monitor.name`、`msg` 与 `heartbeat.status`，分类为 `up`、`down` 或 `monitor` |

自定义字段映射从原始 JSON 读取，支持 `alerts.0.labels.name` 等路径及表示整个值的 `$`。通用 JSON 中的 `data` 对象可供规则和模板使用，省略时使用原对象。正文最多 20000 字符，标题最多 200 字符，入站请求最多 64 KiB。可以通过 `Idempotency-Key` 或 `key` 提交幂等键。记录保留期间，同一来源、同一凭据下的重复键返回首次处理结果。

### 路由和投递

- 按列表顺序匹配，可拖动或使用菜单调整优先级。条件组及组内条件均支持全部满足、任意满足。正则使用 RE2 语法。星期和时间段采用框架时区，时间段包含开始时刻、不含结束时刻。无条件规则匹配所有通知，可放在最后作兜底。
- 规则可发送、忽略或执行同步 JavaScript。停止匹配会保留此前选中的目标。多条规则选中同一会话时采用第一条命中的内容。每条通知最多投递到 100 个会话。未匹配和忽略的通知可在「投递记录」中查询。
- 模板支持 `{{title}}`、`{{content}}`、`{{sourceName}}`、`{{level}}`、`{{category}}`、`{{tags}}`、`{{time}}`、`{{data.hostname}}` 等变量。可选纯文本、Markdown、图片和链接按钮，也可以按平台设置不同正文。图片和链接使用 HTTPS。
- 脚本入口为 `export default function route(event, state)`。`event.source` 为来源 ID，`event.credentialId` 为凭据 ID。返回 `{ targets: ['运维团队'], template: '告警', title: event.title, content: event.content }`，可以按名称或 ID 选择已有目标组与模板，省略字段沿用规则的设置。`{ action: 'skip' }` 跳过本条继续匹配，`{ action: 'ignore' }` 按忽略处理。每条脚本有 16 KiB 的持久 JSON 状态，修改脚本时重置。配置历史可回滚最近 30 个版本。
- 可按规则开启相同消息去重、限流、免打扰、短时合并或每日汇总。离线和限流可设 0 至 5 次自动重试。对于结果不明或部分送达的会话，核对回执后单独确认重试。
- 专用入口接收成功后，待投递返回 HTTP 202。响应中的 `id` 对应通知记录，`status`、`delivered`、`failed`、`pending` 反映当前进度。插件通过 [notifications 服务](docs/guide/plugin.md#向通知中心提交通知) 提交，来源标识为 `plugin:插件名`。

### 迁移原有 Webhook

内置插件沿用 `webhook-inbox` 和 `ingest` 凭据用途。外置文件插件 1.0.0、1.1.0 与内置版同时存在时，框架采用内置版。`/plugins/webhook-inbox/notify` 和 `/plugins/webhook-inbox/gotify` 保留原有的通知目标、机器人覆盖和标题前缀。可在「消息来源」关闭原有转发。

把原有凭据绑定到相应的通用 JSON 或 Gotify 来源后，原地址也会使用新规则。已绑定过的凭据解除绑定后需要重新绑定才能继续投递。新来源的专用地址只接受其绑定的凭据。

## 内置命令

`/help` 仅显示当前会话有权限且已启用的命令，`/help -p 2` 翻页，`/help echo` 查看详情。`/ping` 和 `/status` 用于检查响应与运行状态。

| 命令 | 权限 | 作用 |
| --- | --- | --- |
| `/plugin list` | 超管 | 查看插件状态和失败原因；`-p` 翻页 |
| `/plugin enable <name>`、`/plugin disable <name>`、`/plugin reload <name>` | 超管 | 管理全局插件 |
| `/plugin on <name>`、`/plugin off <name>` | 群主、群管理员或超管 | 在当前群开启或关闭插件；不能在群内关闭 `admin` |
| `/bot plugin on <name>`、`/bot plugin off <name>` | 机器人管理员或框架管理员 | 在当前机器人开启或关闭插件 |
| `/acl list` | 超管 | 查看访问控制列表；`-p` 翻页 |
| `/acl block user <用户>`、`/acl allow user <用户>` | 超管 | 屏蔽或允许用户，用户可用 ID 或 @用户 |
| `/acl block group [群]`、`/acl allow group [群]` | 超管 | 屏蔽或允许群；省略群 ID 时使用当前群 |
| `/acl remove <block\|allow> <user\|group> [目标]` | 超管 | 移除条目；对象为群且省略目标时使用当前群 |

黑名单优先；用户和群的白名单分别生效，某一维度为空时不限制该维度。超管始终通过访问控制，不能被命令加入用户黑名单。为避免把自己锁在外面，聊天中不能停用 `admin`（全局或按群都不行）；确需停用时修改配置文件中的 `plugins.admin.enabled`。

## 安装与管理插件

文件插件可以放入 `pluginLoader.dirs`，也可以在面板上传 `.ts`、`.js` 或包含 `index.ts` / `index.js` 的 zip。上传目录由 `pluginLoader.uploadDir` 指定，默认是第一个插件目录；压缩包里的文件会解压到以压缩包文件名命名的目录。上传请求最大 2 MB，解压后最大 5 MB。面板可重新扫描目录，超管也可发送 `/plugin scan`；扫描会发现新增和删除的插件，已修改的插件使用热重载或 `/plugin reload <name>`。

面板可以搜索、安装、升级和卸载 npm 插件包。超管可以使用 `/plugin install <包名>`、`/plugin update <包名>` 和 `/plugin uninstall <插件名>`；安装时加 `-f` 可跳过框架版本检查。面板的包操作使用 npm 包名，插件卸载和聊天命令使用插件的 `name`。包代码与框架运行在同一进程，拥有进程的完整权限，只安装信任的插件。

文件和包插件默认保存在对应插件目录及 `data/packages`。卸载默认保留配置和数据；选择清除数据或在聊天命令后加 `--purge` 会一并删除插件的配置、KV、迁移记录、群开关、迁移中创建的表及数据目录。内置插件不能卸载。

### 开发并发布插件包

插件包是普通 ESM npm 包，入口默认导出插件定义。示例 `package.json`：

```json
{
  "name": "asabot-plugin-example",
  "version": "1.0.0",
  "type": "module",
  "keywords": ["asabot-plugin"],
  "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } },
  "peerDependencies": { "@asabot/core": "^0.4.0" }
}
```

发布前将 TypeScript 编译成 JS 并附带 `.d.ts`，因为 Node 不会剥离 `node_modules` 中的 TypeScript。插件入口使用 `import { definePlugin } from '@asabot/core'`；运行时会连接当前框架实例。也可以运行 `npm create @asabot@latest -- --template plugin` 创建带构建和测试配置的插件项目。

要让插件市场和安装后的管理界面显示自定义图标，在 `package.json` 的 `keywords` 里加一条 `asabot-icon:` 声明，指向可公开访问的 HTTPS 图片（如 SVG 或 PNG）：

```json
{
  "keywords": ["asabot-plugin", "asabot-icon:https://assets.example.com/my-plugin.svg"]
}
```

两处使用同一条声明。没有声明、地址无效或图片加载失败时，面板显示默认的 `Package` 图标。

## 开发插件

面向插件作者的分步指南（插件功能、面板 UI、动效、测试与发布）见 [开发指南](docs/guide/README.md)。

### 最小插件

在 `plugins/hello.ts` 中编写：

```ts
import { definePlugin } from '@asabot/core'

export default definePlugin({
  name: 'hello',
  setup(ctx) {
    ctx
      .command('hello [name=朋友]')
      .description('打个招呼')
      .action(({ args }) => `你好，${args.name}！`)
  },
})
```

默认发现 `plugins/<name>.ts` 和 `plugins/<name>/index.ts`；文件默认导出 `definePlugin(...)` 的结果。顶层以 `_` 或 `.` 开头的文件和目录，以及 `*.test.*`、`*.spec.*`、`*.d.ts` 均被忽略。`name` 由小写英文字母、数字、`-` 和 `_` 组成且必须全局唯一，`core` 是保留名。插件可声明 `version`、`description`、`depends: ['其他插件名']` 和 zod 配置 schema；从 `@asabot/core` 导入 `z`。脚手架生成的 `plugins/hello.ts` 包含配置和命令示例。

文件插件可直接在 `definePlugin()` 中声明 `iconUrl: 'https://assets.example.com/my-plugin.svg'`。

### Context 一览

| API | 用途 |
| --- | --- |
| `ctx.name`、`ctx.config`、`ctx.logger` | 插件名、schema 解析后的只读配置、插件日志 |
| `ctx.on(name, handler)` | 观察事件，例如 `notice.member.join` |
| `ctx.middleware(fn, { priority })` | 注册中间件；调用 `next()` 才继续处理 |
| `ctx.command(declaration)` | 注册命令并链式设置选项、权限和 action |
| `ctx.match(pattern, handler, options)` | 按字符串、正则或函数匹配消息 |
| `ctx.filter(predicate)`、`ctx.platform(...names)` | 只在符合条件的事件中启用注册的处理器 |
| `ctx.configFor(session / bot / groupKey)` | 获取继承机器人与群覆盖并校验后的插件配置 |
| `ctx.route(app => ...)` | 注册插件的 Hono HTTP 路由，插件卸载时回收 |
| `ctx.panel.page`、`ctx.panel.route`、`ctx.panel.push` | 注册面板页面、受面板认证保护的数据接口和实时事件 |
| `ctx.cron`、`ctx.interval`、`ctx.timeout` | 注册定时任务 |
| `ctx.store`、`ctx.db`、`ctx.migrate(steps)` | 插件独立 KV、共享 SQLite 句柄、按插件版本管理的迁移 |
| `ctx.bot(selfId?)`、`ctx.bots` | 查找在线 Bot、列出 Bot；找不到在线 Bot 时 `ctx.bot()` 抛错 |
| `ctx.send`、`ctx.broadcast` | 向指定平台和会话主动发送或批量发送 |
| `ctx.beforeSend`、`ctx.interceptApi` | 处理出站消息或拦截 Bot API 调用 |
| `ctx.provide`、`ctx.provideScoped`、`ctx.inject`、`ctx.injectOptional` | 提供共享或按调用方绑定的服务，或注入已声明的服务 |
| `ctx.plugins.list()`、`ctx.plugins.get(name)` | 查询已发现插件的只读目录快照 |
| `ctx.credentials.list()`、`readAll({ group })`、`match(value, { group })`、`bearer(request, { group })` | 读取插件自己的凭据，并为自定义路由提供常用鉴权方式 |
| `ctx.dataDir`、`ctx.signal`、`ctx.onDispose(fn)` | 插件数据目录、卸载信号、自定义清理函数 |

观察者、命令、中间件、匹配器和定时任务随插件卸载自动回收。事件处理器应配合 `signal` 取消耗时操作；插件代码仍运行在主进程中。

### 选择其他插件

`ctx.plugins.list()` 和 `ctx.plugins.get(name)` 可以查询插件的名称、版本、描述、来源、状态以及提供和依赖的服务。目录包含停用和加载失败的插件；`provides` 只包含当前已注册的服务。`get` 在插件不存在时返回 `undefined`。

配置里的字符串可以在面板中显示为插件选择框。例如，只列出声明使用 `ai` 服务的插件：

```ts
const config = z.object({
  plugin: z.string().meta({
    title: '使用 AI 的插件',
    'x-asabot-options': { source: 'plugins', consumes: 'ai' },
  }).optional(),
})
```

省略 `consumes` 会列出所有已发现的插件。必需和可选服务依赖都能匹配。全局、机器人和群组配置保存的都是插件名；所选插件卸载后，原值仍保留并标记为不可用。运行时可以用 `ctx.plugins.get(name)` 判断它是否仍在目录中。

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

选项来自机器人、群组和最近会话，支持搜索；加 `platform` 可只列出某个平台的目标。选择器仍允许手动输入完整的 `platform[:selfId]:type:id`。

### 插件凭据

插件可通过 `credentials` 声明用途；每个用途提供稳定的 ID、面板显示标题和可选说明。面板可以按用途生成或导入多个凭据，也可以查看和撤销。框架生成的值是 32 字节随机值的 base64url 编码；导入值和密文都不写入普通日志，插件凭据使用 AES-GCM 加密后存入 SQLite，主密钥保存于 `data/plugin-credentials.key`。备份插件凭据时，必须同时保留这个主密钥；带有凭据密文但缺少密钥或密钥损坏的数据库不能解密凭据，也不能继续添加新凭据。

验证策略由插件自身的路由决定。下面的 Bearer 示例与面板共用 HTTP 服务，访问路径为 `POST /plugins/incoming-hook/notify`：

```ts
export default definePlugin({
  name: 'incoming-hook',
  credentials: { webhook: { title: 'Webhook' } },
  setup(ctx) {
    ctx.route((app) => app.post('/notify', async (c) => {
      if (!ctx.credentials.bearer(c.req.raw, { group: 'webhook' }))
        return c.json({ error: 'Invalid credential' }, 401)
      // 已验证；在此解析并处理请求。
      return c.body(null, 204)
    }))
  },
})
```

`ctx.credentials.list()` 只返回当前插件有效凭据的元数据。`ctx.credentials.readAll({ group })` 返回指定用途的有效原值，适用于 HMAC；`match` 做安全值比较，`bearer` 解析标准 Bearer 请求头。这些方法都按插件名隔离。移除用途不会自动删除凭据：框架会停用它们，让面板能显示并撤销；`/plugin uninstall` 默认保留凭据，清除插件数据时一并删除。插件运行在宿主进程中；该密钥保护的是数据库和面板默认返回值，不隔离可信插件代码。

完整的 `release-notifier` 部署密钥与 GitHub HMAC 验签示例见 [`plugins/_examples/release-notifier.ts`](plugins/_examples/release-notifier.ts)。

### 插件面板页面

插件可通过 `ctx.panel.page` 声明一个页面目录，通过 `ctx.panel.route` 注册数据接口。页面文件通过 `/plugin-pages/<插件名>/` 公开访问，不要在静态文件中存放敏感数据；需要鉴权的数据通过 `panel.route` 提供。面板启用时，这些接口位于 `/api/panel/ext/<插件名>/`，需要登录，修改请求也遵循面板的 CSRF 校验。

例如，`plugins/dashboard/index.ts`：

```ts
import { definePlugin } from '@asabot/core'

export default definePlugin({
  name: 'dashboard',
  setup(ctx) {
    ctx.panel.page({ title: '统计', icon: 'chart', root: new URL('./page/', import.meta.url) })
    ctx.panel.route((app) => app.get('/stats', (c) => c.json({ total: 42 })))
    // 需要通知页面时：ctx.panel.push('updated', { total: 42 })
  },
})
```

`plugins/dashboard/page/index.html`：

```html
<!doctype html>
<meta charset="utf-8">
<p id="stats"></p>
<script src="/plugin-pages/_sdk.js"></script>
<script>
  asabot.json('/stats').then((stats) => {
    document.querySelector('#stats').textContent = `总数：${stats.total}`
  })
</script>
```

`entry` 默认为 `index.html`。页面可用 `asabot.on('updated', handler)` 接收 `ctx.panel.push` 推送；SDK 还提供 `asabot.fetch`、`asabot.toast` 和 `asabot.theme`。页面、路由及推送入口随插件卸载失效。

React 插件可使用 [`@asabot/panel-ui`](packages/panel-ui/README.md) 复用控制台的组件和配色。共享包提供编译好的 CSS 和可运行的插件示例。iframe 填满控制台标题下方的剩余空间，使用 `PluginPageLayout` 可让工具栏固定、正文在插件内滚动。加载 SDK 后，在插件页内按 `Ctrl/⌘ + K` 可以打开控制台命令面板。

### 通知与请求事件

事件名按层级匹配：派发 `notice.member.join` 时，`notice`、`notice.member` 和 `notice.member.join` 的监听器都会收到事件。带群 ID 的通知受插件按群开关控制；通知的用户 ID 和群 ID 也参与访问控制。所有 ID 都是字符串。

| 事件名 | 主要字段 |
| --- | --- |
| `notice.member.join` | `groupId`、`userId`、`operatorId?`、`joinType`（`approve`、`invite` 或其他类型） |
| `notice.member.leave` | `groupId`、`userId`、`operatorId?`、`reason`（`leave`、`kick` 或其他原因） |
| `notice.member.mute` / `notice.member.unmute` | `groupId`、`userId`、`operatorId?`；禁言事件另有毫秒数 `duration` |
| `notice.member.role` | `groupId`、`userId`、`role`（`admin` 或 `member`） |
| `notice.message.recall` | `messageId`、原作者 `userId`、`operatorId?`、`groupId?` |
| `notice.poke` | 发起者 `userId`、`targetId`、`groupId?` |
| `request.friend` / `request.group.join` / `request.group.invite` | `userId`、`groupId?`、`comment`，可调用 `approve(remark?)` 或 `reject(reason?)` |

Telegram 默认订阅驱动支持的所有更新，`connections[].config.allowedUpdates` 可指定接收范围。Discord 将 `guildMembers` 和 `messageContent` 分开配置，均默认关闭。消息编辑走通知，编辑旧消息中的命令不会再次执行。平台字段可通过 `@asabot/core/telegram` 的 `isTelegramNotice` 和 `@asabot/core/discord` 的 `isDiscordNotice` 收窄。[插件事件](docs/guide/plugin.md)

Discord 应用配置了 **Interactions Endpoint URL** 时，斜杠命令和组件点击由该地址接收。AsaBot 连接时会提示冲突，跳过 `/asa` 注册并将 `session.ui` 切换为文字交互。[Discord 接入](docs/DISCORD.md)

例如，在插件的 `setup` 中欢迎新成员：

```ts
ctx.on('notice.member.join', async (event) => {
  await event.bot.sendGroup(event.groupId, `欢迎 ${event.userId}`)
})
```

未映射到通用事件的通知使用 `notice.<platform>.<type>[.<subType>]`，并提供 `platformType`、可选的 `subType` 和相关 ID。例如订阅 `notice.onebot11` 可接收 OneBot 11 的平台专属通知；其原始数据保存在 `raw` 中。

### 命令、参数与选项

```ts
ctx.command('repeat <text:rest>')
  .alias('复读一下')
  .description('重复消息')
  .option('times', '-n, --times <n:integer>', { default: 1, description: '重复次数' })
  .example('/repeat -n 2 你好')
  .action(({ args, options }) => {
    if (options.times < 1 || options.times > 5) return '次数必须在 1 到 5 之间'
    return Array.from({ length: options.times }, () => args.text).flat()
  })
```

命令路径在参数之前，例如 `plugin reload <name>`；最长路径优先。另行声明 `ctx.command('tool info')` 即可注册子命令，别名也可以是完整路径。`<name:type>` 表示必填，`[name:type]` 表示可选，`[name:integer=3]` 表示有默认值；省略类型时为 `string`。类型包括 `string`、`number`、`integer`、`posint`（正整数）、`natural`（非负整数）、`date`、`boolean`、`user`、`duration`、`image` 和 `rest`。`date` 按配置的 `timezone` 解析日期和时间，返回 `Date`；`<mode:on|off>` 声明枚举。`user` 接受单个非空用户 ID 或 @用户并返回 ID 字符串，`image` 接受图片段，`duration` 返回毫秒数，`rest` 返回保留非文本段的消息数组，只能放在最后。

参数通过 `.arg('count', { min: 1, max: 5, description: '次数' })` 设置约束，选项的第三个参数也支持 `min`、`max`、`pattern`、`validate` 和 `description`；`validate` 返回 `true` 或错误原因。正则匹配器的捕获组从 `ctx.match(/hello (\w+)/, ({ match }) => match?.[1])` 取得。

选项支持 `-n 2`、`--times 2`、`--times=2`；无参数选项可声明为 `.option('silent', '-s, --silent')`。选项与普通位置参数可以交错，但一旦开始读取 `rest`，之后都视为内容；`--` 也会结束选项解析。命令路径和别名区分大小写。action 返回字符串或消息段时，框架会发送它；返回 `undefined` 则不自动发送。

### Session、多轮对话、权限与冷却

`session.send(content)` 向当前会话发消息；`session.reply(content, { quote, at })` 默认引用原消息，可以关闭引用或在群内 @发送者。内容可为字符串、消息段或消息段数组，使用 `seg` 创建消息段。字符串按纯文本处理。

```ts
import { definePlugin } from '@asabot/core'

export default definePlugin({
  name: 'greet',
  setup(ctx) {
    ctx.command('greet').action(async ({ session }) => {
      const reply = await session.prompt('你叫什么名字？', { timeout: '30s' })
      if (!reply) return '等待超时'
      ctx.store.set(`name:${session.platform}:${session.userId}`, reply.text)
      return `你好，${reply.text}！`
    })
  },
})
```

`prompt` 默认等待同一会话中同一用户的消息，超时返回 `null`；可用 `scope: 'channel'` 等待会话中的任意用户，或用 `filter` 筛选。插件卸载和框架关闭会中止等待。输入会被 prompt 消费，不再进入命令或匹配器；观察者仍会收到事件。

使用 `.permission('superuser')`、`.permission('group.owner')`、`.permission('group.admin')` 或 `perm` 组合规则限制权限；群主通过管理员检查，超管通过内置角色检查。`.scope('group')` 和 `.scope('private')` 限制会话类型。`.cooldown('10s', { scope: 'user' })` 支持 `user`、`group` 和 `global`，超管不受冷却限制。

### 能力与消息段

`supports(bot, feature)` 可检查 Bot 是否原生支持某种消息段或方法；发送时框架会自动把不支持的段降级，例如图片变成 `[图片]`、Markdown 变成纯文本。平台专属段使用 `onebot11:json` 这样的命名空间。

```ts
import { seg, supports } from '@asabot/core'

const message = [seg.text('标题', ['bold']), seg.markdown('**内容**'), seg.button('打开', { link: 'https://example.com' })]
if (supports(session.bot, 'button')) ctx.logger.info('支持原生按钮')
await session.send(message) // 不支持按钮时降级为“打开: https://example.com”
```

`seg.button('执行', { command: '/help' })` 创建命令按钮，不支持时降级为“执行：发送 /help”。

### 入站媒体

消息中的附件通过 `session.media` 按需枚举和读取，不需要插件解析平台字段。命令图片参数保留原消息中的媒体引用：

```ts
ctx.command('inspect <image:image>').action(async ({ session, args, signal }) => {
  const image = await session.media.read(args.image, {
    maxBytes: 8 * 1024 * 1024,
    signal,
  })
  return `收到 ${image.mediaType} 图片，共 ${image.size} 字节`
})
```

`session.media.list({ source: 'message' | 'reply' | 'all', kind })` 返回当前消息或引用消息中的附件引用；默认只枚举当前消息，不会下载。`read(refOrSegment, options)` 返回字节、MIME 类型、文件名和实际大小。引用消息只展开一层，框架会核对其聊天和话题归属。`open(refOrSegment, options)` 返回带 `chunks` 和 `close()` 的读取器，提前结束循环、处理器结束或取消时会关闭资源。OneBot 和飞书可以直接分块下载，企业微信和微信需先完成解密或转码后再交付分块。

缺省总超时为 30 秒、单个附件最多 20 MiB，适配器可设置更低的平台上限。`options` 可传 `signal`、`timeout`、`maxBytes` 和 `format: 'original' | 'wav'`。WAV 转换只在支持该能力的机器人上可用。错误使用 `MediaError.code`，包括 `UNSUPPORTED`、`INVALID_REF`、`EXPIRED`、`UNAVAILABLE`、`TOO_LARGE`、`TIMEOUT`、`DECODE_FAILED` 和 `DOWNLOAD_FAILED`。

### 跨平台交互

`session.ui` 提供 `confirm`、`select`、`multiSelect`、`form`、`paginate`、`carousel`、`menu` 和 `poll`。飞书、企业微信、QQ Claw、Telegram 和 Discord 按控件能力使用原生卡片或组件，OneBot 11、微信及超出平台限制的组件使用文字。调试台默认模拟卡片，打开纯文本开关可检查文字步骤。

单人组件接受 `timeout`、`signal` 和 `allowedUsers`。默认由发起者操作。`status === 'submitted'` 时读取 `value`、`actor` 和 `interactionId`，其他状态有 `cancelled`、`expired`、`replaced`、`invalid`。确认返回 `false` 表示明确否决。选项用 `{ id, label, value }` 定义，平台按 ID 回传，插件获得原始类型的值。多人投票返回可调用 `snapshot()` 和 `close()` 的句柄，`await handle.result` 得到最终计票。

### 渐进式回复

```ts
const reply = await session.progress('正在处理…', { signal })
await reply.update('已读取输入，正在生成结果…')
await reply.append('补充的增量')
await reply.finish('完整的最终正文')
```

`session.progress()` 提供可更新的回复句柄，`session.stream(deltas, options?)` 消费 `AsyncIterable<string>` 并自动完成。`update()` 替换当前状态，`append()` 追加正文，`finish(text?)` 返回最终 `SendResult`。`mode` 表示实际路径，取 `stream`、`edit`、`typing` 或 `final`。缺省每 500 毫秒至多更新一次，累计正文最多 1 MiB。企业微信和 QQ Claw 单聊使用原生流式回复，飞书、Telegram 和 Discord 编辑已发消息，微信 ClawBot 显示输入状态，其他场景最终投递一次完整正文。处理器结束、取消或插件卸载会关闭活动回复。

### 主动发送

`Target` 包含 `platform`、`type`、`id` 和可选的 `selfId`、`thread`。`session.target` 是当前会话的完整地址；要让后台任务发回飞书原话题，可以保存这个对象再交给 `ctx.send`。`formatTarget` 与 `parseTarget` 可在对象和字符串之间转换，普通会话格式为 `platform[:selfId]:type:id`，话题格式见 [飞书接入](docs/FEISHU.md#话题)。`targetSchema` 可用于插件配置。

发送失败可用 `error instanceof DeliveryError` 识别。`code` 区分离线、限流、会话不可用、回执超时等，`outcome` 区分确定未发出（`not_sent`）、结果未知（`unknown`）和部分已送达（`partial`）。错误包含目标 `target`，部分成功时包含 `confirmedMessageIds`。面板发送接口和 `POST /api/v1/send` 返回相同字段。

```ts
import { formatTarget, parseTarget, type Target } from '@asabot/core'

const target: Target = { platform: 'onebot11', type: 'group', id: '123456' }
await ctx.send(target, '定时提醒')
const results = await ctx.broadcast([formatTarget(target), parseTarget('onebot11:private:42')], '通知')
for (const result of results) if (result.error) ctx.logger.warn({ err: result.error }, '发送失败')
```

批量发送按顺序进行，单个目标失败会记入对应结果；可传 `{ interval: 1000 }` 设置发送间隔，单位为毫秒。

### 可选服务

在插件定义中用 `inject: { required: [...], optional: [...] }` 声明服务，必需服务缺失时插件等待服务恢复，可选服务缺失时正常加载。可选服务出现、消失或重载时，使用方会自动重载。

```ts
export default definePlugin({
  name: 'shop',
  inject: { optional: ['coins'] },
  setup(ctx) {
    const coins = ctx.injectOptional('coins') // 服务实例或 undefined
    ctx.logger.info({ hasCoins: coins !== undefined }, '服务状态')
  },
})
```

### API 拦截

`ctx.interceptApi` 按优先级从高到低执行；可修改 `call.args`、等待 `next()` 后修改结果，或直接返回模拟结果。拦截器内部调用 Bot API 不会再次进入拦截器，插件卸载时自动移除。

```ts
ctx.interceptApi(async (call, next) => {
  if (call.method === 'sendGroup' && call.args[0] === '旧群') call.args[0] = '新群'
  return next()
}, { priority: 10 })
```

### 插件间业务事件

从 `@asabot/core` 导入 `defineBusinessEvent` 和 `z`。用 `defineBusinessEvent('signup.completed.v1', z.object({ seats: z.number().int().positive() }))` 声明契约。`signup` 插件调用 `await ctx.events.emit(completed, { seats: 2 })`，其他插件通过 `ctx.events.on(completed, (event, signal) => …)` 订阅。返回的注销函数可重复调用。`report.results` 按注册顺序列出各订阅插件、耗时和状态。

消息处理期间自动继承操作者和会话。后台发布可传第三个参数 `{ target }`，目标需包含机器人账号。订阅可选 `{ scope: 'target' | 'global' | 'all', timeout: '5s' }`，默认接收两种作用域。事件数据使用只读 JSON，字段与两端 schema 必须一致。

### 存储与定时任务

`ctx.task` 返回的句柄也支持周期计划。`job.repeat(payload, { key, target: session.target, schedule: { cron: '0 8 * * *', timezone: 'Asia/Shanghai' } })` 返回计划 ID。固定间隔使用 `{ every: '2h', anchor: Date.now() }`。同一插件、任务名和逻辑键重复登记同一份定义会保留原进度。`startAt` 包含起点，`endAt` 排除终点。

`getPlan(key)`、`listPlans(query)` 和 `preview(options, count)` 可查询计划和预览时刻。`pause(key)` 暂停生成，`resume(key)` 从当前时间恢复，`skipNext(key)` 跳过下一次。`runNow(key, requestId)` 创建独立手动实例，同一请求 ID 去重 24 小时。`removePlan(key)` 取消排队中的实例并移除计划。控制台「任务中心 → 周期计划」可查看执行记录和跳过原因。

`ctx.store.set('key', value, { ttl: '1h' })` 保存可 JSON 序列化的值，`ctx.store.get<T>('key')` 读取，另有 `delete(key)` 和 `keys(prefix?)`。每个插件有独立命名空间。

需要 SQL 时，在 `setup` 中按顺序追加迁移步骤，并使用参数化查询。下例属于名为 `scores` 的插件：

```ts
ctx.migrate([
  'CREATE TABLE p_scores_best (user_id TEXT PRIMARY KEY, score INTEGER NOT NULL)',
])
ctx.db.prepare('INSERT OR REPLACE INTO p_scores_best (user_id, score) VALUES (?, ?)')
  .run(session.userId, 3)
```

迁移按插件记录已执行版本，只执行新增步骤；约定表名以 `p_<插件名>_` 开头。建表应通过 `ctx.migrate`，框架记录迁移创建的表的归属，清除插件数据时才会删除这些表；直接通过 `ctx.db.exec` 创建的表不会被自动清除。`session` 在上例中来自命令或事件处理器。

定时任务可以用 `ctx.cron('0 9 * * *', fn)`、`ctx.interval('10m', fn)` 或 `ctx.timeout('30s', fn)`。回调接收 `AbortSignal`，插件卸载时信号会中止并自动停止任务；同一任务上次尚未结束时会跳过本次，任务异常会记录日志。cron 默认使用配置的 `timezone`，也可用第三个参数 `{ timezone: 'Europe/London' }` 单独指定。

需要重启恢复和执行历史的一次性任务使用 `ctx.task`：

```ts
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

`at` 与 `delay` 二选一；同键 schedule 替换旧任务并等待旧回调退出。自动重试默认关闭，超时与取消通过 `signal` 协作。`get(key)` 查看最新状态，`attempts(key)` 查看执行历史，`retry(key)` 重试失败任务，`cancel(key)` 取消未完成任务。处理器在插件 setup 成功后开始执行；中断后恢复采用至少一次语义，涉及外部副作用时应自行保证幂等。全局默认并发 4，终态历史保留 7 天、最多 10000 条。

Web 面板的「任务中心」支持筛选、分页、查看参数和执行历史、取消未完成任务与重试失败任务。参数中的凭据字段会脱敏；定时器 `cron/interval/timeout` 不进入任务中心。

任务的投递错误会记录在详情和执行历史里。已配置自动重试的任务会对确定未发出的离线或限流错误按原策略重试；部分送达或结果未知时，先在目标会话核对，再从面板确认重试。程序化重试通过 `retry(key, { confirmDelivery: true })` 明确确认。

### 机器人、群开关与热重载

插件可以在 `definePlugin` 中声明 `defaultOnNewBots: true`。首次安装时用声明初始化「新机器人默认启用」，未声明时初始为关闭。之后管理员可以在面板或配置文件中修改这个开关，插件更新或重载会保留已保存的值。框架在账号首次登记时保存当时的开关；插件后来安装时可在已有机器人上手动启用。调整新机器人的默认值、重启或重连都不会改掉已有机器人的选择，「恢复初始设置」将本机器人上的手动开关恢复到登记时的状态。调试台仍可测试全局启用的插件。

升级时，框架根据已保存的机器人管理员、插件覆盖或消息记录识别已有账号，并保留其原有开关；没有这些记录的账号会在首次登记时采用新默认值。

插件可在 `definePlugin` 中声明平台能力要求，例如：

```ts
capabilities: {
  required: { actions: ['sendForward'] },
  optional: { segments: ['image'], textStyles: ['bold'] },
},
```

面板按机器人的实际能力展示缺失的必须和可选项；这些声明用于兼容性提示，仍可启用和执行。服务依赖 `inject.required` 缺失则阻止加载，普通插件依赖 `depends` 用于加载顺序和级联重载。平台应用是否获得具体权限，仍在平台侧配置。

`ctx.platform('onebot11').filter(event => groupKeyOf(event) === 'onebot11:10000:group:123').command('hello')` 只在指定机器人和群生效；`groupKeyOf` 从 `@asabot/core` 导入，过滤条件可以链式组合。过滤上下文支持注册观察者、中间件、命令和匹配器，资源仍随插件卸载回收。

声明配置 schema 的插件可以调用 `ctx.configFor(session)`、`ctx.configFor(bot)`，或传入 `platform:selfId:group:groupId` 群键。配置按全局原始输入 → 机器人覆盖 → 当前机器人的群覆盖递归合并，对象逐字段合并，数组整体替换，最后执行 schema 解析与默认值填充；私聊也应用机器人覆盖。`ctx.config` 始终是全局配置。保存父级配置会先校验所有受影响的子级，有任何校验失败则不写入；清除覆盖即可恢复继承。

群主、群管理员、机器人管理员或框架管理员可在群内发送 `/plugin off echo` 和 `/plugin on echo`，只影响当前机器人在该群的行为。机器人管理员可用 `/bot plugin off echo` 和 `/bot plugin on echo` 管理本机器人。全局启停、安装与卸载由框架管理员操作；`Session.isSuperuser` 对应框架管理员，`Session.isBotAdmin` 和 `bot.admin` 对应机器人管理权限。

默认在非 production 环境监听插件目录，修改入口及其相对导入的文件后自动重载；也可用 `/plugin reload <name>` 手动重载。新代码导入失败时旧实例继续运行；删除入口文件会卸载插件并将其从列表中移除，依赖它的插件进入 failed 状态，入口恢复后自动重新协调。Node 的 ESM 缓存不能清除，频繁热重载会保留旧模块并逐渐增加内存占用，长时间开发后可重启进程。

### 测试插件

`@asabot/core/testing` 的 `createTestApp` 使用进程内虚拟适配器和临时数据库，不连接网络。下面的测试对应上面的 `plugins/hello.ts`：

```ts
import { createTestApp } from '@asabot/core/testing'
import { expect, it } from 'vitest'
import hello from '../plugins/hello.ts'

it('打招呼', async () => {
  const t = await createTestApp({ plugins: [hello] })
  try {
    expect(await t.say('/hello 小明')).toEqual(['你好，小明！'])
  } finally {
    await t.dispose()
  }
})
```

`say` 默认模拟群 `10` 中用户 `20` 的消息，可传 `{ group: 'room-a', user: 'user-a', role: 'admin' }`，或用 `{ group: null }` 模拟私聊。返回值是本次发送内容的数组；测试结束调用 `dispose()`。也可传 `pluginDirs` 加载目录、传 `config` 覆盖配置，使用 `t.app` 和虚拟适配器 `t.mock` 检查状态或模拟通知。测试 OneBot 协议时可从 `@asabot/core/onebot11/testing` 导入 `MockOneBot`。

消息段通过 `seg.at(id)`、`seg.audio(file)` 等构造，平台专属消息段使用平台命名空间。需要 OneBot 专属能力时，从 `@asabot/core/onebot11` 导入 `isOneBot`、`parseCQ`、`toCQ`、`ApiError` 和相关类型；字符串始终作为纯文本发送。`createTestApp` 不接受外部适配器配置，可通过 `capabilities` 模拟能力较弱的平台。

## 部署

Docker、Compose、反向代理、备份与升级步骤见 [部署文档](docs/DEPLOY.md)。

## 仓库开发

```sh
pnpm install
pnpm dev
pnpm test
```

其他检查命令：`pnpm typecheck`、`pnpm lint`；构建发布用框架代码使用 `pnpm build:lib`。
