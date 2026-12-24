/**
 * dsh-compaction-reasoning-offload — 把历史思考过程「偷出」模型可见上下文
 *
 * 版本适配（2026-12-24）：0.2.0-rc.2 与 0.2.2-rc.3 双版本通吃。
 * 事件写入走 runtime.js 的自动探测；投影与工具 API 在两个版本里一致：
 *   ctx.sessions.registerMessageProjection(...) / ctx.tools.register(defineTool(...))
 *
 * 为什么不用 surface replace：dsh-session 的 assertSourceEventReferences
 * 禁止 assistant/message 携带 sourceEventSeqs，而 replace 又要求它覆盖所有
 * 被 shadow 的节点 —— 照抄 tool-result-pruner 的套路会被 session 直接拒绝。
 *
 * 为什么是「温和路线」：会话是 append-only 日志，插件只追加一条 ignorable
 * 的 plugin record（记录哪些 seq 的 reasoning 要投影掉），原始事件一字不删；
 * project() 是纯函数，只重建模型看到的消息副本。token-meter 按投影后的
 * 请求表示计价，因此不需要 compaction/prune 的影子价格事件。
 *
 * 触发设置（12-24）：trigger = manual / pre-step / on-compaction。
 * 绝不挂 session/event —— 该回调发生在 append 内部，再写事件会撞
 * "session append cannot reenter"。agent/pre-step 是 compaction-basic 自己
 * 用的挂点（async + return next() 的 waterfall），不在 append 内，安全。
 *
 * ★ on-compaction 的真实语义（12-24 修正）：包住 ctx.compaction 的三个入口
 * （compactIfNeeded / compactRegion / compactNow），在压缩事务开始前先剥
 * reasoning。理由：compaction-basic 的 buildSummarizationInput() 回放用
 * session.deriveEventMessage() —— 带我们的投影；剥完再测压力，摘要请求更轻，
 * 甚至可能直接掉到阈值下、省掉这次摘要调用。compress 的 replace 会把旧节点
 * shadow 掉，但那些 reasoning 在日志里一字不删，compaction/summary 记着
 * shadowedSeqs，随时可回放。
 * 旧实现挂 compaction/summary-error —— 那是摘要失败时的同步 waterfall 恢复，
 * 不是压缩正常路径，而且 async 回调与 boolean 契约不符；现在仅保留作兜底，
 * 改成同步写入 + 返回 true 让后端重新派生输入。
 *
 * 保留策略（12-24）：keepMode = recent（保留最近 1~10 条 assistant 思考）
 * | since-last-compaction（只保留上轮压缩检查点之后产生的思考）。
 *
 * ★ 不自动触发 + 可恢复（12-24）：autoTrigger 是所有自动挂点的总闸，默认
 * false —— 关掉后 pre-step / on-compaction / summary-error 都不动，只有卡片
 * 「立即剔除一次」和 reasoning_offload 工具会写事件。恢复投影同理：追加一条
 * plugin:reasoning-offload/restore，project() 从原始事件重建含 reasoning 的
 * 副本，按日志顺序覆盖先前的 strip；不删日志、不改 surface。恢复时自动把
 * autoTrigger 关掉，免得下一个 step 又被剥回去。
 *
 * 设置页：client.js 通过 dsh.client 声明挂浏览器半身（settings.section），
 * host 半身用 settings.js 的同源 API 读写状态文件。
 */

import { appendFileSync } from 'node:fs'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { OFFLOAD_EVENT, RESTORE_EVENT, PROJECTIONS } from './projection.js'
import { appendOffloadRecord, appendOffloadRecordSync, detectRuntime } from './runtime.js'
import { API_PREFIX, createSettingsApi, loadSettings, saveSettings } from './settings.js'

export const name = 'compaction-reasoning-offload'
export const inject = ['sessions', 'tools']

