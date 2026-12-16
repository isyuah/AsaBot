import type { UiFormField, UiOption, UiPollSnapshot } from './types.ts'

export function choicePrompt<Value>(
  title: string,
  prompt: string | undefined,
  options: readonly UiOption<Value>[],
): string {
  return [
    title,
    ...(prompt ? [prompt] : []),
    ...options.map((option, index) => `${index + 1}. ${option.label}`),
    '回复编号，或发送“取消”。',
  ].join('\n')
}

export function multiChoicePrompt<Value>(
  title: string,
  prompt: string | undefined,
  options: readonly UiOption<Value>[],
  min: number,
  max: number,
): string {
  return [
    title,
    ...(prompt ? [prompt] : []),
    ...options.map((option, index) => `${index + 1}. ${option.label}`),
    `回复多个编号，以空格或逗号分隔。选择 ${min}-${max} 项${min === 0 ? '，回复 0 表示不选' : ''}，或发送“取消”。`,
  ].join('\n')
}

export function formFieldPrompt<Value>(name: string, field: UiFormField<Value>, error?: string): string {
  const parts = [`${field.label}${field.required ? '（必填）' : ''}`]
  if (field.type === 'select' || field.type === 'multiSelect')
    parts.push(...field.options.map((option, index) => `${index + 1}. ${option.label}`))
  else if (field.type === 'boolean') parts.push('回复是或否。')
  else if (field.type === 'number') {
    const range = [
      field.min === undefined ? '' : `最小 ${field.min}`,
      field.max === undefined ? '' : `最大 ${field.max}`,
    ]
      .filter(Boolean)
      .join('，')
    if (range) parts.push(range)
  }
  if (error) parts.push(error)
  parts.push(`字段 ${name}。发送“取消”可退出。`)
  return parts.join('\n')
}

export function pagePrompt<Value>(
  title: string,
  prompt: string | undefined,
  items: readonly UiOption<Value>[],
  page: number,
  hasPrevious: boolean,
  hasNext: boolean,
): string {
  return [
    title,
    ...(prompt ? [prompt] : []),
    `第 ${page} 页`,
    ...items.map((item, index) => `${index + 1}. ${item.label}`),
    `回复编号选择${hasPrevious ? '，p 返回上一页' : ''}${hasNext ? '，n 下一页' : ''}，或发送“取消”。`,
  ].join('\n')
}

export function menuPrompt(
  title: string,
  path: readonly string[],
  items: readonly { id: string; label: string; children?: readonly unknown[] }[],
): string {
  return [
    title,
    ...(path.length ? [`当前位置：${path.join(' / ')}`] : []),
    ...items.map((item, index) => `${index + 1}. ${item.label}${item.children?.length ? ' ›' : ''}`),
    `回复编号进入或选择${path.length ? '，p 返回上一层' : ''}，也可发送“取消”。`,
  ].join('\n')
}

export function pollPrompt<Value>(snapshot: UiPollSnapshot<Value>): string {
  return [
    snapshot.title,
    `投票码：${snapshot.code}`,
    ...snapshot.options.map((option, index) => {
      const count = snapshot.counts.find((item) => item.id === option.id)?.count ?? 0
      return `${index + 1}. ${option.label}（${count} 票）`
    }),
    `回复“投票 ${snapshot.code} 编号”${snapshot.options.length > 1 ? '，多选编号用逗号分隔' : ''}。`,
  ].join('\n')
}
