/**
 * 安全层回归：压缩 + 剔除多轮叠加后，整份日志重放是否还成立。
 *
 * 白最在意的那句「出事就是灾难」对应的就是这一层：DSH 重启 / 打开旧会话时
 * 会把 append-only 日志从头 fold 一遍。这里验证：
 *  1. 投影事件写在压缩 replace 之前时，有插件 / 没插件两条 fold 路径都成功且 surface 一致
 *  2. 真 Session 逐条 append 同样的事件流不抛错（内核级回放）
 *  3. 压缩之后产生的新 thinking 仍在，且 plan 只选当前 surface 节点（不会误引用已 shadow 的 seq）
 *  4. 多轮「剔除 → 压缩 → 再剔除 → 再压缩」后重放仍然成立
 *  5. 反面：故意写一条指向已 shadow seq 的投影事件，fold 必须拒绝（证明校验确实在工作）
 *
 * 用法：node test-replay-safety.mjs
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
const { Session, foldSurface } = await import('@deepseek-ai/dsh-session')
const { PROJECTIONS, OFFLOAD_EVENT } = await import('./projection.js')
const assert = (ok, msg) => { if (!ok) throw new Error('FAIL: ' + msg); console.log('  ok - ' + msg) }
const env = (seq, type, data, extra = {}) => ({ seq, time: 1700000000000 + seq, type, data, ...extra })
const append = { surfaceOp: 'append' }
const msg = (thinking, text) => ({ message: { role: 'assistant', content: [
  { type: 'reasoning', text: thinking }, { type: 'text', text },
] } })
const user = text => ({ role: 'user', content: [{ type: 'text', text }] })

// 第一轮：投影事件 -> 压缩事务 -> 压缩后新思考 -> 第二轮投影 -> 第二轮压缩
const events = [
  env(0, 'system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, append),
  env(1, 'user/message', user('q'), append),
  env(2, 'assistant/message', msg('很长的思考'.repeat(20), 'a1'), append),
  env(3, 'assistant/message', msg('思考二', 'a2'), append),
  env(4, OFFLOAD_EVENT, { seqs: [2] }, { ignorable: true }),
  env(5, 'compaction/start', { turn: 1, compactionId: 'c1' }),
  env(6, 'compaction/summary', { summary: [], shadowedSeqs: [1, 2, 3], shadowedTokenCount: 100, shadowedRange: { start: 1, end: 3 } }),
  env(7, 'user/message', user('<compacted-summary>摘要一</compacted-summary>'), {
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 }, sourceEventSeqs: [5, 6, 1, 2, 3],
  }),
  env(8, 'compaction/end', { turn: 1 }),
  env(9, 'assistant/message', msg('压缩后新思考', 'a3'), append),
  env(10, OFFLOAD_EVENT, { seqs: [9] }, { ignorable: true }),
  env(11, 'compaction/start', { turn: 2, compactionId: 'c2' }),
  env(12, 'compaction/summary', { summary: [], shadowedSeqs: [7, 9], shadowedTokenCount: 50, shadowedRange: { start: 7, end: 9 } }),
  env(13, 'user/message', user('<compacted-summary>摘要二</compacted-summary>'), {
    surfaceOp: { op: 'replace', startSeq: 7, endSeq: 9 }, sourceEventSeqs: [11, 12, 7, 9],
  }),
  env(14, 'compaction/end', { turn: 2 }),
  env(15, 'assistant/message', msg('第二轮后的思考', 'a4'), append),
]

function replay(session, evts) {
  for (const e of evts) {
    const opts = {}
    if (e.surfaceOp !== undefined) opts.surfaceOp = e.surfaceOp
    if (e.sourceEventSeqs !== undefined) opts.sourceEventSeqs = e.sourceEventSeqs
    if (e.ignorable !== undefined) opts.ignorable = e.ignorable
    session.append(e.type, e.data, opts)
  }
  return session
}

// 1) 纯 fold：有插件 vs 没插件（模拟插件未加载、旧内核读会话）
const withProj = foldSurface(events, PROJECTIONS)
const withoutProj = foldSurface(events)
assert(JSON.stringify([...withProj.nodes]) === JSON.stringify([...withoutProj.nodes]), '有/无投影两条 fold 路径 surface 一致：' + JSON.stringify([...withProj.nodes]))
assert(JSON.stringify([...withProj.nodes]) === JSON.stringify([0, 13, 15]), '两轮压缩后只剩 system + 最新检查点 + 新思考')
assert(withProj.projectedMessages.has(2) && withProj.projectedMessages.has(9), '两轮投影决定都被重放出来了')
const s = replay(Session.create('replay-safety', undefined, undefined, 0, PROJECTIONS), events)
assert(JSON.stringify([...s.surface.nodes]) === JSON.stringify([0, 13, 15]), '真 Session 逐条 append 回放不抛错且 surface 一致')
assert(s.deriveEventMessage(s.eventAt(13)).content[0].text.includes('摘要二'), '检查点消息可读')
assert(s.deriveEventMessage(s.eventAt(15)).content.some(b => b.type === 'reasoning'), '压缩之后的新 thinking 仍在（保留策略管的就是它）')
assert(m.lastCompactionSeq(s) === 12, '最后一条压缩边界被正确识别（第二轮 summary）')

// 2) 防线：plan 只看当前 surface，绝不选中已 shadow 的 seq
const cfg = { enabled: true, keepMode: 'recent', keepLastAssistantTurns: 0, minReasoningChars: 0, archivePath: '' }
const plan = m.planReasoningOffload(s, cfg)
assert(plan.seqs.every(seq => [...s.surface.nodes].includes(seq)), '候选 seq 全都在当前 surface 上')
assert(JSON.stringify(plan.seqs) === JSON.stringify([15]), '压缩后的会话只挑最新的那条 thinking，没引用被遮蔽的旧 seq')
const boundaryPlan = m.planReasoningOffload(s, { ...cfg, keepMode: 'since-last-compaction' })
assert(boundaryPlan.boundary === 12 && boundaryPlan.kept === 1 && boundaryPlan.seqs.length === 0, '边界模式在第二轮压缩后只保留新思考')

// 3) 反面：故意引用已 shadow 的 seq，内核校验必须拒绝
let rejected = false
try {
  foldSurface([...events, env(16, OFFLOAD_EVENT, { seqs: [2] }, { ignorable: true })], PROJECTIONS)
} catch (err) {
  rejected = /not a current surface node/.test(err.message)
}
assert(rejected, '指向已遮蔽 seq 的投影事件被 fold 拒绝（校验确实在工作，也说明不能乱写 seq）')
console.log('  日志重放安全 OK')
`

let failed = false
for (const t of targets) {
  const sandbox = join(t.dir, '__offload_replay_test')
  console.log(`=== ${t.label} 日志重放安全层 ===`)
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
console.log(failed ? '\n=== 日志重放安全层有用例失败 ===' : '\n=== 日志重放安全层全部通过（重启 / 打开旧会话不会炸） ===')
process.exitCode = failed ? 1 : 0
