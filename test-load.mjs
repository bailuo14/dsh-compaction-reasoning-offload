/**
 * 加载层回归测试：在 DSH 安装层里真·import 插件并调用 apply()。
 *
 * 补 test-offline.mjs 没覆盖的那一层：配置树通过不代表插件能启动。
 * 12-24 的真实事故就是 defineTool 的 parameters.dryRun.required=false
 * 在 rc2 抛 JsonSchemaError，UI 显示「启动失败」，而 foldSurface 测试全绿。
 *
 * 做法：把插件文件临时放进各版本安装层的 node_modules 下（这样
 * @deepseek-ai/* 的 ESM 解析跟运行时一致），起子进程 import + apply + dryRun，
 * 结束后清理。用法：node test-load.mjs
 */
import { cpSync, mkdirSync, rmSync, readdirSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SRC = resolve(fileURLToPath(new URL('.', import.meta.url)))
const FILES = ['index.js', 'projection.js', 'runtime.js', 'settings.js', 'package.json']
const RC2 = 'D:/文档/deepseek-harness/versions/0.2.0-rc.2/node_modules'
const RC3_STORE = 'D:/文档/deepseek-harness/versions/0.2.2-rc.3/node_modules/.pnpm'

function rc3NodeModules() {
  if (!existsSync(RC3_STORE)) return undefined
  const dir = readdirSync(RC3_STORE).find(n => n.startsWith('@deepseek-ai+dsh@0.2.2-rc.3_'))
  return dir ? join(RC3_STORE, dir, 'node_modules') : undefined
}

const targets = [
  { label: '0.2.0-rc.2', dir: RC2 },
  { label: '0.2.2-rc.3', dir: rc3NodeModules() },
].filter(t => t.dir && existsSync(t.dir))

const CHILD = `
const m = await import('./index.js')
if (m.normalizeTrigger('bogus') !== 'manual') throw new Error('非法 trigger 没降级成 manual')
if (m.autoOffloadAllowed({ enabled: true, trigger: 'pre-step' }, 'pre-step') !== false) throw new Error('缺 autoTrigger 字段时应默认不自动触发')
if (m.autoOffloadAllowed({ enabled: true, autoTrigger: true, trigger: 'on-compaction' }, 'pre-step') !== false) throw new Error('总闸不能跨触发方式放行')
const fake = { surface: { nodes: [0, 1, 2] }, eventAt: () => null, deriveEventMessage: () => null }
// 两个挂点始终注册，回调内按 state.trigger 判断，设置页改开关即时生效。
const expectedEvents = ['agent/pre-step', 'compaction/summary-error']
const cases = ['manual', 'pre-step', 'on-compaction']
for (const trigger of cases) {
  let tool
  const events = []
  const routes = []
  const projections = []
  const ctx = {
    sessions: { registerMessageProjection: p => { projections.push(p.type); return async () => {} } },
    tools: { register: t => { tool = t } },
    on: (name, fn) => events.push([name, fn]),
    inject: (deps, cb) => cb({
      webServer: { register: route => { routes.push(route); return () => {} } },
      effect: fn => fn(),
    }),
    logger: { warn: () => {}, info: () => {} },
  }
  m.apply(ctx, { keepLastAssistantTurns: 1, archivePath: '', enabled: true, autoTrigger: false, trigger, minReasoningChars: 0 })
  if (tool?.name !== 'reasoning_offload') throw new Error('工具没注册上: ' + trigger)
  if (JSON.stringify(projections) !== JSON.stringify(['plugin:reasoning-offload/strip', 'plugin:reasoning-offload/restore'])) throw new Error('strip/restore 两个投影没都注册: ' + JSON.stringify(projections))
  const names = events.map(([n]) => n)
  if (JSON.stringify(names) !== JSON.stringify(expectedEvents)) throw new Error('挂点不对: ' + trigger + ' => ' + JSON.stringify(names))
  if (routes.length !== 1 || routes[0].kind !== 'prefix' || routes[0].path !== '/api/reasoning-offload' || typeof routes[0].handler !== 'function') throw new Error('设置页 API 路由没注册: ' + JSON.stringify(routes))
  const out = await tool.execute({ dryRun: true }, { agent: { session: fake } })
  const parsed = JSON.parse(out)
  if (parsed.dryRun !== true || !parsed.runtime || parsed.trigger !== trigger) throw new Error('dryRun 返回异常: ' + out)
  if (parsed.keepMode !== 'recent' || parsed.keepLastAssistantTurns !== 1) throw new Error('dryRun 没带保留策略: ' + out)
  if (parsed.autoTrigger !== false || parsed.restoreCandidates !== 0) throw new Error('dryRun 没带自动触发总闸/可恢复节点: ' + out)
  const auto = await m.maybeOffload(fake, { enabled: true, keepLastAssistantTurns: 1, minReasoningChars: 0 }, 'test')
  if (auto.skipped !== 'no reasoning candidates') throw new Error('自动触发没按候选为空跳过: ' + JSON.stringify(auto))
  for (const [name, fn] of events) {
    let nextCalled = false
    const next = () => { nextCalled = true; return 'next-result' }
    const r = await fn({ agent: { session: fake }, session: fake, signal: { aborted: false } }, next)
    if (!nextCalled || r !== 'next-result') throw new Error('挂点吞掉了 next: ' + name)
  }
  console.log('  ' + trigger + ' => apply OK / 投影已注册 / 工具已注册 / 挂点 ' + JSON.stringify(names) + ' / dryRun OK')
}

// 自动触发端到端：真 Session + maybeOffload，验证「专门的设置」确实能触发剔除、且幂等。
const { Session } = await import('@deepseek-ai/dsh-session')
const { reasoningOffloadProjection } = await import('./projection.js')
function makeSession() {
  const s = Session.create('trigger-test', undefined, undefined, 0, [reasoningOffloadProjection])
  const add = (type, data) => s.append(type, data, { surfaceOp: 'append' })
  add('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
  add('user/message', { role: 'user', content: [{ type: 'text', text: 'q' }] })
  add('assistant/message', { message: { role: 'assistant', content: [{ type: 'reasoning', text: '很长的思考'.repeat(20) }, { type: 'text', text: 'a1' }] } })
  add('assistant/message', { message: { role: 'assistant', content: [{ type: 'reasoning', text: '思考二' }, { type: 'text', text: 'a2' }] } })
  return s
}
const cfg = { enabled: true, keepLastAssistantTurns: 1, minReasoningChars: 0, archivePath: '' }
const s1 = makeSession()
const first = await m.maybeOffload(s1, cfg, 'pre-step')
if (first.offloaded !== 1 || first.chars !== 100) throw new Error('自动触发没生效: ' + JSON.stringify(first))
if (s1.deriveEventMessage(s1.eventAt(2)).content.some(b => b.type === 'reasoning')) throw new Error('模型侧 reasoning 没被剥掉')
if (s1.eventAt(2).data.message.content.length !== 2) throw new Error('日志侧原始消息被动过')
const second = await m.maybeOffload(s1, cfg, 'pre-step')
if (second.skipped !== 'no reasoning candidates') throw new Error('重复触发不幂等: ' + JSON.stringify(second))
const s2 = makeSession()
const held = await m.maybeOffload(s2, { ...cfg, minReasoningChars: 999 }, 'pre-step')
if (held.skipped !== 'below minReasoningChars') throw new Error('阈值没拦住: ' + JSON.stringify(held))
if (s2.deriveEventMessage(s2.eventAt(2)).content.length !== 2) throw new Error('阈值拦住却仍然剥了 reasoning')
console.log('  自动触发端到端 => 写出事件 / 模型侧剥 reasoning / 日志不删 / 幂等 / 阈值生效')

// ★ live store 回归：SessionStore.enter() 的 value 是 entry {id, session, ...}，
// 不是 Session。曾把它直接当 session 用，设置页显示「会话: 2 / 可释放字符: 0」。
const s3 = makeSession()
const entry = { id: 'trigger-test', session: s3, carrier: null, emitCtx: null, announced: false, appending: false, detach: () => {} }
const store = new Map([[entry.id, entry]])
if (m.sessionOf(entry) !== s3) throw new Error('sessionOf 没解包 live entry')
const viaStore = m.listSessionSummaries({ sessions: { store } }, cfg)
if (viaStore.length !== 1 || viaStore[0].candidates !== 1 || viaStore[0].chars !== 100) throw new Error('store 摘要检测不到 reasoning: ' + JSON.stringify(viaStore))
if (viaStore[0].assistant !== 2 || viaStore[0].kept !== 1 || viaStore[0].nodes !== 4) throw new Error('store 摘要诊断字段不对: ' + JSON.stringify(viaStore))
if (viaStore[0].mode !== 'recent' || viaStore[0].boundary !== null) throw new Error('store 摘要没带保留模式/压缩边界: ' + JSON.stringify(viaStore))
if (viaStore[0].restoreCandidates !== 0 || viaStore[0].restoreChars !== 0) throw new Error('store 摘要没带可恢复字段: ' + JSON.stringify(viaStore))
const viaList = m.listSessionSummaries({ sessions: { list: () => [s3], get: id => id === 'trigger-test' ? s3 : undefined } }, cfg)
if (viaList[0].chars !== 100) throw new Error('官方 list/get 路径检测不到 reasoning')
const live = m.liveSessions({ sessions: { store } })
if (live.length !== 1 || live[0].session !== s3 || live[0].id !== 'trigger-test') throw new Error('liveSessions 解包不对')
console.log('  live store 回归 => entry 解包 / 摘要 chars=' + viaStore[0].chars + ' / assistant=' + viaStore[0].assistant + ' / list-get 路径 OK')

// 会话可读名字 + 当前会话判定（session/title 取最后一条用户改过的标题）
const fakeMeta = { log: [
  { type: 'session', cwd: 'C:/Work/MyProject' },
  { type: 'session/title', data: { title: '旧标题' } },
  { type: 'session/title', data: { title: '继续 Aeons Echo 编码' } },
], header: { cwd: 'C:/Work/MyProject' } }
const desc = m.describeSession(fakeMeta, 'session-x')
if (desc.title !== '继续 Aeons Echo 编码' || desc.workspace !== 'MyProject' || desc.label !== '继续 Aeons Echo 编码 · MyProject') throw new Error('会话名字解析不对: ' + JSON.stringify(desc))
if (m.describeSession({ log: [], header: {} }, 'session-y').label !== 'session-y') throw new Error('无标题时没退回 id')
const svc2 = { list: () => [{ id: 'a', log: [{ time: 1 }] }, { id: 'b', log: [{ time: 9 }] }] }
if (m.currentSessionId({ sessions: svc2 }, null) !== 'b') throw new Error('当前会话没按最近活动时间判定')
if (m.currentSessionId({ sessions: svc2 }, 'a') !== 'a') throw new Error('跑过 step 的会话应优先作为当前会话')
const marked = m.listSessionSummaries({ sessions: svc2 }, cfg, 'b')
if (!marked[1].current || marked[0].current) throw new Error('摘要没标出当前会话')
console.log('  会话名字/当前会话 => ' + desc.label + ' / current=b（活动优先）')
`

let failed = false
for (const t of targets) {
  const sandbox = join(t.dir, '__offload_load_test')
  console.log(`=== ${t.label} 加载层 ===`)
  try {
    rmSync(sandbox, { recursive: true, force: true })
    mkdirSync(sandbox, { recursive: true })
    for (const f of FILES) cpSync(join(SRC, f), join(sandbox, f))
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], { cwd: sandbox, encoding: 'utf8', env: { ...process.env, DSH_HOME: sandbox } })
    if (r.stdout) process.stdout.write(r.stdout)
    if (r.status !== 0) { console.error('FAIL:', r.stderr?.trim() || `exit ${r.status}`); failed = true }
  } catch (err) {
    console.error('FAIL:', err.message); failed = true
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}
console.log(failed ? '\n=== 加载层有用例失败 ===' : '\n=== 加载层全部通过（不会「启动失败」） ===')
process.exitCode = failed ? 1 : 0
