/**
 * 离线端到端验证：不启动 DSH，直接用 rc2 的 dsh-session 折我们的投影。
 *
 * 验证四件事：
 *  1. ignorable 的 plugin record 不进 surface（nodes 不变）
 *  2. 投影后的消息剥掉了 reasoning、保留 text / tool-call
 *  3. 原始事件里的 reasoning 一字未删（append-only）
 *  4. 无投影时该事件被当 log-only 跳过，不破坏会话
 *
 * 用法：node test-offline.mjs [--rc3]
 *   --rc3 用 0.2.2-rc.3 的 dsh-session 再跑一遍（验证真·双版本适配）
 */
import { pathToFileURL } from 'node:url'
import { reasoningOffloadProjection, PROJECTIONS, OFFLOAD_EVENT, RESTORE_EVENT } from './projection.js'

const RC2_LIB = 'D:/文档/deepseek-harness/versions/0.2.0-rc.2/node_modules/@deepseek-ai/dsh-session/lib/index.js'
const RC3_LIB = 'D:/文档/deepseek-harness/versions/0.2.2-rc.3/node_modules/.pnpm/@deepseek-ai+dsh-session@0._8cdd61b1154f5d685261866b42f1df49/node_modules/@deepseek-ai/dsh-session/lib/index.js'
const isRc3 = process.argv.includes('--rc3')
const SESSION_LIB = isRc3 ? RC3_LIB : RC2_LIB
const mod = await import(pathToFileURL(SESSION_LIB).href)
const { foldSurface, Session } = mod
console.log(`=== ${isRc3 ? '0.2.2-rc.3' : '0.2.0-rc.2'} ===`)

const env = (seq, type, data, extra = {}) => ({ seq, time: 1700000000000 + seq, type, data, ...extra })
const append = { surfaceOp: 'append' }

const events = [
  env(0, 'system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, append),
  env(1, 'user/message', { role: 'user', content: [{ type: 'text', text: '问题一' }] }, append),
  env(2, 'assistant/message', { message: { role: 'assistant', content: [
    { type: 'reasoning', text: '思考一（很长）' },
    { type: 'text', text: '答案一' },
    { type: 'tool-call', id: 'c1', name: 'foo', arguments: {} },
  ] } }, append),
  env(3, 'assistant/message', { message: { role: 'assistant', content: [
    { type: 'reasoning', text: '思考二' },
    { type: 'text', text: '答案二' },
  ] } }, append),
  env(4, OFFLOAD_EVENT, { seqs: [2] }, { ignorable: true }),
]

const assert = (ok, msg) => { if (!ok) { console.error('FAIL: ' + msg); process.exitCode = 1 } else console.log('ok  - ' + msg) }

// 1) 带投影
const folded = foldSurface(events, [reasoningOffloadProjection])
assert(JSON.stringify(folded.nodes) === JSON.stringify([0, 1, 2, 3]), 'ignorable 事件不进 surface，nodes 不变')
const projected = folded.projectedMessages.get(2)
assert(projected !== undefined, '投影产出了 seq 2 的新消息')
assert(!projected.content.some(b => b.type === 'reasoning'), '投影后消息不含 reasoning')
assert(projected.content.some(b => b.type === 'text' && b.text === '答案一'), '投影后 text 保留')
assert(projected.content.some(b => b.type === 'tool-call' && b.id === 'c1'), '投影后 tool-call 保留')
assert(Object.isFrozen(projected) && Object.isFrozen(projected.content), '投影消息是 immutable 副本')
assert(folded.projectedMessages.get(3) === undefined, '未选中的 seq 3 保持原样')
assert(events[2].data.message.content.some(b => b.type === 'reasoning' && b.text === '思考一（很长）'), '原始日志里的 reasoning 一字未删')

// 2) 无投影（模拟插件未加载、旧版读会话）
const plain = foldSurface(events)
assert(JSON.stringify(plain.nodes) === JSON.stringify([0, 1, 2, 3]), '无投影时事件被当 log-only 跳过，会话不坏')
assert(plain.projectedMessages.size === 0, '无投影时不产生消息副本')

// 3) 错误分支：选中已无 reasoning 的节点应被拒绝
try {
  const bad = [...events.slice(0, 4), env(4, OFFLOAD_EVENT, { seqs: [2] }, { ignorable: true })]
  foldSurface([...bad, env(5, OFFLOAD_EVENT, { seqs: [2] }, { ignorable: true })], [reasoningOffloadProjection])
  console.error('FAIL: 重复剥离应抛错')
  process.exitCode = 1
} catch (err) {
  assert(/no remaining reasoning block/.test(err.message), '重复剥离被投影校验拦下：' + err.message)
}

// 4) 真·Session.append 路径：验证内核补丁，以及 index.js 用到的三个 Session API
const session = Session.create('offline-test', undefined, undefined, 0, [reasoningOffloadProjection])
for (const e of events.slice(0, 4)) {
  session.append(e.type, e.data, { surfaceOp: 'append' })
}
assert(JSON.stringify([...session.surface.nodes]) === JSON.stringify([0, 1, 2, 3]), 'Session.append 正常构造 surface')
assert(session.eventAt(2)?.type === 'assistant/message', 'session.eventAt 可用（index.js 依赖）')
assert(session.deriveEventMessage(session.eventAt(2)).content.length === 3, 'session.deriveEventMessage 可用（index.js 依赖）')
try {
  const wrote = isRc3
    ? mod.appendPluginRecord(session, OFFLOAD_EVENT, { seqs: [2] })
    : session.append(OFFLOAD_EVENT, { seqs: [2] }, { ignorable: true })
  assert(isRc3 || wrote.ignorable === true, isRc3 ? '官方 appendPluginRecord 写出事件' : '内核补丁生效：append 写出了 ignorable 事件')
  assert(JSON.stringify([...session.surface.nodes]) === JSON.stringify([0, 1, 2, 3]), '写事件后 surface 节点不变')
  const after = session.deriveEventMessage(session.eventAt(2))
  assert(after.content.length === 2 && !after.content.some(b => b.type === 'reasoning'), '模型侧消息已剥掉 reasoning，text/tool-call 仍在')
  assert(session.eventAt(2).data.message.content.length === 3, '日志侧原始消息仍是 3 个块')
} catch (err) {
  assert(false, 'Session.append 写 ignorable 失败（是否忘了跑 patch-rc2.mjs？）：' + err.message)
}

// 5) restore 投影：同样 ignorable，按日志顺序覆盖先前的 strip
const restored = foldSurface([...events, env(5, RESTORE_EVENT, { seqs: [2] }, { ignorable: true })], PROJECTIONS)
assert(JSON.stringify(restored.nodes) === JSON.stringify([0, 1, 2, 3]), 'restore 事件不进 surface')
assert(restored.projectedMessages.get(2).content.some(b => b.type === 'reasoning'), '恢复投影把 reasoning 放回模型侧副本')
assert(events[2].data.message.content.length === 3, '恢复后原始日志仍一字未动')
assert(foldSurface([...events, env(5, RESTORE_EVENT, { seqs: [2] }, { ignorable: true })]).projectedMessages.size === 0, '插件未加载时 restore 也被跳过')

console.log(process.exitCode ? '\n=== 有用例失败 ===' : '\n=== 全部通过：rc2 内核补丁 + 投影协议 + 恢复 + Session API 成立 ===')
