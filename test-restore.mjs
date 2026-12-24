/**
 * 「不自动触发 + 恢复投影」回归（rc2 / rc3 双版本加载层）。
 *
 * 覆盖 12-24 v0.5.0：
 *  1. apply 同时注册 strip / restore 两个投影
 *  2. autoTrigger 总闸：默认/关/缺字段都不放行，只有 true + trigger 匹配才放行
 *  3. 真 Session：剔除 → 恢复 → 再剔除 → 再恢复，日志一字不动、surface 不变
 *  4. foldSurface 有插件 / 没插件两条重放路径（restore 也是 log-only ignorable）
 *  5. planRestore 只挑仍在 surface 上的被剥节点，压缩 shadow 掉的旧 seq 不碰
 *  6. 反面：restore 指向没被剥 / 已 shadow 的 seq 必须被内核校验拒绝
 *
 * 用法：node test-restore.mjs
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
const rt = await import('./runtime.js')
const { Session, foldSurface } = await import('@deepseek-ai/dsh-session')
const { PROJECTIONS, OFFLOAD_EVENT, RESTORE_EVENT } = await import('./projection.js')
await rt.detectRuntime()
const assert = (ok, msg) => { if (!ok) throw new Error('FAIL: ' + msg); console.log('  ok - ' + msg) }
const msg = (thinking, text) => ({ message: { role: 'assistant', content: [
  { type: 'reasoning', text: thinking }, { type: 'text', text },
] } })

// 1) apply 注册两个投影
const projections = []
const ctx = {
  sessions: { registerMessageProjection: p => projections.push(p.type) },
  tools: { register: () => {} },
  on: () => {},
  inject: () => {},
  logger: { warn: () => {}, info: () => {} },
}
m.apply(ctx, { enabled: true, autoTrigger: false, trigger: 'manual', keepLastAssistantTurns: 1, minReasoningChars: 0 })
assert(JSON.stringify(projections) === JSON.stringify([OFFLOAD_EVENT, RESTORE_EVENT]), 'strip / restore 两个投影都注册')
console.log('  投影注册 OK')

// 2) 总闸
assert(m.autoOffloadAllowed({ enabled: true, autoTrigger: true, trigger: 'pre-step' }, 'pre-step') === true, '显式开启且 trigger 匹配才放行')
assert(m.autoOffloadAllowed({ enabled: true, autoTrigger: false, trigger: 'on-compaction' }, 'on-compaction') === false, '默认关 = 不自动触发')
assert(m.autoOffloadAllowed({ enabled: true, trigger: 'pre-step' }, 'pre-step') === false, '状态文件缺字段也不放行')
assert(m.autoOffloadAllowed({ enabled: false, autoTrigger: true, trigger: 'on-compaction' }, 'on-compaction') === false, '总开关关掉优先级最高')
assert(m.autoOffloadAllowed({ enabled: true, autoTrigger: true, trigger: 'pre-step' }, 'on-compaction') === false, '总闸不会跨触发方式误放行')
console.log('  autoTrigger 总闸 OK')

// 3) 真 Session：剔除 → 恢复 → 再剔除 → 再恢复
function makeSession() {
  const s = Session.create('restore-test', undefined, undefined, 0, PROJECTIONS)
  const add = (type, data) => s.append(type, data, { surfaceOp: 'append' })
  add('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
  for (let i = 0; i < 4; i++) add('assistant/message', msg('思考' + i, 'a' + i))
  return s
}
const cfg = { enabled: true, autoTrigger: false, keepMode: 'recent', keepLastAssistantTurns: 1, minReasoningChars: 0, archivePath: '' }
const s = makeSession()
assert(m.planRestore(s).seqs.length === 0, '没剔除过时没有可恢复节点')
const plan = m.planReasoningOffload(s, cfg)
assert(plan.seqs.length === 3, '先剥掉 3 条历史思考')
let r = await m.offloadReasoning(s, cfg, plan)
assert(r.offloaded === 3 && !s.deriveEventMessage(s.eventAt(1)).content.some(b => b.type === 'reasoning'), '模型侧 reasoning 已被剥掉')
assert(s.eventAt(1).data.message.content.length === 2, '日志侧原始消息一字未动')
const rp = m.planRestore(s)
assert(rp.seqs.length === 3 && rp.chars === 9, 'planRestore 认出 3 个被剥节点与字符数')
r = await m.restoreReasoning(s, rp)
assert(r.restored === 3 && r.chars === 9, '恢复写出 3 个节点')
assert(s.deriveEventMessage(s.eventAt(1)).content.some(b => b.type === 'reasoning'), '模型侧 reasoning 回来了')
assert(s.eventAt(1).data.message.content.length === 2, '恢复后日志仍一字未动')
assert(JSON.stringify([...s.surface.nodes]) === JSON.stringify([0, 1, 2, 3, 4]), '恢复不改 surface 节点')
assert(m.planRestore(s).seqs.length === 0, '恢复后没有可恢复节点（幂等）')
assert((await m.restoreReasoning(s, m.planRestore(s))).restored === 0, '空计划不写事件')
const plan2 = m.planReasoningOffload(s, cfg)
assert(plan2.seqs.length === 3, '恢复后又能正常剔除（可来回切）')
await m.offloadReasoning(s, cfg, plan2)
assert(m.planRestore(s).seqs.length === 3, '再剔除后又有可恢复节点')
console.log('  剔除 ⇄ 恢复往返 OK')

// 4) 整份日志重放：有插件 / 没插件
const f = foldSurface(s.log, PROJECTIONS)
assert(JSON.stringify([...f.nodes]) === JSON.stringify([0, 1, 2, 3, 4]), '带插件重放 surface 不变')
assert(!f.projectedMessages.get(1).content.some(b => b.type === 'reasoning'), '重放按日志顺序叠加，最后的 strip 生效')
const f0 = foldSurface(s.log, [])
assert(f0.projectedMessages.size === 0 && JSON.stringify([...f0.nodes]) === JSON.stringify([0, 1, 2, 3, 4]), '插件没加载时 restore/strip 都被当 log-only 跳过')
assert(s.log.some(e => e.type === RESTORE_EVENT && e.ignorable === true), '恢复事件同样是 ignorable plugin record')
console.log('  日志重放 OK')

// 5) 压缩 shadow 之后，planRestore 不碰旧节点
const env = (seq, type, data, extra = {}) => ({ seq, time: 1700000000000 + seq, type, data, ...extra })
const append = { surfaceOp: 'append' }
const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
const events = [
  env(0, 'system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, append),
  env(1, 'user/message', user('q'), append),
  env(2, 'assistant/message', msg('旧思考', 'a1'), append),
  env(3, 'assistant/message', msg('旧思考二', 'a2'), append),
  env(4, OFFLOAD_EVENT, { seqs: [2] }, { ignorable: true }),
  env(5, 'compaction/start', { turn: 1, compactionId: 'c1' }),
  env(6, 'compaction/summary', { summary: [], shadowedSeqs: [1, 2], shadowedTokenCount: 100, shadowedRange: { start: 1, end: 2 } }),
  env(7, 'user/message', user('<compacted-summary>摘要</compacted-summary>'), {
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 }, sourceEventSeqs: [5, 6, 1, 2],
  }),
  env(8, 'compaction/end', { turn: 1 }),
  env(9, 'assistant/message', msg('新思考', 'a3'), append),
  env(10, OFFLOAD_EVENT, { seqs: [9] }, { ignorable: true }),
]
const replay = evts => {
  const session = Session.create('restore-compaction', undefined, undefined, 0, PROJECTIONS)
  for (const e of evts) {
    const opts = {}
    if (e.surfaceOp !== undefined) opts.surfaceOp = e.surfaceOp
    if (e.sourceEventSeqs !== undefined) opts.sourceEventSeqs = e.sourceEventSeqs
    if (e.ignorable !== undefined) opts.ignorable = e.ignorable
    session.append(e.type, e.data, opts)
  }
  return session
}
const s2 = replay(events)
const rp2 = m.planRestore(s2)
assert(JSON.stringify(rp2.seqs) === JSON.stringify([9]), '压缩 shadow 掉的 seq 2 不进恢复候选：' + JSON.stringify(rp2.seqs))
const folded = foldSurface(events, PROJECTIONS)
assert(JSON.stringify([...folded.nodes]) === JSON.stringify([0, 7, 3, 9]), '含压缩的日志重放 surface 成立：' + JSON.stringify([...folded.nodes]))
await m.restoreReasoning(s2, rp2)
assert(s2.deriveEventMessage(s2.eventAt(9)).content.some(b => b.type === 'reasoning'), '压缩后新思考能单独恢复')
console.log('  压缩边界 OK')

// 6) 反面：乱写 seq 必须被校验拒绝
let rejected = 0
try { foldSurface([...events, env(11, RESTORE_EVENT, { seqs: [7] }, { ignorable: true })], PROJECTIONS) } catch (err) { rejected += err.message.includes('must be assistant/message') ? 1 : 0 }
try { foldSurface([...events, env(11, RESTORE_EVENT, { seqs: [2] }, { ignorable: true })], PROJECTIONS) } catch (err) { rejected += /not a current surface node/.test(err.message) ? 1 : 0 }
try { foldSurface([...events.slice(0, 10), env(10, RESTORE_EVENT, { seqs: [3] }, { ignorable: true })], PROJECTIONS) } catch (err) { rejected += /no offloaded reasoning to restore/.test(err.message) ? 1 : 0 }
assert(rejected === 3, '非 assistant / 已遮蔽 / 未被剥的 seq 全被拒绝')
console.log('  校验防线 OK')
`

let failed = false
for (const t of targets) {
  const sandbox = join(t.dir, '__offload_restore_test')
  console.log(`=== ${t.label} 恢复投影层 ===`)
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
console.log(failed ? '\n=== 恢复投影层有用例失败 ===' : '\n=== 恢复投影层全部通过（总闸 / 往返 / 重放 / 压缩边界 / 校验） ===')
process.exitCode = failed ? 1 : 0
