# AsaBot 插件开发指南

面向插件作者：从第一个能跑的插件，到带面板页、测试和发布。示例只使用 `@asabot/core`、`@asabot/core/testing` 和 `@asabot/panel-ui` 的公开 API。需要 Node.js 24 或更高版本。

如果你要改框架本身（核心、适配器、控制台），看 [DESIGN.md](../DESIGN.md)；贡献流程和仓库规范在 [CLAUDE.md](../../CLAUDE.md)。

## 阅读路线

| 你要做的事 | 读 |
| --- | --- |
| 写出第一个插件 | [plugin.md](plugin.md#最小骨架) |
| 加命令、事件、多轮对话 | [plugin.md](plugin.md#常用配方) |
| 读取消息和引用中的附件 | [plugin.md](plugin.md#入站媒体) |
| 进度更新和增量回复 | [plugin.md](plugin.md#渐进式回复) |
| 存数据 | [plugin.md](plugin.md#kv-与迁移) |
| 定时任务和持久任务 | [plugin.md](plugin.md#定时与持久任务) |
| 提供服务或使用别人的服务 | [plugin.md](plugin.md#服务) |
| 查询其他插件或做插件选择框 | [plugin.md](plugin.md#查询其他插件) |
| 管理 webhook、API key 等凭据 | [plugin.md](plugin.md#插件凭据) |
| 给插件加面板页 | [panel-ui.md](panel-ui.md) |
| 面板页的动效 | [motion.md](motion.md) |
| 测试、打包、发布 | [package.md](package.md) |
| 查完整 API 和逐项说明 | [README「开发插件」](../../README.md#开发插件) |

## 插件与框架的边界

```mermaid
flowchart LR
  E[平台事件] --> F[框架分发]
  F --> P[你的插件]
  P -->|返回值或 ctx.send| S[发送到平台]
  U[面板] -->|asabot.json| R[ctx.panel.route]
  P --> K[store / db / tasks / services]
```

- 插件是运行在 AsaBot 主进程内的 ESM 模块，入口默认导出 `definePlugin(...)`。
- 框架负责协议、分发、权限、冷却、发送与能力降级；插件只处理业务。
- 插件注册的资源（命令、监听器、定时器、路由、面板页）随插件卸载自动回收。
- 插件与宿主同权限运行，没有沙箱；面板页是插件唯一的沙箱环境。
- 文件插件默认放在 `plugins/`（`pluginLoader.dirs` 的默认值），可以在面板上传 `.ts`、`.js` 或包含 `index.ts` / `index.js` 的 zip；开发时热重载。
- npm 包从面板或 `/plugin install <包名>` 安装。
- 插件可以按机器人、按群启停；服务、定时器和持久任务是全局资源。

## 最小示例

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

保存为 `plugins/hello.ts`，启动后发送 `/hello 小明`。

## 从示例开始

- `plugins/echo.ts`：配置 schema、命令选项、冷却、成员加入事件。
- `plugins/guess.ts`：多轮对话、`store` 读写、子命令。
- `plugins/_examples/release-notifier.ts`：插件凭据、Bearer 鉴权、GitHub HMAC 验签。
- [适配器验收插件](../../plugins/_examples/adapter-check/index.ts) 通过 `plugins.adapter-check.config.groups` 限定 `platform`、`selfId`、`groupId`，每个字段都用字符串。发送 `/test` 查看命令，在话题中用 `/test task` 验证 30 秒和 60 秒两次投递，重启时复用原验收数据目录。
- `packages/create/templates/plugin/`：可发布 npm 包的完整结构。

在仓库根目录运行 `node --env-file-if-exists=.env.local plugins/_examples/adapter-check/run.ts`。Telegram 读取 `TELEGRAM_BOT_TOKEN`、`TELEGRAM_BOT_ID` 和 `TELEGRAM_GROUP_ID`，可从原群的迁移通知定位新群。Discord 读取 `DISCORD_BOT_TOKEN`、`DISCORD_BOT_ID`、`DISCORD_GUILD_ID` 和可选的 `DISCORD_CHANNEL_ID`，默认选服务器中按位置排序的第一个文字频道。可以只设置其中一个平台。请使用专用测试机器人、群和服务器。

验收进程使用 `config/adapter-check/` 保存独立数据，接管测试机器人的 Telegram 长轮询。Discord 使用 Gateway 接收交互时，在指定服务器注册或更新 `/asa`。配置外部交互地址时，在开启 Message Content 的测试频道直接发送普通文字命令。启动时会向测试频道发送一个小附件，通过 Gateway 接收后比对两种读取结果并删除测试消息。使用 `/asa` 时在 `command` 里填 `test media` 并附加文件，也可以回复附件发 `/test reply`。按 `Ctrl+C` 结束进程。

在 Telegram 群用个人身份发送 `/test button`，在 Discord 频道用普通消息发送 `!test button`。发起人可点击按钮或在原会话回复“是”“否”。从开始发出确认提示起，Telegram 等待 120 秒，Discord 等待 30 秒。终端按事件 ID 记录命令入站估算耗时、平台确认发送耗时、回执后等待时间及交互结果。Telegram 的消息时间精确到秒，平台回执表示 API 已接受消息，客户端实际显示时间由设备端确认。

## 插件作者需要遵守的规则

- 名称：`/^[a-z0-9][a-z0-9_-]*$/`，全局唯一，`core` 保留。
- 只从 `@asabot/core` 导入框架和 zod；平台专属能力从 `@asabot/core/onebot11` 等子路径导入，并用类型守卫判断。
- 不吞异常。框架会记录命令、事件和定时任务的异常；自己管理的异步流程要 catch，并用 `ctx.logger` 记录上下文；耗时操作响应 `ctx.signal`。
- 日志和错误信息不出现 token、密码或带 `access_token` 的 URL。
- 敏感值用 `credentials` 声明和 `ctx.credentials` 读取，不要写进插件配置或日志。
- 面板页静态文件公开，不放敏感数据；数据通过 `ctx.panel.route` 提供。
- npm 包把 `@asabot/core` 声明为 `peerDependencies`，不要打进产物。

## 文档关系

| 文档 | 用途 |
| --- | --- |
| 本目录 | 插件作者的操作指南与规范 |
| [README「开发插件」](../../README.md#开发插件) | 完整 API、配置和命令语法 |
| [DESIGN.md](../DESIGN.md) | 框架设计背景；查行为原因时读 |
| [panel-ui README](../../packages/panel-ui/README.md) | 组件包用法和可运行示例 |
