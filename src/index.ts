/** 框架共用的 zod schema 构造器。 */
export { z } from 'zod'
/** 可通过声明合并扩展的插件服务类型表。 */
export interface Services extends Record<never, never> {}
export { createApp } from './bootstrap.ts'
export type {
  Adapter,
  AdapterDefinition,
  AdapterHost,
  BeforeSend,
  BotInfo,
  Delivery,
  OutgoingMessage,
  PreparedOutgoing,
  QrConnectionSetup,
  QrSetupChallenge,
  QrSetupUpdate,
  UpgradeHandler,
} from './core/adapter.ts'
export { defineAdapter } from './core/adapter.ts'
export { App } from './core/app.ts'
export type {
  Bot,
  BotCapabilities,
  ForwardMessage,
  ForwardNode,
  GroupInfo,
  GroupMemberInfo,
  MessageInfo,
  MessageTarget,
  MessageThread,
  SendResult,
  ThreadTarget,
  UserInfo,
} from './core/bot.ts'
export { BotRegistry, sendTo, supports } from './core/bot.ts'
export type { CapabilityGap, CapabilityRequirements, Compatibility } from './core/capabilities.ts'
export { compatibility } from './core/capabilities.ts'
export type { CommandDefinition, OptionDefinition, OptionSettings } from './core/command/builder.ts'
export { CommandBuilder } from './core/command/builder.ts'
export type { ArgumentSettings, ArgumentType } from './core/command/declaration.ts'
export { formatUsage } from './core/command/parse.ts'
export type { CommandAction, CommandArgs, CommandContext, OptionValue } from './core/command/types.ts'
export { interpolateConfigValues, loadConfig } from './core/config/load.ts'
export {
  type CommandOverride,
  type Config,
  commandOverrideSchema,
  configSchema,
} from './core/config/schema.ts'
export { writeConfigValue } from './core/config/write.ts'
export type { ConnectionConfig, ConnectionState } from './core/connections.ts'
export {
  type DeliveryCode,
  DeliveryError,
  type DeliveryFailure,
  type DeliveryOutcome,
} from './core/delivery.ts'
export type { ApiCall, ApiInterceptor } from './core/dispatch/api.ts'
export { Dispatcher } from './core/dispatch/dispatcher.ts'
export type { DispatchTrace, TraceStep } from './core/dispatch/trace.ts'
export type {
  AccessFilter,
  DispatchEvent,
  Disposer,
  EnabledFilter,
  MatchHandler,
  MatchPattern,
  Middleware,
  Scope,
} from './core/dispatch/types.ts'
export { groupKeyOf } from './core/dispatch/types.ts'
export {
  ApiTimeoutError,
  CommandConflictError,
  ConfigError,
  NoBotOnlineError,
  NotConnectedError,
  PluginConfigError,
  PluginError,
  QrSetupError,
  SendBlockedError,
  SendQueueFullError,
  UnsupportedError,
} from './core/errors.ts'
export type {
  AnyEvent,
  BaseEvent,
  BotOfflineEvent,
  BotOnlineEvent,
  DialogueOptions,
  DispatchTraceEvent,
  EventMap,
  FriendRequestEvent,
  GroupInviteRequestEvent,
  GroupJoinRequestEvent,
  GroupRequestEvent,
  GroupSession,
  KnownNoticeEvent,
  MemberJoinEvent,
  MemberLeaveEvent,
  MemberMuteEvent,
  MemberNoticeEvent,
  MemberRoleEvent,
  MemberUnmuteEvent,
  MessageRecallEvent,
  MessageSentEvent,
  MetaEvent,
  NoticeEvent,
  PlatformNoticeEvent,
  PokeEvent,
  PrivateSession,
  PromptOptions,
  RequestEvent,
  Session,
  SessionInit,
  SessionServices,
} from './core/event/index.ts'
export { createSession, stripLeadingMention } from './core/event/index.ts'
export type {
  ProgressHandle,
  ProgressMode,
  ProgressOptions,
  ProgressProvider,
  ProgressTransport,
} from './core/event/progress.ts'
export { ProgressClosedError } from './core/event/progress.ts'
export type { ActorIdentity, BotIdentity } from './core/identity.ts'
export { actorIdentitySchema, botIdentitySchema, botKey } from './core/identity.ts'
export type {
  InteractionCard,
  InteractionDispatchResult,
  InteractionInput,
  InteractionProvider,
  InteractionRuntime,
  InteractionStart,
  InteractionView,
  PersistentFormField,
  PersistentFormFields,
  PersistentInteractionContext,
  PersistentInteractionEvent,
  PersistentInteractionHandle,
  PersistentInteractionHandler,
  PersistentInteractionKind,
  PersistentInteractionRecord,
  PersistentInteractionState,
  PersistentTargetOptions,
  SessionUi,
  UiChoiceOptions,
  UiFormField,
  UiFormFields,
  UiFormOptions,
  UiFormValue,
  UiMenuItem,
  UiMenuOptions,
  UiMultiSelectOptions,
  UiOption,
  UiOptions,
  UiPage,
  UiPaginateOptions,
  UiPollHandle,
  UiPollOptions,
  UiPollSnapshot,
  UiPollVote,
  UiResult,
  UiTerminalStatus,
} from './core/interaction/types.ts'
export {
  createLogger,
  getRecentLogs,
  type LogLevel,
  type LogRecord,
  type LogSubscriber,
  logger,
  subscribeLogs,
} from './core/logger.ts'
export type {
  KnownSegment,
  MediaErrorCode,
  MediaFormat,
  MediaKind,
  MediaListOptions,
  MediaMessageInfo,
  MediaMessageResolver,
  MediaReadOptions,
  MediaReadResult,
  MediaReadSource,
  MediaRef,
  MediaSession,
  MediaSourceName,
  MediaSourceReader,
  MediaSourceStream,
  MediaStream,
  Message,
  Segment,
  Sendable,
  TextStyle,
  UnknownSegment,
} from './core/message/index.ts'
export {
  isSegment,
  MediaError,
  normalizeSendable,
  plainText,
  seg,
} from './core/message/index.ts'
export type { Permission, Rule } from './core/permission.ts'
export { perm } from './core/permission.ts'
export {
  type BusinessEvent,
  type BusinessEventDefinition,
  BusinessEventError,
  type BusinessEventOptions,
  type BusinessEventReport,
  type BusinessEventResult,
  type BusinessEvents,
  type BusinessSubscriptionOptions,
  defineBusinessEvent,
} from './core/plugin/business-event.ts'
export { Context, type FilteredContext } from './core/plugin/context.ts'
export type {
  PluginCredentialFilter,
  PluginCredentialGroup,
  PluginCredentialGroups,
  PluginCredentialInfo,
  PluginCredentials,
  PluginCredentialValue,
} from './core/plugin/credentials.ts'
export { definePlugin, type PluginDefinition } from './core/plugin/definition.ts'
export { PluginManager } from './core/plugin/manager.ts'
export type {
  MisfirePolicy,
  PlanRule,
  PlanTick,
  RepeatOptions,
  SkippedRange,
  TaskSchedule,
} from './core/plugin/recurrence.ts'
export type { PlanAction, PlanHandle, PlanQuery, TaskOccurrence, TaskPlan } from './core/plugin/task-plans.ts'
export type {
  TaskAttempt,
  TaskHandle,
  TaskHandler,
  TaskOptions,
  TaskOutcome,
  TaskPolicy,
  TaskQuery,
  TaskRecord,
  TaskRegistrationOptions,
  TaskState,
} from './core/plugin/tasks.ts'
export { TaskConflictError } from './core/plugin/tasks.ts'
export type {
  PanelPageOptions,
  PluginCatalogEntry,
  PluginState,
  PluginStateEvent,
  ServiceConsumer,
} from './core/plugin/types.ts'
export type { CooldownScope } from './core/ratelimit.ts'
export {
  type AccessEntry,
  type AccessList,
  type AccessSubject,
  KVStore,
  Storage,
} from './core/storage/index.ts'
export { formatTarget, parseTarget, type Target, targetSchema } from './core/target.ts'
export { type Duration, parseDuration } from './core/utils/duration.ts'
export { LruSet } from './core/utils/lru.ts'
export type { HistoryChannel, HistoryMessage, HistoryQuery, HistoryService } from './plugins/history.ts'
export { HttpError, type HttpInit, type HttpService } from './plugins/http.ts'
export type {
  NotificationInput,
  NotificationLevel,
  NotificationResult,
  NotificationService,
} from './plugins/notifications/index.ts'
