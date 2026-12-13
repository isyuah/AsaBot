import { seg } from '@asabot/core'
import { createTestApp } from '@asabot/core/testing'
import { expect, it } from 'vitest'
import plugin from '../plugins/_examples/adapter-check/index.ts'

async function fixture() {
  const groups = [{ platform: 'virtual', selfId: '10000', groupId: '10' }]
  return createTestApp({
    plugins: [plugin],
    config: { plugins: { [plugin.name]: { defaultOnNewBots: true, config: { groups } } } },
  })
}

it('limits acceptance commands and repeat plans to the configured group and creator', async () => {
  const t = await fixture()
  try {
    expect(await t.say('/test ping')).toEqual([expect.stringContaining('pong')])
    for (const group of [null, '11']) {
      expect((await t.say('/test ping', { group })).join('')).not.toContain('pong')
      await t.say('/test task', { group })
    }
    expect(t.app.tasks.plans.query({ plugin: plugin.name }).total).toBe(0)
    await t.say('/test task')
    await t.say('/test task')
    await t.say('/test task stop', { user: '21' })
    const plans = t.app.tasks.plans.query({ plugin: plugin.name })
    expect(plans.total).toBe(1)
    expect(plans.items[0]?.target).toMatchObject({
      platform: 'virtual',
      selfId: '10000',
      type: 'group',
      id: '10',
    })
    await t.say('/test task stop')
    expect(t.app.tasks.plans.query({ plugin: plugin.name }).total).toBe(0)
  } finally {
    await t.dispose()
  }
})

it('routes a captioned file through streaming, buffered reads and the outbound attachment', async () => {
  const t = await fixture()
  try {
    const file = seg.file('sample', { name: 'example.txt' })
    t.mock.bot.registerMedia(file, Buffer.from('abc'))
    const output = await t.say([seg.text('/test media'), file])
    expect(output).toEqual([
      [expect.objectContaining({ type: 'file', data: expect.objectContaining({ file: 'base64://YWJj' }) })],
      expect.stringContaining('ba7816bf8f01'),
    ])
  } finally {
    await t.dispose()
  }
})
