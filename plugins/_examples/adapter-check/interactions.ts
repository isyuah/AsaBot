import type { FilteredContext, UiResult } from '@asabot/core'

const options = ['春', '夏', '秋', '冬'].map((value) => ({ id: value, label: value, value }))

function outcome(result: UiResult<unknown>) {
  if (result.status !== 'submitted') return `交互结束 · ${result.status}`
  return `已提交 ${JSON.stringify(result.value)}`
}

export function registerInteractions(scope: FilteredContext) {
  scope.command('test button').action(async ({ session, signal }) =>
    outcome(
      await session.ui.confirm({
        title: '确认本次验收？',
        timeout: '30s',
        signal,
      }),
    ),
  )
  scope
    .command('test select')
    .action(async ({ session, signal }) =>
      outcome(await session.ui.select({ title: '选一个季节', options, signal })),
    )
  scope
    .command('test multi')
    .action(async ({ session, signal }) =>
      outcome(await session.ui.multiSelect({ title: '选两个季节', options, min: 2, max: 2, signal })),
    )
  scope
    .command('test carousel')
    .action(async ({ session, signal }) =>
      outcome(await session.ui.carousel({ title: '切换季节并确认', options, signal })),
    )
  scope.command('test menu').action(async ({ session, signal }) =>
    outcome(
      await session.ui.menu({
        title: '展开菜单后选择季节',
        items: [{ id: 'season', label: '季节', value: undefined, children: options }],
        signal,
      }),
    ),
  )
  scope.command('test page').action(async ({ session, signal }) =>
    outcome(
      await session.ui.paginate<string, number>({
        title: '翻页后选择季节',
        signal,
        async load(cursor = 0) {
          return { items: options.slice(cursor, cursor + 2), nextCursor: cursor === 0 ? 2 : undefined }
        },
      }),
    ),
  )
  scope.command('test form').action(async ({ session, signal }) =>
    outcome(
      await session.ui.form({
        title: '测试报名',
        fields: {
          season: { type: 'select', label: '季节', options, required: true },
          count: { type: 'number', label: '人数（1 到 5）', min: 1, max: 5, required: true },
        },
        signal,
      }),
    ),
  )
  scope.command('test poll').action(async ({ session, signal }) => {
    const poll = await session.ui.poll({
      title: '喜欢哪个季节？30 秒内可改票',
      options,
      allowChange: true,
      timeout: '30s',
      signal,
    })
    const result = await poll.result
    signal.throwIfAborted()
    return result.counts.map((item) => `${item.label} ${item.count} 票`).join(' · ')
  })
}
