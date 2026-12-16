import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import pino from 'pino'
import { describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { z } from 'zod'
import { createApp } from '../src/bootstrap.ts'
import { defineAdapter } from '../src/core/adapter.ts'
import { configSchema } from '../src/core/config/schema.ts'
import { ConnectionSetups } from '../src/server/connection-setups.ts'
import { SettingsService, SettingsValidationError } from '../src/server/settings.ts'

describe('adapter registration', () => {
  it('masks manual and scanned credentials while keeping connection options on QR renewal', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asabot-optional-qr-'))
    const renewed = randomUUID()
    const definition = defineAdapter({
      id: 'optional-qr',
      platform: 'optional-qr',
      name: 'Optional QR',
      version: '1',
      description: '',
      connectionTypes: ['custom'],
      capabilities: { segments: [], textStyles: [], actions: [] },
      configSchema: z.strictObject({
        account: z.string(),
        pin: z.string().meta({ writeOnly: true }),
        mode: z.enum(['one', 'two']).default('one'),
      }),
      accountId: (config) => config.account,
      setup: {
        kind: 'qr',
        optional: true,
        async start() {
          return {
            content: 'local-test',
            async poll() {
              return { status: 'authorized', config: { account: 'test', pin: renewed } }
            },
          }
        },
      },
      create() {
        throw new Error('Disabled connection should not start')
      },
    })
    const app = createApp(
      configSchema.parse({ dataDir: directory, pluginLoader: { dirs: [], hotReload: false } }),
      { logger: pino({ level: 'silent' }), adapters: [{ definition, source: 'test' }] },
    )
    const settings = new SettingsService(app)
    const setups = new ConnectionSetups(app, settings)
    try {
      await app.start()
      expect(app.connections.catalog().find((item) => item.id === definition.id)).toMatchObject({
        setup: { kind: 'qr', optional: true },
        configSchema: { properties: { pin: { writeOnly: true } } },
      })
      const connection = { id: 'test', adapter: definition.id, name: definition.name, enabled: false }
      const config = { account: 'test', pin: randomUUID(), mode: 'two' }
      const masked = { ...config, pin: '********' }
      await expect(
        settings.saveConnection({ ...connection, adapter: 'weixin-clawbot', config: {} }),
      ).rejects.toMatchObject({ status: 409 })
      await settings.saveConnection({ ...connection, config })
      expect(await settings.connections()).toMatchObject([{ config: masked }])
      const owner = { token: randomUUID(), expiresAt: Date.now() + 60_000 }
      const { id } = setups.start(owner, { adapter: definition.id, connectionId: connection.id })
      await vi.waitFor(() => expect(setups.status(owner.token, id).status).toBe('authorized'))
      expect(JSON.stringify(setups.status(owner.token, id))).not.toContain(renewed)
      await setups.save(owner.token, id, {})
      expect(await settings.connections()).toMatchObject([{ config: masked }])
      await settings.saveConnection({ ...connection, config: { ...masked, mode: 'one' } })
      expect(app.config.connections).toEqual([
        { ...connection, config: { ...config, mode: 'one', pin: renewed } },
      ])
    } finally {
      setups.revoke()
      await app.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps Telegram and Discord tokens isolated when saving or replacing a connection', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asabot-bot-connections-'))
    const telegram = {
      id: 'tg',
      name: 'Telegram',
      adapter: 'telegram',
      enabled: false,
      config: { token: `123456:${randomUUID()}` },
    }
    const discord = {
      id: 'dc',
      name: 'Discord',
      adapter: 'discord',
      enabled: false,
      config: { token: randomUUID() },
    }
    const app = createApp(
      configSchema.parse({
        dataDir: directory,
        pluginLoader: { dirs: [], hotReload: false },
        connections: [telegram, discord],
      }),
      { logger: pino({ level: 'silent' }) },
    )
    try {
      await app.start()
      const settings = new SettingsService(app)
      const masked = { token: '********' }
      expect(await settings.connections()).toMatchObject([
        { platform: 'telegram', state: 'disabled', config: masked },
        { platform: 'discord', state: 'disabled', config: masked },
      ])
      const allowedUpdates = ['channel_post', 'edited_channel_post', 'callback_query']
      await settings.saveConnection({ ...telegram, config: { ...masked, allowedUpdates } })
      await expect(
        settings.saveConnection({ ...telegram, config: { ...masked, allowedUpdates: ['channel_posts'] } }),
      ).rejects.toThrow(SettingsValidationError)
      await settings.saveConnection({
        ...discord,
        config: { ...masked, guildMembers: true, messageContent: false },
      })
      expect(await settings.connections()).toMatchObject([
        { platform: 'telegram', config: { ...masked, allowedUpdates } },
        { platform: 'discord', config: { ...masked, guildMembers: true, messageContent: false } },
      ])
      await expect(settings.saveConnection({ ...discord, id: telegram.id, config: masked })).rejects.toThrow(
        SettingsValidationError,
      )
      await expect(
        settings.saveConnection({
          ...telegram,
          id: 'duplicate',
          config: { token: `123456:${randomUUID()}` },
        }),
      ).rejects.toMatchObject({
        issues: [{ path: 'connections', message: expect.stringContaining('telegram:123456') }],
      })
      expect(app.config.connections).toMatchObject([
        { ...telegram, config: { ...telegram.config, allowedUpdates } },
        { ...discord, config: { ...discord.config, guildMembers: true, messageContent: false } },
      ])
    } finally {
      await app.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('reports adapter configuration errors with their full paths', () => {
    const config = configSchema.parse({
      connections: [
        { id: 'primary', name: 'Primary', adapter: 'onebot11', config: { type: 'forward', url: 'bad' } },
      ],
    })
    expect(() => createApp(config)).toThrow(/connections.primary.config/)
  })

  it('reports unknown adapters', () => {
    expect(() =>
      createApp(
        configSchema.parse({
          connections: [{ id: 'unknown', name: 'Unknown', adapter: 'unknown', config: {} }],
        }),
      ),
    ).toThrow(/Unknown adapter/)
  })

  it('starts the server for an upgrade registered during adapter start', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asabot-upgrade-'))
    const definition = defineAdapter({
      id: 'custom',
      platform: 'custom',
      name: 'Custom',
      version: '1.0.0',
      description: '',
      connectionTypes: ['custom'],
      capabilities: { segments: ['text'], textStyles: [], actions: [] },
      configSchema: z.object({}),
      create(_config, host) {
        return {
          platform: 'custom',
          async start() {
            host.registerUpgrade('/custom/ws', (_request, socket) => {
              socket.end('HTTP/1.1 418 Custom\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
            })
          },
          async stop() {},
          async reconfigure() {},
        }
      },
    })
    const app = createApp(
      configSchema.parse({
        connections: [{ id: 'custom', name: 'Custom', adapter: 'custom', config: {} }],
        dataDir: directory,
        pluginLoader: { dirs: [], hotReload: false },
        server: { port: 0 },
      }),
      { logger: pino({ level: 'silent' }), adapters: [{ definition, source: 'custom-package' }] },
    )
    try {
      await app.start()
      const port = app.server?.address()?.port
      expect(port).toBeDefined()
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const client = new WebSocket(`ws://127.0.0.1:${port}/connections/custom/custom/ws`)
        client.once('unexpected-response', (_request, response) => {
          response.resume()
          resolve(response.statusCode)
        })
        client.once('error', reject)
      })
      expect(status).toBe(418)
    } finally {
      await app.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('starts the server when an adapter is added after startup', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asabot-upgrade-'))
    const app = createApp(
      configSchema.parse({
        dataDir: directory,
        pluginLoader: { dirs: [], hotReload: false },
        server: { port: 0 },
      }),
      { logger: pino({ level: 'silent' }) },
    )
    try {
      await app.start()
      expect(app.server).toBeUndefined()
      app.useAdapter({
        platform: 'dynamic',
        async start() {
          app.registerUpgrade('/dynamic/ws', (_request, socket) => socket.end())
        },
        async stop() {},
        async reconfigure() {},
      })
      await vi.waitFor(() => expect(app.server?.address()?.port).toBeDefined())
    } finally {
      await app.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('loads an import-only adapter package from the user project', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'asabot-adapter-module-'))
    const pkg = join(cwd, 'node_modules', 'asabot-adapter-fixture')
    await mkdir(pkg, { recursive: true })
    await writeFile(
      join(pkg, 'package.json'),
      JSON.stringify({ name: 'asabot-adapter-fixture', type: 'module', exports: { import: './index.js' } }),
    )
    await writeFile(
      join(pkg, 'index.js'),
      `import { z } from ${JSON.stringify(import.meta.resolve('zod'))}; export default {
      id: 'fixture', platform: 'fixture', name: 'Fixture', version: '1.0.0', description: '', connectionTypes: ['custom'],
      capabilities: { segments: ['text'], textStyles: [], actions: [] }, configSchema: z.object({}),
      accountId: () => 'fixture-bot',
      limitations: ['Private chat only'],
      setup: { kind: 'qr', optional: true, async start() { return { content: 'local-test', async poll() { return { status: 'expired' } } } } },
      create: () => ({ platform: 'fixture', async start() {}, async stop() {}, async reconfigure() {} }),
    }`,
    )
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        import { loadAdapterModules } from ${JSON.stringify(new URL('../src/adapters/loader.ts', import.meta.url).href)};
        const [item] = await loadAdapterModules(['asabot-adapter-fixture']);
        const challenge = await item.definition.setup.start(new AbortController().signal);
        const { id, setup, limitations } = item.definition;
        console.log(JSON.stringify({ id, source: item.source, setup, limitations, status: (await challenge.poll()).status }));
      `,
        ],
        { cwd },
      )
      expect(JSON.parse(stdout)).toEqual({
        id: 'fixture',
        source: 'asabot-adapter-fixture',
        setup: { kind: 'qr', optional: true },
        limitations: ['Private chat only'],
        status: 'expired',
      })
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('keeps a failed connection visible before login and masks schema-declared credentials', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asabot-connection-state-'))
    const definition = defineAdapter({
      id: 'broken',
      platform: 'broken',
      name: 'Broken',
      version: '1',
      description: '',
      connectionTypes: ['custom'],
      capabilities: { segments: [], textStyles: [], actions: [] },
      configSchema: z.object({ pin: z.string().meta({ writeOnly: true }) }),
      create: (config) => ({
        platform: 'broken',
        async start() {
          throw new Error(`Login rejected ${config.pin}`)
        },
        async stop() {},
        async reconfigure() {},
      }),
    })
    const app = createApp(
      configSchema.parse({
        dataDir: directory,
        pluginLoader: { dirs: [], hotReload: false },
        connections: [
          { id: 'broken', name: 'Broken', adapter: 'broken', config: { pin: 'test-private-pin' } },
        ],
      }),
      { logger: pino({ level: 'silent' }), adapters: [{ definition, source: 'test' }] },
    )
    try {
      await app.start()
      expect(app.bots.list()).toEqual([])
      expect(app.connections.list()).toMatchObject([
        { id: 'broken', state: 'error', lastError: 'Login rejected [Redacted]' },
      ])
    } finally {
      await app.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
