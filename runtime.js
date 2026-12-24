/**
 * 跨版本事件写入适配层（rc2 / rc3 通吃）
 *
 * 0.2.2-rc.3+：@deepseek-ai/dsh-session 导出实验 API appendPluginRecord，
 *   内部走 Session.#appendRecord，写出的事件带 ignorable: true。
 * 0.2.0-rc.2：没有这个导出，Session.append(type, data, opts) 也只透传
 *   sourceEventSeqs / surfaceOp，不写 ignorable —— 而 surfaceOpOf 要求未知
 *   事件类型必须带 ignorable 才放行。所以 rc2 需要先跑 patch-rc2.mjs
 *   给内核补一行「透传 ignorable」，之后同样用 session.append 写事件。
 *
 * 这里故意用动态 import + duck typing，不做静态导入：
 * 在 rc2 上静态 import 一个不存在的命名导出会让整个插件加载直接失败。
 */

let cachedModule

async function sessionModule() {
  if (cachedModule !== undefined) return cachedModule
  try {
    cachedModule = await import('@deepseek-ai/dsh-session')
  } catch {
    cachedModule = null
  }
  return cachedModule
}

/** 运行时分支名，供工具返回值与日志排查用。 */
export async function detectRuntime() {
  const mod = await sessionModule()
  if (typeof mod?.appendPluginRecord === 'function') return 'rc3-official'
  return 'rc2-patched'
}

/**
 * 追加一条 ignorable 的 plugin record（事件只记「选择」，不改 surface 节点）。
 * 返回写入的事件（含 seq）。
 * @param {object} session DSH Session 实例
 * @param {string} type plugin: 命名空间事件名
 * @param {object} data JSON 可序列化负载
 */
function appendSync(mod, session, type, data) {
  if (typeof mod?.appendPluginRecord === 'function') {
    return mod.appendPluginRecord(session, type, data)
  }
  if (typeof session?.append !== 'function') {
    throw new Error('reasoning-offload: 拿不到 session.append，且当前 dsh-session 没有 appendPluginRecord')
  }
  try {
    return session.append(type, data, { ignorable: true })
  } catch (err) {
    // rc2 未打补丁时，surfaceOpOf 会拒绝未知类型；给一条可执行的提示。
    throw new Error(
      `reasoning-offload: 当前 0.2.0-rc.2 内核尚未支持 ignorable 事件，请先运行 ` +
      `node D:/AI/.lmstudio/Qwen3.8/dsh-reasoning-offload/patch-rc2.mjs 后重启 DSH。` +
      `（原始错误：${err?.message ?? err}）`,
    )
  }
}

export async function appendOffloadRecord(session, type, data) {
  return appendSync(await sessionModule(), session, type, data)
}

/**
 * 同步版本：compaction/summary-error 是同步 waterfall，返回 boolean 之前必须
 * 已经把事件写进日志，不能用 async。apply() 启动时 detectRuntime() 会预热
 * cachedModule，所以正常运行时这里一定有值；缓存缺失只可能是 rc3 极早期，
 * 此时返回 undefined 让调用方 next()，绝不猜测分支。
 */
export function appendOffloadRecordSync(session, type, data) {
  if (cachedModule === undefined) return undefined
  return appendSync(cachedModule, session, type, data)
}