/** 专门的触发设置：manual / 每轮 step 前 / 跟着压缩走 */
export const TRIGGERS = ['manual', 'pre-step', 'on-compaction']
/** 保留策略：按最近条数 / 按上轮压缩边界 */
export const KEEP_MODES = ['recent', 'since-last-compaction']
export const MAX_KEEP_TURNS = 10

export const Config = Schema.object({
  keepLastAssistantTurns: Schema.number().default(1),
  keepMode: Schema.string().default('recent'),
  archivePath: Schema.string().default(''),
  enabled: Schema.boolean().default(true),
  trigger: Schema.string().default('manual'),
  autoTrigger: Schema.boolean().default(false),
  minReasoningChars: Schema.number().default(0),
})

const textResult = value => [{ type: 'text', text: value }]

export function normalizeTrigger(value) {
  return TRIGGERS.includes(value) ? value : 'manual'
}

/**
 * 自动挂点的唯一总闸。默认 autoTrigger=false = 不自动触发：
 * 只有明确的 true 才放行，状态文件缺字段/写坏都不会偷偷开始自动剔除。
 */
export function autoOffloadAllowed(config, trigger) {
  return config?.enabled !== false
    && config?.autoTrigger === true
    && normalizeTrigger(config?.trigger) === trigger
}

export function normalizeKeepMode(value) {
  return KEEP_MODES.includes(value) ? value : 'recent'
}

export function clampKeepTurns(value) {
  return Math.min(MAX_KEEP_TURNS, Math.max(0, Math.trunc(Number(value) || 0)))
}

/**
 * 最后一次压缩的检查点事件 seq。compaction/summary 是纯日志事件，两个版本
 * 都有；其后紧跟的 user/message（带 compactCheckpointSource）才是新 surface
 * 节点。取 summary 的 seq 作边界：seq 大于它的 assistant/message 一定是
 * 压缩之后产生的（含被本轮压缩逐字保留的尾部 + 之后的新对话）。
 * 没有压缩过的会话返回 undefined，调用方退回 recent 语义。
 * @param {import('@deepseek-ai/dsh-session').Session} session
 */
export function lastCompactionSeq(session) {
  const log = Array.isArray(session?.log) ? session.log : []
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]
    if (e?.type === 'compaction/summary') return Number(e.seq)
  }
  return undefined
}

/**
 * 选出要剥掉的历史 assistant/message 节点，并抽出 reasoning 原文供另存。
 * surface.nodes 只含当前可见节点，被压缩 shadow 掉的旧节点不在这里，
 * 所以本函数天然就是「只处理压缩后仍在场的思考」。
 * @param {import('@deepseek-ai/dsh-session').Session} session
 */
export function planReasoningOffload(session, config) {
  const nodes = [...session.surface.nodes]
  const assistantSeqs = nodes.filter(seq => session.eventAt(seq)?.type === 'assistant/message')
  const mode = normalizeKeepMode(config.keepMode)
  const boundary = mode === 'since-last-compaction' ? lastCompactionSeq(session) : undefined
  // 没有压缩边界时退回「保留最近 N 条」，避免第一次就把整份历史思考一次剥光。
  const effectiveMode = boundary === undefined ? 'recent' : mode
  const turnCount = clampKeepTurns(config.keepLastAssistantTurns)
  const keep = new Set()
  if (effectiveMode === 'since-last-compaction') {
    for (const seq of assistantSeqs) if (Number(seq) > boundary) keep.add(seq)
  } else {
    // slice(-0) === slice(0) 会变成「全保留」，0 必须显式走空数组。
    for (const seq of turnCount === 0 ? [] : assistantSeqs.slice(-turnCount)) keep.add(seq)
  }
  const seqs = []
  const archived = []
  let withoutReasoning = 0
  for (const seq of assistantSeqs) {
    if (keep.has(seq)) continue
    const event = session.eventAt(seq)
    const message = session.deriveEventMessage(event)
    const reasoning = (message?.content ?? []).filter(block => block.type === 'reasoning')
    if (reasoning.length === 0) { withoutReasoning++; continue }
    seqs.push(seq)
    archived.push({ seq, reasoning: reasoning.map(block => block.text ?? '') })
  }
  return {
    seqs, archived, assistant: assistantSeqs.length, kept: keep.size, withoutReasoning,
    mode: effectiveMode, boundary: boundary ?? null,
  }
}

