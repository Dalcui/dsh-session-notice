import assert from 'node:assert/strict'
import test from 'node:test'

import { registerBarkRpc, ROUTE_PREFIX } from '../lib/rpc.js'

/** 假 cordis Context：只实现 registerBarkRpc 用到的 inject/effect/logger/webServer。 */
function fakeContext() {
  const routes = []
  const webCtx = {
    inject: (_deps, callback) => callback({}),
    effect: (callback) => callback(),
    logger: { warn: () => {} },
    webServer: {
      register: (route) => {
        routes.push(route)
        return () => {}
      },
    },
  }
  return { ctx: { inject: (_deps, callback) => callback(webCtx) }, routes }
}

/** 假响应：只记状态码与 body。 */
function fakeResponse() {
  return {
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(body) {
      this.body = body ?? ''
    },
  }
}

function deps() {
  return {
    getSettings: () => ({
      server: 'https://api.day.app',
      key: '',
      group: '',
      enabledSessions: [],
      maxBodyChars: 200,
      interventionNotify: true,
    }),
    updateSettings: async () => {},
    toggleSession: async () => ({ enabled: true, enabledSessions: [] }),
  }
}

test('registerBarkRpc：四条路由都声明 auth=required（dsh 0.3 平台认证），0.2.x 忽略该字段', () => {
  const { ctx, routes } = fakeContext()
  registerBarkRpc(ctx, deps())
  assert.deepEqual(
    routes.map((route) => route.path),
    [`${ROUTE_PREFIX}/state`, `${ROUTE_PREFIX}/set`, `${ROUTE_PREFIX}/toggle`, `${ROUTE_PREFIX}/test`],
  )
  assert.deepEqual(routes.map((route) => route.auth), ['required', 'required', 'required', 'required'])
})

test('registerBarkRpc：auth 之外的来源闸门仍然生效（非本部署 Host → 403；回环 → 200）', () => {
  const { ctx, routes } = fakeContext()
  registerBarkRpc(ctx, deps())
  const state = routes[0]

  const denied = fakeResponse()
  state.handler({ headers: { host: 'evil.example' }, method: 'GET' }, denied)
  assert.equal(denied.status, 403)

  const allowed = fakeResponse()
  state.handler({ headers: { host: '127.0.0.1:3080' }, method: 'GET' }, allowed)
  assert.equal(allowed.status, 200)
  assert.equal(JSON.parse(allowed.body).ok, true)
})
