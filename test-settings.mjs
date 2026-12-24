/**
 * host 设置 API + trust fence + 状态持久化回归测试（不碰真实 DSH 数据）。
 * 用法：node test-settings.mjs
 */
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'reasoning-offload-test-'))
process.env.DSH_HOME = root
const {
  settingsPath, loadSettings, saveSettings, structuralRejection,
  rejectionFor, createSettingsApi, API_PREFIX,
} = await import('./settings.js')

let failed = false
const assert = (ok, msg) => { if (!ok) { console.error('FAIL: ' + msg); failed = true } else console.log('ok  - ' + msg) }

// 1) 状态文件
assert(settingsPath().startsWith(root), '状态文件落在 $DSH_HOME 下')
assert(loadSettings({ enabled: true }).enabled === true, '文件不存在时用默认值')
saveSettings({ enabled: false, trigger: 'pre-step', minReasoningChars: 42 })
assert(existsSync(settingsPath()), '状态文件已写入')
const loaded = loadSettings({ enabled: true, trigger: 'manual' })
assert(loaded.enabled === false && loaded.trigger === 'pre-step' && loaded.minReasoningChars === 42, '状态可回读并覆盖默认值')

const req = (over = {}) => ({
  url: API_PREFIX + (over.path ?? '/status'),
  method: over.method ?? 'GET',
  headers: { host: '127.0.0.1:3080', ...(over.headers ?? {}) },
  socket: { remoteAddress: over.address ?? '127.0.0.1' },
  async *[Symbol.asyncIterator]() {
    if (over.body !== undefined) yield Buffer.from(JSON.stringify(over.body))
  },
})
const res = () => ({ status: 0, body: '', writeHead(s) { this.status = s }, end(b) { this.body = b } })
const parse = r => JSON.parse(r.body)

// 2) fence
assert(structuralRejection(req()) === undefined, 'loopback + 同域放行')
assert(structuralRejection(req({ address: '192.168.1.9' })) === 403, '非 loopback 拒绝')
assert(structuralRejection(req({ headers: { host: 'evil.example' } })) === 403, 'DNS rebinding Host 拒绝')
assert(structuralRejection(req({ headers: { 'sec-fetch-site': 'cross-site' } })) === 403, '跨站 fetch 拒绝')
assert(structuralRejection(req({ headers: { origin: 'http://evil.example' } })) === 403, 'Origin 不匹配拒绝')
assert(rejectionFor(req(), { admit: () => ({ rejection: 401 }) }) === 401, '复用内核 admission 的拒绝结果')
assert(rejectionFor(req(), { admit: () => undefined }) === undefined, '内核 admission 放行则放行')

// 3) handler
const state = { enabled: true, trigger: 'manual', minReasoningChars: 0 }
const api = createSettingsApi({
  state: () => ({ ...state }),
  patch: patch => Object.assign(state, patch),
  sessions: () => [{ id: 's1', label: '继续 Aeons Echo 编码 · Aeons Echo', current: true, candidates: 2, chars: 100 }],
  current: () => 's1',
  strip: async id => ({ runtime: 'rc2-patched', results: [{ id: id ?? 'all', offloaded: 2 }] }),
  restore: async id => ({ runtime: 'rc2-patched', autoTrigger: false, results: [{ id: id ?? 'all', restored: 2, chars: 100 }] }),
  runtime: async () => 'rc2-patched',
  connection: () => undefined,
})
let r = res(); await api(req(), r)
assert(r.status === 200 && parse(r).runtime === 'rc2-patched' && parse(r).sessions.length === 1, 'GET /status 返回运行时/状态/会话')
assert(parse(r).currentSessionId === 's1' && parse(r).sessions[0].label.includes('Aeons Echo') && parse(r).sessions[0].current === true, 'GET /status 带当前会话 id 与可读名字')
r = res(); await api(req({ method: 'POST', path: '/config', body: { trigger: 'pre-step', minReasoningChars: 500 } }), r)
assert(r.status === 200 && state.trigger === 'pre-step' && state.minReasoningChars === 500, 'POST /config 合并配置')
r = res(); await api(req({ method: 'POST', path: '/config', body: { keepMode: 'since-last-compaction', keepLastAssistantTurns: 7 } }), r)
assert(r.status === 200 && state.keepMode === 'since-last-compaction' && state.keepLastAssistantTurns === 7, 'POST /config 透传保留方式与条数')
r = res(); await api(req({ method: 'POST', path: '/strip', body: { sessionId: 's1' } }), r)
assert(r.status === 200 && parse(r).results[0].offloaded === 2, 'POST /strip 触发剔除')
r = res(); await api(req({ method: 'POST', path: '/strip', body: {} }), r)
assert(r.status === 200 && parse(r).results[0].id === 'all', 'POST /strip 不传 id 时作用于全部会话')
r = res(); await api(req({ method: 'POST', path: '/config', body: { autoTrigger: false } }), r)
assert(r.status === 200 && state.autoTrigger === false, 'POST /config 可关闭自动触发总闸')
r = res(); await api(req({ method: 'POST', path: '/restore', body: { sessionId: 's1' } }), r)
assert(r.status === 200 && parse(r).results[0].restored === 2 && parse(r).autoTrigger === false, 'POST /restore 恢复投影并返回总闸已关')
r = res(); await api(req({ method: 'POST', path: '/restore', body: {} }), r)
assert(r.status === 200 && parse(r).results[0].id === 'all', 'POST /restore 不传 id 时作用于全部会话')
r = res(); await api(req({ path: '/nope' }), r)
assert(r.status === 404, '未知路由 404')
r = res(); await api(req({ address: '10.0.0.8' }), r)
assert(r.status === 403, 'API 层 trust fence 生效')

rmSync(root, { recursive: true, force: true })
console.log(failed ? '\n=== 设置 API 有用例失败 ===' : '\n=== 设置 API 全部通过（持久化 / fence / status·config·strip·restore 四路由） ===')
process.exitCode = failed ? 1 : 0
