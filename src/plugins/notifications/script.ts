import { getQuickJS, shouldInterruptAfterDeadline } from 'quickjs-emscripten'
import { z } from 'zod'
import { redactText } from '../../core/utils/redact.ts'
import type { NotificationEvent, Rule } from './contracts.ts'
import { check, NotificationError } from './schema.ts'

const resultSchema = z.strictObject({
  action: z.enum(['send', 'skip', 'ignore']).optional(),
  targets: z.array(z.string().min(1)).max(100).optional(),
  template: z.string().min(1).optional(),
  title: z.string().max(200).optional(),
  content: z.string().trim().min(1).max(20000).optional(),
})
const output = z.strictObject({ result: resultSchema, state: z.record(z.string(), z.json()) })
export type ScriptResult = z.output<typeof resultSchema>
export type ScriptEngine = Awaited<ReturnType<typeof getQuickJS>>
export async function engineFor(rules: Rule[]) {
  if (rules.some((r) => r.action === 'script')) return getQuickJS()
}

// Each evaluation uses a fresh WASM heap and globals. No host callbacks or module loader.
function evaluate(engine: ScriptEngine, script: string, deadline: number) {
  try {
    return engine.evalCode(script, {
      memoryLimitBytes: 8 * 1024 * 1024,
      maxStackSizeBytes: 256 * 1024,
      shouldInterrupt: shouldInterruptAfterDeadline(deadline),
    })
  } catch (error) {
    const failure = z.object({ message: z.string(), name: z.string().optional() }).safeParse(error)
    const message = failure.success
      ? failure.data.message
      : typeof error === 'string'
        ? error
        : '无法执行路由脚本'
    const label = failure.data?.name === 'SyntaxError' ? '脚本语法错误' : '脚本错误'
    throw new NotificationError(
      message === 'interrupted' ? '脚本执行超时' : `${label} · ${redactText(message).slice(0, 240)}`,
    )
  }
}
function expression(code: string) {
  const source = code
    .trim()
    .replace(/^export\s+default\s+/, '')
    .replace(/;$/, '')
  return /^(?:function\b|\(?\s*event\b[^\n]*?=>)/.test(source)
    ? `(${source}\n)`
    : `(function route(event, state) {\n${source}\n})`
}
export function validateScripts(engine: ScriptEngine | undefined, rules: Rule[]) {
  if (!engine) return
  for (const rule of rules)
    if (rule.action === 'script' && rule.script) {
      const code = JSON.stringify(`"use strict"; return ${expression(rule.script)}`)
      evaluate(engine, `new Function(${code}); void 0`, Date.now() + 50)
    }
}
export function runScript(
  engine: ScriptEngine,
  code: string,
  event: NotificationEvent,
  state: string,
  deadline: number,
) {
  if (Date.now() >= deadline) throw new NotificationError('脚本执行超时')
  const program = [
    '"use strict";',
    `const event=JSON.parse(${JSON.stringify(JSON.stringify(event))});`,
    `const state=JSON.parse(${JSON.stringify(state)});`,
    `const result=${expression(code)}(event,state);`,
    'if (result && typeof result.then === "function") throw Error("请使用同步函数");',
    'JSON.stringify({result:result ?? {action:"skip"},state})',
  ].join('\n')
  const raw: unknown = evaluate(engine, program, Math.min(deadline, Date.now() + 35))
  if (typeof raw !== 'string' || raw.length > 65536) throw new NotificationError('脚本返回值过大或无效')
  const parsed = check(output, JSON.parse(raw))
  const next = JSON.stringify(parsed.state)
  if (Buffer.byteLength(next) > 16384) throw new NotificationError('脚本状态超过 16 KiB')
  return { result: parsed.result, state: next }
}
