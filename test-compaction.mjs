/**
 * 压缩联动 + 保留策略回归测试（rc2 / rc3 双版本）。
 *
 * 覆盖 12-24 新增的三件事：
 *  1. keepMode = recent 的 1~10 条保留（含 0 条不踩 slice(-0) 坑）
 *  2. keepMode = since-last-compaction 按最后一条 compaction/summary 取边界
 *  3. on-compaction 真的在压缩入口前剔除；summary-error 是同步 boolean 契约
 *
 * 用法：node test-compaction.mjs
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
const { Session } = await import('@deepseek-ai/dsh-session')
const { reasoningOffloadProjection } = await import('./projection.js')
await rt.detectRuntime() // 预热 cachedModule，同步 summary-error 分支才有值
const assert = (ok, msg) => { if (!ok) throw new Error('FAIL: ' + msg); console.log('  ok - ' + msg) }

function makeSession() {
  const s = Session.create('compaction-test', undefined, undefined, 0, [reasoningOffloadProjection])
  const add = (type, data) => s.append(type, data, { surfaceOp: 'append' })
  add('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
  add('user/message', { role: 'user', content: [{ type: 'text', text: 'q' }] })
  for (let i = 0; i < 5; i++) {
    add('assistant/message', { message: { role: 'assistant', content: [
      { type: 'reasoning', text: '思考' + i }, { type: 'text', text: 'a' + i },
    ] } })
  }
  return s
}
// autoTrigger 必须显式 true 才会放行压缩联动（默认 false = 不自动触发）。
const base = { enabled: true, autoTrigger: true, keepMode: 'recent', keepLastAssistantTurns: 1, minReasoningChars: 0, archivePath: '' }

// 1) recent 模式：1~10 与 0
const s1 = makeSession()
assert(m.planReasoningOffload(s1, base).seqs.length === 4 && m.planReasoningOffload(s1, base).kept === 1, 'recent 保留最近 1 条 -> 剥 4 条')
assert(m.planReasoningOffload(s1, { ...base, keepLastAssistantTurns: 10 }).seqs.length === 0, 'recent 保留 10 条 -> 全保留')
assert(m.planReasoningOffload(s1, { ...base, keepLastAssistantTurns: 0 }).seqs.length === 5, 'recent 保留 0 条 -> 全剥（slice(-0) 不翻车）')
assert(m.clampKeepTurns(99) === 10 && m.clampKeepTurns(-3) === 0, '保留条数钳在 0~10')
assert(m.normalizeKeepMode('bogus') === 'recent', '非法 keepMode 降级 recent')
console.log('  recent 保留策略 OK')

// 2) since-last-compaction：最后一条 compaction/summary 是边界
const s2 = makeSession()
const marker = s2.append('compaction/summary', { shadowedSeqs: [], shadowedTokenCount: 0 })
assert(m.lastCompactionSeq(s2) === marker.seq, '从日志里认出最后一条 compression 边界')
const addAfter = data => s2.append('assistant/message', { message: { role: 'assistant', content: [
  { type: 'reasoning', text: data }, { type: 'text', text: data },
] } }, { surfaceOp: 'append' })
addAfter('压缩后思考一'); addAfter('压缩后思考二')
const plan2 = m.planReasoningOffload(s2, { ...base, keepMode: 'since-last-compaction' })
assert(plan2.boundary === marker.seq && plan2.mode === 'since-last-compaction', '边界模式生效')
assert(plan2.kept === 2 && plan2.seqs.length === 5, '只保留边界之后的思考，边界之前的全剥')
assert(plan2.seqs.every(seq => Number(seq) < marker.seq), '选中的都是压缩边界之前的节点')
const s3 = makeSession()
const fallback = m.planReasoningOffload(s3, { ...base, keepMode: 'since-last-compaction' })
assert(fallback.mode === 'recent' && fallback.boundary === null && fallback.kept === 1, '没压缩过时退回 recent，不一次剥光历史')
console.log('  since-last-compaction 保留策略 OK')

// 3) 压缩入口包装：压缩前剔除，原方法照常调用
const calls = []
const svc = {
  compactIfNeeded: async () => { calls.push('compactIfNeeded'); return null },
  compactRegion: async () => { calls.push('compactRegion'); return null },
  compactNow: async () => { calls.push('compactNow'); return null },
}
const state = {
  lastActiveId: null,
  get: () => ({ ...base, trigger: 'on-compaction' }),
}
const logger = { warn: () => {}, info: () => {} }
assert(m.wrapCompaction({ logger, get: () => svc }, state, svc) === 3, '三个压缩入口都被包装')
const s4 = makeSession()
await svc.compactIfNeeded({ session: s4 }, 'pressure', { aborted: false })
assert(calls.length === 1 && calls[0] === 'compactIfNeeded', '原压缩方法仍被调用')
assert(!s4.deriveEventMessage(s4.eventAt(2)).content.some(b => b.type === 'reasoning'), '压缩事务开始前已剥掉 reasoning')
assert(s4.eventAt(2).data.message.content.length === 2, '日志原样保留')
await svc.compactRegion(1, 2, { session: s4 })
await svc.compactNow({ session: s4 })
assert(calls.length === 3, 'compactRegion / compactNow 也走同一条包装')
assert(m.sessionFromCompactionArgs([1, 2, { session: s4 }]) === s4, '不同位置的 agent 参数都能解出 session')
// 关掉开关后不再剔除
const offState = { get: () => ({ ...base, enabled: false, trigger: 'on-compaction' }) }
const s5 = makeSession()
const svc2 = { compactIfNeeded: async () => null }
m.wrapCompaction({ logger, get: () => svc2 }, offState, svc2)
await svc2.compactIfNeeded({ session: s5 })
assert(s5.deriveEventMessage(s5.eventAt(2)).content.some(b => b.type === 'reasoning'), 'enabled=false 时不剔除')
const noAutoState = { get: () => ({ ...base, autoTrigger: false, trigger: 'on-compaction' }) }
const s5b = makeSession()
const svc2b = { compactIfNeeded: async () => null }
m.wrapCompaction({ logger, get: () => svc2b }, noAutoState, svc2b)
await svc2b.compactIfNeeded({ session: s5b })
assert(s5b.deriveEventMessage(s5b.eventAt(2)).content.some(b => b.type === 'reasoning'), 'autoTrigger=false 时不自动剔除（不自动触发总闸）')
console.log('  压缩入口包装 OK')

// 4) summary-error 是同步 waterfall：返回 true 表示输入已改、请重试
const listeners = {}
const ctx = { on: (name, fn) => { listeners[name] = fn }, logger }
m.registerTriggers(ctx, state)
assert(typeof listeners['compaction/summary-error'] === 'function', '仍注册摘要失败恢复挂点')
const s6 = makeSession()
const next = () => 'next-result'
const verdict = listeners['compaction/summary-error']({ session: s6, sourceEventSeqs: [2, 3, 4, 5, 6], signal: { aborted: false } }, next)
assert(verdict === true, '同步返回 true，后端会重新派生输入并重试')
assert(!(verdict instanceof Promise), '不是 async/Promise，符合同步 waterfall 契约')
assert(!s6.deriveEventMessage(s6.eventAt(2)).content.some(b => b.type === 'reasoning'), '恢复路径真的落盘了投影事件')
const s7 = makeSession()
assert(listeners['compaction/summary-error']({ session: s7, sourceEventSeqs: [], signal: { aborted: false } }, next) === 'next-result', '没有可剥节点时交还 next()')
const manual = { on: (name, fn) => { listeners[name] = fn }, logger }
m.registerTriggers(manual, { get: () => ({ ...base, trigger: 'manual' }) })
assert(listeners['compaction/summary-error']({ session: makeSession(), sourceEventSeqs: [2, 3], signal: { aborted: false } }, next) === 'next-result', 'manual 模式不参与压缩恢复')
console.log('  summary-error 同步契约 OK')
`

let failed = false
for (const t of targets) {
  const sandbox = join(t.dir, '__offload_compaction_test')
  console.log(`=== ${t.label} 压缩联动层 ===`)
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
console.log(failed ? '\n=== 压缩联动层有用例失败 ===' : '\n=== 压缩联动层全部通过（保留策略 / 压缩入口 / 同步恢复） ===')
process.exitCode = failed ? 1 : 0