/** 这批候选 reasoning 的总字符数（阈值的计量单位）。 */
export function planChars(plan) {
  return plan.archived.reduce((n, a) => n + a.reasoning.join('').length, 0)
}

/** 写一条 durable 选择事件；可选把原文追加到 JSONL 文件（「偷出来另存」）。 */
export async function offloadReasoning(session, config, plan) {
  if (plan.seqs.length === 0) return { offloaded: 0 }
  if (config.archivePath) {
    const lines = plan.archived.map(item => JSON.stringify(item)).join('\n') + '\n'
    appendFileSync(config.archivePath, lines, 'utf8')
  }
  await appendOffloadRecord(session, OFFLOAD_EVENT, { seqs: plan.seqs })
  return { offloaded: plan.seqs.length, archived: plan.archived.length }
}

/** 自动触发的统一入口：开关 / 阈值 / 幂等（剥过之后 plan 自然不再选中）。 */
export async function maybeOffload(session, config, reason) {
  if (!config.enabled) return { skipped: 'enabled=false' }
  if (!session) return { skipped: 'no session' }
  const plan = planReasoningOffload(session, config)
  const chars = planChars(plan)
  if (plan.seqs.length === 0) return { skipped: 'no reasoning candidates' }
  const min = Math.max(0, config.minReasoningChars ?? 0)
  if (chars < min) return { skipped: 'below minReasoningChars', chars, min }
  return { reason, chars, ...(await offloadReasoning(session, config, plan)) }
}

/**
 * 算出「当前仍被我们的 strip 投影掉、且还在 surface 上」的节点。
 * 按日志顺序重放 strip / restore 两类选择事件求出状态集合；已压缩 shadow
 * 的旧节点不在 surface.nodes 里，天然被排除，restore 事件绝不会指向它们。
 * @param {import('@deepseek-ai/dsh-session').Session} session
 */
export function planRestore(session) {
  const log = Array.isArray(session?.log) ? session.log : []
  const stripped = new Set()
  for (const event of log) {
    if (!Array.isArray(event?.data?.seqs)) continue
    if (event.type === OFFLOAD_EVENT) for (const seq of event.data.seqs) stripped.add(Number(seq))
    else if (event.type === RESTORE_EVENT) for (const seq of event.data.seqs) stripped.delete(Number(seq))
  }
  const seqs = []
  let chars = 0
  for (const seq of session.surface.nodes) {
    if (!stripped.has(Number(seq))) continue
    const event = session.eventAt(seq)
    if (event?.type !== 'assistant/message') continue
    const original = event.data?.message?.content ?? []
    const derived = session.deriveEventMessage(event)?.content ?? []
    const reasoning = original.filter(block => block.type === 'reasoning')
    if (reasoning.length === 0 || derived.some(block => block.type === 'reasoning')) continue
    seqs.push(seq)
    chars += reasoning.reduce((n, block) => n + String(block.text ?? '').length, 0)
  }
  return { seqs, chars }
}

/** 写一条恢复投影事件；后写覆盖先写的 strip 投影，原始日志一字不动。 */
export async function restoreReasoning(session, plan) {
  if (plan.seqs.length === 0) return { restored: 0 }
  await appendOffloadRecord(session, RESTORE_EVENT, { seqs: plan.seqs })
  return { restored: plan.seqs.length, chars: plan.chars }
}

