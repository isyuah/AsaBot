import { afterEach, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../src/testing/index.ts'

const apps: TestApp[] = []

afterEach(async () => {
  for (const app of apps.splice(0)) await app.dispose()
})

describe('/whoami', () => {
  it('reports the full conversation target in a group', async () => {
    const t = await createTestApp()
    apps.push(t)

    const [reply] = await t.say('/whoami', { group: '100200', user: '300400' })
    expect(reply).toContain('当前会话：virtual:10000:group:100200')
    expect(reply).toContain('群 ID：100200')
    expect(reply).toContain('用户 ID：300400')
  })

  it('reports a private target without a group id', async () => {
    const t = await createTestApp()
    apps.push(t)

    const [reply] = await t.say('/whoami', { group: null, user: '300400' })
    expect(reply).toContain('当前会话：virtual:10000:private:300400')
    expect(reply).not.toContain('群 ID：')
    expect(reply).toContain('用户 ID：300400')
  })
})
