/**
 * Message-projection 定义（rc2 / rc3 通用）
 *
 * 依据：@deepseek-ai/dsh-compaction-image-offload 的 projection 实现，以及
 * @deepseek-ai/dsh-session 的 surface fold（planSurfaceEvent 的投影分支）。
 *
 * 官方 image/offload 的做法：事件只记录「选择」，纯函数 project() 把当前
 * 消息重建成 immutable 副本，surface 节点与消息身份都不变，contentGeneration +1。
 * token-meter 的 measurement projection 会按投影后的消息计量，因此不需要
 * compaction/prune 的影子价格事件。
 *
 * 这里把同样的机制用在 assistant/message 的 reasoning 块上：
 *   strip   —— 从模型可见副本里过滤 reasoning（原始事件不动）
 *   restore —— 从原始事件重建含 reasoning 的副本，覆盖先前的 strip
 * foldSurface 的 applySurfacePlan 按日志顺序把 project() 返回的 Map 写进
 * state.projectedMessages，同 seq 后写覆盖先写，所以「恢复」只需再追加一条
 * 投影事件，不需要删日志、不需要 replace、不需要改 surface 节点。
 *
 * deepFreeze 用本地实现，避免再绑一个 @deepseek-ai/dsh-util-values 的版本锚点。
 */

/** 实验性 plugin record 语法（rc3 校验规则）：plugin: + slash 分隔的小写段 */
export const OFFLOAD_EVENT = 'plugin:reasoning-offload/strip'
export const RESTORE_EVENT = 'plugin:reasoning-offload/restore'

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const item of Object.values(value)) deepFreeze(item)
  }
  return value
}

function isSeq(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

/**
 * 投影事件的公共结构校验：seqs 必须是非空、无重复、且都指向当前 surface 的
 * assistant/message 节点。指向已被压缩 shadow 的 seq 一律拒绝 —— 这正是
 * 日志重放不会写到脏节点的原因。
 */
function validateSeqs(event, context, kind) {
  const data = event.data
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || !Array.isArray(data.seqs) || data.seqs.length === 0) {
    throw new Error(`reasoning-offload/${kind}: data must contain a nonempty seqs array`)
  }
  const nodes = new Set(context.nodes)
  const seen = new Set()
  for (const seq of data.seqs) {
    if (!isSeq(seq)) throw new Error(`reasoning-offload/${kind}: invalid seq ${seq}`)
    if (seen.has(seq)) throw new Error(`reasoning-offload/${kind}: duplicate seq ${seq}`)
    seen.add(seq)
    if (!nodes.has(seq)) throw new Error(`reasoning-offload/${kind}: seq ${seq} is not a current surface node`)
    const source = context.events[seq - context.baseSeq]
    if (source?.type !== 'assistant/message') {
      throw new Error(`reasoning-offload/${kind}: seq ${seq} must be assistant/message`)
    }
  }
  return seen
}

const hasReasoning = message => (message?.content ?? []).some(block => block.type === 'reasoning')

/** @type {import('@deepseek-ai/dsh-session').SessionMessageProjection} */
export const reasoningOffloadProjection = {
  type: OFFLOAD_EVENT,
  project(event, context) {
    const seqs = validateSeqs(event, context, 'strip')
    const messages = new Map()
    for (const seq of seqs) {
      const source = context.events[seq - context.baseSeq]
      // context.messages 是同一日志前缀里已提交的投影结果，链式叠加必须读它。
      const message = context.messages.get(seq) ?? source.data.message
      const content = message.content.filter(block => block.type !== 'reasoning')
      if (content.length === message.content.length) {
        throw new Error(`reasoning-offload: seq ${seq} has no remaining reasoning block`)
      }
      messages.set(seq, deepFreeze({ ...message, content }))
    }
    return messages
  },
}

/** @type {import('@deepseek-ai/dsh-session').SessionMessageProjection} */
export const reasoningRestoreProjection = {
  type: RESTORE_EVENT,
  project(event, context) {
    const seqs = validateSeqs(event, context, 'restore')
    const messages = new Map()
    for (const seq of seqs) {
      const source = context.events[seq - context.baseSeq]
      const original = source.data.message
      const current = context.messages.get(seq) ?? original
      // 恢复只认「原文有、当前副本没有」这一种状态，避免误覆盖别的插件的投影。
      if (!hasReasoning(original) || hasReasoning(current)) {
        throw new Error(`reasoning-offload: seq ${seq} has no offloaded reasoning to restore`)
      }
      messages.set(seq, deepFreeze({ ...original, content: [...original.content] }))
    }
    return messages
  },
}

export const PROJECTIONS = [reasoningOffloadProjection, reasoningRestoreProjection]