/** 压缩服务的三个入口，全部接收一个带 .session 的 agent 参数（位置不同）。 */
export const COMPACTION_METHODS = ['compactIfNeeded', 'compactRegion', 'compactNow']

export function sessionFromCompactionArgs(args) {
  for (const arg of args) {
    if (arg && typeof arg === 'object' && arg.session && typeof arg.session.eventAt === 'function') return arg.session
  }
  return undefined
}

/**
 * 把「跟着压缩一起走」做实：包住 ctx.compaction 的入口，在压缩事务开始前
 * 剥 reasoning。与挂 agent/pre-step 相比不依赖 listener 顺序（compaction-basic
 * 自己也挂 pre-step，我们的插件后加载，必然排在它后面）。
 * 只换方法引用，不动 service definition、不动 ctx.compaction 的身份。
 */
export function wrapCompaction(ctx, state, service) {
  const svc = service ?? ctx.get?.('compaction') ?? ctx.compaction
  if (!svc || typeof svc !== 'object') return 0
  const safe = async fn => {
    try { return await fn() } catch (err) {
      ctx.logger?.warn?.(`[compaction-reasoning-offload] pre-compaction offload failed: ${err?.message ?? err}`)
      return null
    }
  }
  let wrapped = 0
  for (const name of COMPACTION_METHODS) {
    const original = svc[name]
    if (typeof original !== 'function') continue
    try {
      svc[name] = async function (...args) {
        const cfg = state.get()
        if (autoOffloadAllowed(cfg, 'on-compaction')) {
          const session = sessionFromCompactionArgs(args)
          if (session) await safe(() => maybeOffload(session, cfg, 'on-compaction'))
        }
        return original.apply(this, args)
      }
      wrapped++
    } catch (err) {
      ctx.logger?.warn?.(`[compaction-reasoning-offload] 无法包装 ${name}: ${err?.message ?? err}`)
    }
  }
  return wrapped
}

/**
 * 始终注册两个不在 append 内的挂点；回调里读 state.get()，于是设置页切换
 * trigger / enabled 不需要重载插件。失败只记日志，不吞 next()。
 */
export function registerTriggers(ctx, state) {
  if (typeof ctx.on !== 'function') return
  // 记录最近真正在跑 agent step 的会话，作为设置页「当前会话」的第一优先级。
  const touch = session => { if (session?.id) state.lastActiveId = String(session.id) }
  const safe = async (trigger, fn) => {
    try {
      return await fn()
    } catch (err) {
      ctx.logger?.warn?.(`[compaction-reasoning-offload] ${trigger} offload failed: ${err?.message ?? err}`)
      return null
    }
  }
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const config = state.get()
    touch(agent?.session)
    if (autoOffloadAllowed(config, 'pre-step') && !signal?.aborted && agent?.session) {
      await safe('pre-step', () => maybeOffload(agent.session, config, 'pre-step'))
    }
    return next()
  })
  /**
   * 摘要失败恢复是**同步 waterfall**：必须先落盘再返回 boolean，后端才会
   * 重新 derive 选区并重试（官方 image-offload 同款）。只动 sourceEventSeqs
   * 里选中的输入，避免碰热前缀或保留尾部。
   */
  ctx.on('compaction/summary-error', ({ session, sourceEventSeqs, signal }, next) => {
    const config = state.get()
    if (!autoOffloadAllowed(config, 'on-compaction') || signal?.aborted || !session) return next()
    try {
      if (!Array.isArray(sourceEventSeqs) || sourceEventSeqs.length === 0) return next()
      const plan = planReasoningOffload(session, config)
      const selected = new Set(sourceEventSeqs.map(Number))
      const seqs = plan.seqs.filter(seq => selected.has(Number(seq)))
      if (seqs.length === 0) return next()
      const archived = plan.archived.filter(item => seqs.includes(item.seq))
      const chars = archived.reduce((n, a) => n + a.reasoning.join('').length, 0)
      if (chars < Math.max(0, config.minReasoningChars ?? 0)) return next()
      if (config.archivePath) {
        appendFileSync(config.archivePath, archived.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8')
      }
      const wrote = appendOffloadRecordSync(session, OFFLOAD_EVENT, { seqs })
      if (!wrote) return next()
      ctx.logger?.info?.(`[compaction-reasoning-offload] summary-error 恢复：剥掉 ${seqs.length} 个节点的 reasoning (${chars} 字符)，请求重试`)
      return true
    } catch (err) {
      ctx.logger?.warn?.(`[compaction-reasoning-offload] summary-error offload failed: ${err?.message ?? err}`)
      return next()
    }
  })
}

