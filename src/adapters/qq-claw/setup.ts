import type { QrConnectionSetup, QrSetupUpdate } from '../../core/adapter.ts'

export const qqSetup: QrConnectionSetup = {
  kind: 'qr',
  optional: true,
  async start(signal) {
    const { startQrConnect } = await import('@tencent-connect/qqbot-connector')
    signal.throwIfAborted()
    const qr = Promise.withResolvers<string>()
    let state: QrSetupUpdate = { status: 'waiting' }
    let failed = false
    const stop = startQrConnect(
      {
        onQrDisplayed: (url) => qr.resolve(url),
        onQrExpired() {
          state = { status: 'expired' }
          stop()
        },
        onSuccess(accounts) {
          const account = accounts[0]
          if (!account || accounts.length !== 1) {
            failed = true
            return
          }
          const { appId, appSecret, userOpenid } = account
          state = { status: 'authorized', config: { appId, appSecret }, adminUserId: userOpenid }
        },
        onFailure() {
          if (state.status === 'expired') return
          failed = true
          qr.reject(new Error('QQ 扫码连接失败'))
        },
      },
      { signal, displayQrCodeToConsole: false },
    )
    return {
      content: await qr.promise,
      async poll() {
        signal.throwIfAborted()
        if (failed) throw new Error('QQ 扫码授权失败')
        return state
      },
    }
  },
}
