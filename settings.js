/**
 * 设置页的 host 半身支撑：持久化状态 + 同源 HTTP API。
 *
 * 存储照 dsh-our-free-model 的做法：`$DSH_HOME`（否则 `~/.dsh`）下自己的
 * 目录里一个 JSON 文件。理由与它一致 —— DSH 两代内核的 settings seam 形状
 * 不同，插件自持文件在 rc2 / rc3 上行为一致。
 *
 * 路由注册成 webServer 的 prefix `/api/reasoning-offload`，它比 `/api`
 * 更长，会优先命中从而绕过内核的浏览器鉴权；所以本文件自带 trust fence
 * （loopback + Host/Origin 同域 + 可选复用内核 admission）。
 *
 * 本文件不 import index.js，所有能力由 deps 注入，避免 ESM 循环依赖。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DATA_DIR_NAME = 'reasoning-offload'
export const API_PREFIX = '/api/reasoning-offload'
export const MAX_BODY_BYTES = 64 * 1024

export function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return join(homedir(), '.dsh')
}

export function settingsPath() {
  return join(resolveDshHome(), DATA_DIR_NAME, 'settings.json')
}

/** 读状态文件，坏文件/不存在都退回 defaults，绝不因存储问题让插件起不来。 */
export function loadSettings(defaults) {
  const file = settingsPath()
  try {
    if (!existsSync(file)) return { ...defaults }
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...defaults }
    return { ...defaults, ...parsed }
  } catch {
    return { ...defaults }
  }
}

/** 临时文件 + rename，写一半崩了不会留下截断的 JSON。 */
export function saveSettings(state) {
  const file = settingsPath()
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
  return file
}

function loopback(address) {
  const a = String(address ?? '').replace(/^::ffff:/, '')
  return a === '127.0.0.1' || a === '::1' || a === 'localhost'
}

function authorityOf(value) {
  try {
    return new URL(value).host
  } catch {
    return undefined
  }
}

/**
 * 轻量 trust fence：与 OFM 的 structural fence 同一思路。
 * 返回 HTTP 状态码（拒绝时）或 undefined（放行）。
 */
export function structuralRejection(req) {
  if (!loopback(req.socket?.remoteAddress)) return 403
  const host = String(req.headers?.host ?? '')
  if (host !== '' && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)) return 403
  const site = String(req.headers?.['sec-fetch-site'] ?? '')
  if (site === 'cross-site') return 403
  const origin = req.headers?.origin
  if (typeof origin === 'string' && origin !== 'null' && authorityOf(origin) !== host) return 403
  const referer = req.headers?.referer
  if (typeof referer === 'string' && authorityOf(referer) !== host) return 403
  return undefined
}

/** 优先用内核自己的 admission（有则完全跟 `/api` 同口径），没有再用结构 fence。 */
export function rejectionFor(req, connection) {
  try {
    const admit = connection?.admit
    if (typeof admit === 'function') {
      const verdict = admit.call(connection, req)
      const status = verdict && typeof verdict === 'object' ? verdict.rejection : undefined
      if (status !== undefined) return status
      return undefined
    }
    const reject = connection?.requestRejection
    if (typeof reject === 'function') {
      const status = reject.call(connection, req)
      if (status !== undefined) return status
      return undefined
    }
  } catch {
    return 503
  }
  return structuralRejection(req)
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * @param {object} deps
 * @param {() => object} deps.state 当前运行时配置（可读写的那份）
 * @param {(patch: object) => object} deps.patch 合并配置并落盘
 * @param {() => Array} deps.sessions 可剔除会话的摘要列表
 * @param {(sessionId?: string) => Promise<object>} deps.strip 立即剔除一次
 * @param {(sessionId?: string) => Promise<object>} deps.restore 恢复被剔除的思考
 * @param {() => Promise<string>} deps.runtime 运行时分支名
 * @param {() => object} [deps.connection] 内核 connection 服务（可选）
 */
export function createSettingsApi(deps) {
  return async function handler(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const routePath = url.pathname.slice(API_PREFIX.length).replace(/\/+$/, '') || '/'
    const method = String(req.method ?? 'GET').toUpperCase()
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(payload))
    }
    const rejection = rejectionFor(req, typeof deps.connection === 'function' ? deps.connection() : undefined)
    if (rejection !== undefined) return send(rejection, { error: rejection === 503 ? 'admission unavailable' : 'forbidden' })
    try {
      if (method === 'GET' && routePath === '/status') {
        return send(200, {
          ok: true,
          runtime: await deps.runtime(),
          state: deps.state(),
          statePath: settingsPath(),
          currentSessionId: typeof deps.current === 'function' ? deps.current() : undefined,
          sessions: deps.sessions(),
        })
      }
      if (method === 'POST' && routePath === '/config') {
        const patch = await readJson(req)
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return send(400, { error: 'body must be an object' })
        return send(200, { ok: true, state: deps.patch(patch) })
      }
      if (method === 'POST' && routePath === '/strip') {
        const body = await readJson(req)
        return send(200, { ok: true, ...(await deps.strip(typeof body?.sessionId === 'string' ? body.sessionId : undefined)) })
      }
      if (method === 'POST' && routePath === '/restore') {
        const body = await readJson(req)
        return send(200, { ok: true, ...(await deps.restore(typeof body?.sessionId === 'string' ? body.sessionId : undefined)) })
      }
      return send(404, { error: `unknown route ${method} ${routePath}` })
    } catch (err) {
      return send(400, { error: String(err?.message ?? err) })
    }
  }
}