/**
 * ★ ctx.sessions.store 的 value 是 live entry { id, session, carrier, ... }，
 * 不是 Session 本身（rc2 的 SessionStore.enter / rc3 同款都这么写）。曾经直接
 * 把 entry 当 session 用，导致 surface 读取抛错被 catch 吞掉 —— 设置页于是
 * 「会话: 2 / 可释放字符: 0」。这里统一解包，兼容裸 Session 的 fallback。
 */
export function sessionOf(entry) {
  if (!entry) return undefined
  if (entry.session && typeof entry.session.eventAt === 'function') return entry.session
  if (typeof entry.eventAt === 'function' && typeof entry.deriveEventMessage === 'function') return entry
  return undefined
}

/** 优先用官方 get/list，退回 store 解包；两版内核都能拿到 live 会话。 */
export function liveSessions(ctx) {
  const svc = ctx.sessions
  if (svc && typeof svc.list === 'function') {
    try {
      const list = svc.list()
      if (Array.isArray(list)) return list.map((s, i) => ({ id: String(s?.id ?? i), session: s }))
    } catch { /* fall through to store */ }
  }
  const store = svc?.store
  if (!(store instanceof Map)) return []
  return [...store].map(([id, entry]) => ({ id: String(entry?.id ?? id), session: sessionOf(entry) }))
}

/**
 * 会话的可读名字：优先最后一条 `session/title` 事件（用户改过的标题会 append
 * 新的 title 事件，所以取最后一条），副标题用 header.cwd 的末段（工作区名）。
 * 标题事件不在 surface 里，但一定在 append-only 的 session.log 中。
 */
export function describeSession(session, id) {
  const log = Array.isArray(session?.log) ? session.log : []
  let title = ''
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]
    if (e?.type === 'session/title' && typeof e.data?.title === 'string' && e.data.title.trim()) {
      title = e.data.title.trim()
      break
    }
  }
  const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : (typeof log[0]?.cwd === 'string' ? log[0].cwd : '')
  const workspace = cwd ? String(cwd).split(/[\\/]/).filter(Boolean).pop() : ''
  return { title, cwd, workspace, label: title ? `${title}${workspace ? ` · ${workspace}` : ''}` : (workspace || String(id)) }
}

/** 「当前会话」：优先最近跑过 agent step 的那个，否则取最后一条事件时间最新的 live 会话。 */
export function currentSessionId(ctx, lastActiveId) {
  const rows = liveSessions(ctx)
  if (lastActiveId && rows.some(r => r.id === lastActiveId)) return lastActiveId
  let best, bestTime = -Infinity
  for (const { id, session } of rows) {
    const log = Array.isArray(session?.log) ? session.log : []
    const time = Number(log[log.length - 1]?.time ?? 0)
    if (time > bestTime) { bestTime = time; best = id }
  }
  return best
}

