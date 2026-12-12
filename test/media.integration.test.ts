import { afterEach, describe, expect, it } from 'vitest'
import { definePlugin, type MediaStream, plainText, seg } from '../src/index.ts'
import { createTestApp, type TestApp } from '../src/testing/index.ts'

let app: TestApp | undefined

afterEach(async () => {
  await app?.dispose()
  app = undefined
})

describe('inbound media API', () => {
  it('reads the image argument from its original message segment', async () => {
    app = await createTestApp({
      plugins: [
        definePlugin({
          name: 'media-command',
          setup(ctx) {
            ctx.command('inspect <image:image>').action(async ({ args, session }) => {
              const image = await session.media.read(args.image)
              return `${image.mediaType}:${image.size}`
            })
          },
        }),
      ],
    })
    const image = seg.image('virtual-image')
    app.mock.bot.registerMedia(image, Buffer.from('89504e470d0a1a0a', 'hex'))

    const sends = await app.say([seg.text('/inspect '), image])

    expect(sends.map((message) => (typeof message === 'string' ? message : plainText(message)))).toContain(
      'image/png:8',
    )
  })

  it('reads a quoted attachment only from the same conversation', async () => {
    let quoted: { code: string; size: number } | undefined
    app = await createTestApp({
      plugins: [
        definePlugin({
          name: 'media-quote',
          setup(ctx) {
            ctx.on('message', async (session) => {
              if (session.text !== 'read quote') return
              const [reference] = await session.media.list({ source: 'reply', kind: 'image' })
              if (!reference) throw new Error('Expected the quoted image reference')
              const image = await session.media.read(reference)
              quoted = { code: reference.source, size: image.size }
            })
          },
        }),
      ],
    })
    const image = seg.image('quoted-image')
    app.mock.bot.registerMedia(image, Buffer.from('image'))
    const original = await app.mock.dispatchMessage([image], { group: '10', user: '20' })
    await app.say([seg.reply(original.messageId), seg.text('read quote')], { group: '10', user: '20' })
    expect(quoted).toEqual({ code: 'reply', size: 5 })

    quoted = undefined
    await app.say([seg.reply(original.messageId), seg.text('read quote')], { group: '11', user: '20' })
    expect(quoted).toBeUndefined()
  })

  it('closes an open media reader when its message handler ends', async () => {
    let opened: MediaStream | undefined
    app = await createTestApp({
      plugins: [
        definePlugin({
          name: 'media-open',
          setup(ctx) {
            ctx.on('message', async (session) => {
              if (session.text !== 'open image') return
              const [reference] = await session.media.list({ kind: 'image' })
              if (!reference) throw new Error('Expected the image reference')
              opened = await session.media.open(reference)
            })
          },
        }),
      ],
    })
    const image = seg.image('virtual-image')
    app.mock.bot.registerMedia(image, Buffer.from('media bytes'))

    await app.say([seg.text('open image'), image])

    const chunks: Uint8Array[] = []
    if (!opened) throw new Error('The message handler did not open a media stream')
    for await (const chunk of opened.chunks) chunks.push(chunk)
    expect(chunks).toEqual([])
  })
})