/** 收集 live 会话摘要，供设置页展示、选择与诊断。 */
export function listSessionSummaries(ctx, config, currentId) {
  return liveSessions(ctx).map(({ id, session }) => {
    const info = describeSession(session, id)
    try {
      const plan = planReasoningOffload(session, config)
      const restore = planRestore(session)
      return {
        id,
        ...info,
        current: currentId !== undefined && id === currentId,
        nodes: [...session.surface.nodes].length,
        assistant: plan.assistant,
        kept: plan.kept,
        mode: plan.mode,
        boundary: plan.boundary,
        withoutReasoning: plan.withoutReasoning,
        candidates: plan.seqs.length,
        chars: planChars(plan),
        restoreCandidates: restore.seqs.length,
        restoreChars: restore.chars,
      }
    } catch (err) {
      return { id, ...info, current: currentId !== undefined && id === currentId, candidates: 0, chars: 0, error: String(err?.message ?? err) }
    }
  })
}

export function apply(ctx, config) {
  const logger = ctx.logger ?? console
  // 运行时可变状态：配置树给默认值，状态文件覆盖，设置页随时改。
  const current = loadSettings({
    keepLastAssistantTurns: clampKeepTurns(config.keepLastAssistantTurns ?? 1),
    keepMode: normalizeKeepMode(config.keepMode ?? 'recent'),
    archivePath: config.archivePath ?? '',
    enabled: config.enabled ?? true,
    trigger: normalizeTrigger(config.trigger ?? 'manual'),
    autoTrigger: config.autoTrigger === true,
    minReasoningChars: config.minReasoningChars ?? 0,
  })
  const state = {
    lastActiveId: null,
    get: () => ({ ...current }),
    patch(patch) {
      if (typeof patch.enabled === 'boolean') current.enabled = patch.enabled
      if (typeof patch.autoTrigger === 'boolean') current.autoTrigger = patch.autoTrigger
      if (patch.trigger !== undefined) current.trigger = normalizeTrigger(patch.trigger)
      if (patch.minReasoningChars !== undefined) current.minReasoningChars = Math.max(0, Number(patch.minReasoningChars) || 0)
      if (patch.keepLastAssistantTurns !== undefined) current.keepLastAssistantTurns = clampKeepTurns(patch.keepLastAssistantTurns)
      if (patch.keepMode !== undefined) current.keepMode = normalizeKeepMode(patch.keepMode)
      if (typeof patch.archivePath === 'string') current.archivePath = patch.archivePath
      try { saveSettings(current) } catch (err) { logger.warn?.(`[compaction-reasoning-offload] 状态落盘失败：${err?.message ?? err}`) }
      return state.get()
    },
  }

  for (const projection of PROJECTIONS) ctx.sessions.registerMessageProjection(projection)
  registerTriggers(ctx, state)

  const sessionById = id => {
    try {
      const got = ctx.sessions?.get?.(id)
      if (got && typeof got.eventAt === 'function') return got
    } catch { /* fall through to store */ }
    return liveSessions(ctx).find(row => row.id === id)?.session
  }
  const strip = async sessionId => {
    const targets = sessionId ? [sessionId] : liveSessions(ctx).map(row => row.id)
    const results = []
    for (const id of targets) {
      const session = sessionById(id)
      if (!session) { results.push({ id, error: 'session not found' }); continue }
      try {
        const cfg = state.get()
        const plan = planReasoningOffload(session, cfg)
        results.push({ id, ...(await offloadReasoning(session, cfg, plan)), chars: planChars(plan) })
      } catch (err) {
        results.push({ id, error: String(err?.message ?? err) })
      }
    }
    return { runtime: await detectRuntime(), results }
  }
  const restore = async sessionId => {
    const targets = sessionId ? [sessionId] : liveSessions(ctx).map(row => row.id)
    const results = []
    for (const id of targets) {
      const session = sessionById(id)
      if (!session) { results.push({ id, error: 'session not found' }); continue }
      try {
        results.push({ id, ...(await restoreReasoning(session, planRestore(session))) })
      } catch (err) {
        results.push({ id, error: String(err?.message ?? err) })
      }
    }
    // 恢复完关掉自动触发，否则下一个 step / 下一次压缩又把它剥回去。
    const patched = state.patch({ autoTrigger: false })
    return { runtime: await detectRuntime(), autoTrigger: patched.autoTrigger, results }
  }

  // webServer 是后出现的服务，用 ctx.inject 等它，别在 apply 时读一次就放弃。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], scoped => {
      const server = scoped.webServer
      if (!server || typeof server.register !== 'function') return
      const handler = createSettingsApi({
        state: state.get,
        patch: state.patch,
        sessions: () => {
          const active = currentSessionId(ctx, state.lastActiveId)
          return listSessionSummaries(ctx, state.get(), active)
        },
        current: () => currentSessionId(ctx, state.lastActiveId),
        strip,
        restore,
        runtime: detectRuntime,
        connection: () => ctx.get?.('connection'),
      })
      scoped.effect?.(() => server.register({ kind: 'prefix', path: API_PREFIX, handler }), 'compaction-reasoning-offload: settings api')
      logger.info?.(`[compaction-reasoning-offload] settings API mounted at ${API_PREFIX}`)
    })
    // compaction 是后出现的能力服务，等它就绪再包装；/compact 与压力压缩都走这三个入口。
    ctx.inject(['compaction'], scoped => {
      const service = scoped.get?.('compaction') ?? scoped.compaction ?? ctx.get?.('compaction') ?? ctx.compaction
      const wrapped = wrapCompaction(ctx, state, service)
      logger.info?.(`[compaction-reasoning-offload] compaction 入口包装 ${wrapped}/${COMPACTION_METHODS.length}`)
    })
  }

  ctx.tools.register(defineTool({
    name: 'reasoning_offload',
    description: '把历史思考过程（reasoning 块）从模型可见上下文里投影掉，原始会话日志保持不变。可选把原文另存为 JSONL。用于释放被历史思考占掉的上下文额度。带 dryRun 可先试算。',
    parameters: {
      // 不要写 required:false —— rc2 的 dsh-tools 要求 required 出现时必须为 true，
      // 否则 defineTool 在 apply 阶段抛 JsonSchemaError，整个插件「启动失败」。
      dryRun: { type: 'boolean', description: '只报告可释放的节点数与字符数，不写入事件' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => textResult(value),
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (!session) return 'ERROR: 拿不到当前 session（exec.agent.session 缺失）'
      const cfg = state.get()
      if (!cfg.enabled) return JSON.stringify({ skipped: 'enabled=false' })
      const plan = planReasoningOffload(session, cfg)
      const chars = planChars(plan)
      if (args.dryRun) {
        return JSON.stringify({
          dryRun: true,
          runtime: await detectRuntime(),
          trigger: cfg.trigger,
          autoTrigger: cfg.autoTrigger === true,
          keepMode: plan.mode,
          restoreCandidates: planRestore(session).seqs.length,
          keepLastAssistantTurns: clampKeepTurns(cfg.keepLastAssistantTurns),
          lastCompactionSeq: lastCompactionSeq(session),
          kept: plan.kept,
          candidates: plan.seqs.length,
          chars,
          minReasoningChars: Math.max(0, cfg.minReasoningChars ?? 0),
        })
      }
      // 手动调用是「专门的设置触发剔除」的直接入口，不受 trigger / 阈值约束。
      return JSON.stringify({ manual: true, trigger: cfg.trigger, chars, runtime: await detectRuntime(), ...(await offloadReasoning(session, cfg, plan)) })
    },
  }))

  detectRuntime().then(runtime => {
    console.log(`[compaction-reasoning-offload] 已注册 reasoning_offload + strip/restore 投影 (${runtime}, enabled=${current.enabled}, autoTrigger=${current.autoTrigger}, trigger=${current.trigger}, keepMode=${current.keepMode}, keepLast=${current.keepLastAssistantTurns}, minReasoningChars=${current.minReasoningChars})`)
  }).catch(err => {
    console.error('[compaction-reasoning-offload] 运行时探测失败', err)
  })
}
