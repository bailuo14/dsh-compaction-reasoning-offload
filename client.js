/**
 * dsh-compaction-reasoning-offload — 浏览器半身。
 *
 * 照 dsh-our-free-model 的写法：手写 ModuleLoader bundle，无构建步骤，
 * 除 shell 已提供的 react 外不依赖别的包。通过 `settings.section` slot
 * 在设置页左侧挂一个「思考剔除」条目，右侧是可点的开关卡片：
 *   总开关 / 自动触发总闸 / 触发方式 / 阈值 / 保留方式 / 会话选择
 *   + 「立即剔除一次」「恢复投影」。
 *
 * 数据走插件自己的同源 `/api/reasoning-offload/*` 路由（host 半身注册），
 * 不走 typed Remote binding —— 与 OFM 相同的跨内核稳定性考量。
 * 颜色只用中性半透明灰 + inherit，深浅主题都能读。
 */
window.__ModuleLoader__.load({
  id: 'dsh-compaction-reasoning-offload',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const { createElement: h, useState, useEffect, useCallback } = React

    const NS = 'settings.compactionReasoningOffload'
    const inject = ['slots', 'locale']
    const API = (() => {
      try { return new URL('api/reasoning-offload', document.baseURI).pathname } catch { return '/api/reasoning-offload' }
    })()

    const DICT = {
      zh: {
        nav: '思考剔除',
        title: '思考剔除',
        desc: '把历史 assistant/message 的 reasoning 块从模型可见上下文里投影掉；原始日志一字不改。',
        runtime: '运行时',
        statePath: '状态文件',
        enabled: '启用剔除',
        autoTrigger: '自动触发',
        autoOff: '不自动触发（推荐）',
        autoOn: '已开启',
        autoTriggerHint: '关掉后任何挂点都不会自动剔除，只有下面的按钮和工具会动；恢复投影时会自动关掉它。',
        trigger: '触发方式',
        manual: '不自动触发（仅手动）',
        'pre-step': '每轮 step 前',
        'on-compaction': '压缩时参与',
        threshold: '自动触发阈值（字符）',
        keepMode: '保留方式',
        keepRecent: '保留最近 N 条思考',
        recent: '按条数（1~10）',
        'since-last-compaction': '只保留上轮压缩后的思考',
        keepTurns: '保留条数',
        compaction: '上轮压缩',
        noCompaction: '未压缩过（按条数保留）',
        keepModeHint: '「压缩时参与」会在压缩事务开始前先剥掉旧思考，让摘要请求与压力测量都变轻；被压缩遮蔽的旧思考仍完整留在日志里。',
        save: '保存',
        sessions: '会话',
        allSessions: '全部会话',
        strip: '立即剔除一次',
        restore: '恢复投影',
        stripHint: '手动剔除不受触发方式与阈值限制，只改模型看到的那份。',
        restoreHint: '把被剔除的思考放回模型可见上下文：日志仍一字不改，但会重新占用上下文并打一次 prompt cache。',
        restoreDone: '恢复完成',
        restoreFailed: '恢复失败',
        restoreCandidates: '可恢复节点',
        restoreChars: '可恢复字符',
        loading: '读取中…',
        unavailable: '拿不到后端状态，插件可能未加载或路由未注册。',
        saved: '已保存，立即生效',
        saveFailed: '保存失败',
        stripDone: '剔除完成',
        stripFailed: '剔除失败',
        candidates: '可剔除节点',
        chars: '可释放字符',
        diag: '会话诊断',
        nodes: '节点',
        assistant: 'assistant',
        kept: '保留最近',
        stripped: '已剥/无思考',
        noSessions: '当前没有 live 会话（会话需要在 DSH 里打开）',
        current: '当前会话',
        noCurrent: '未识别到当前会话',
        currentHint: '「当前会话」按最近活动自动判定，也可以从下拉里指定别的会话。',
      },
      en: {
        nav: 'Reasoning Offload',
        title: 'Reasoning Offload',
        desc: 'Project historical reasoning blocks out of the model-visible context; the append-only log is untouched.',
        runtime: 'Runtime',
        statePath: 'State file',
        enabled: 'Enable offload',
        autoTrigger: 'Auto trigger',
        autoOff: 'Off (recommended)',
        autoOn: 'On',
        autoTriggerHint: 'When off, no hook offloads automatically; only the buttons and the tool do. Restoring turns this off automatically.',
        trigger: 'Trigger',
        manual: 'No auto trigger (manual only)',
        'pre-step': 'Before every agent step',
        'on-compaction': 'During compaction',
        threshold: 'Auto-trigger threshold (chars)',
        keepMode: 'Retention',
        keepRecent: 'Keep last N reasonings',
        recent: 'By count (1-10)',
        'since-last-compaction': 'Keep only post-compaction reasoning',
        keepTurns: 'Keep count',
        compaction: 'Last compaction',
        noCompaction: 'No prior compaction (falling back to count)',
        keepModeHint: 'During compaction, old reasoning is offloaded before the compaction transaction starts, so the summarizer and pressure measurement both get lighter. Shadowed reasoning stays intact in the log.',
        save: 'Save',
        sessions: 'Session',
        allSessions: 'All sessions',
        strip: 'Offload now',
        restore: 'Restore projection',
        stripHint: 'A manual offload ignores trigger and threshold; only the projected copy changes.',
        restoreHint: 'Puts the offloaded reasoning back into model-visible context. The log is untouched, but context usage grows and the prompt cache takes one hit.',
        restoreDone: 'Restore done',
        restoreFailed: 'Restore failed',
        restoreCandidates: 'Restorable',
        restoreChars: 'Restorable chars',
        loading: 'Loading…',
        unavailable: 'Backend status unavailable — the plugin or its API route may not be loaded.',
        saved: 'Saved, effective immediately',
        saveFailed: 'Save failed',
        stripDone: 'Offload done',
        stripFailed: 'Offload failed',
        candidates: 'Candidates',
        chars: 'Releasable chars',
        diag: 'Session diagnostics',
        nodes: 'Nodes',
        assistant: 'assistant',
        kept: 'Kept',
        stripped: 'No reasoning',
        noSessions: 'No live sessions (open a session in DSH first)',
        current: 'Current session',
        noCurrent: 'No current session detected',
        currentHint: 'The current session is picked by recent activity; you can also choose another one below.',
      },
    }

    async function api(path, options) {
      const { timeout = 8000, ...fetchOptions } = options ?? {}
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), timeout)
      try {
        const response = await fetch(`${API}${path}`, { ...fetchOptions, redirect: 'error', signal: ctrl.signal })
        const text = await response.text()
        let payload
        try { payload = text === '' ? {} : JSON.parse(text) } catch { payload = { error: text.slice(0, 200) } }
        if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`)
        return payload
      } finally {
        clearTimeout(timer)
      }
    }

    const post = (path, body) => api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      ...body === undefined ? {} : { body: JSON.stringify(body) },
    })

    const S = {
      card: { border: '1px solid rgba(127,127,127,.35)', borderRadius: '12px', padding: '18px', margin: '12px 0', background: 'rgba(127,127,127,.06)' },
      row: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', margin: '10px 0' },
      label: { fontSize: '13px', opacity: .85, minWidth: '150px' },
      hint: { fontSize: '12px', opacity: .6, lineHeight: '1.6' },
      meta: { fontSize: '12px', opacity: .65, wordBreak: 'break-all' },
      title: { fontSize: '20px', fontWeight: 600, margin: '0 0 6px' },
      button: { border: '1px solid rgba(92,141,255,.55)', borderRadius: '8px', padding: '6px 14px', background: 'rgba(92,141,255,.16)', color: 'inherit', cursor: 'pointer', fontSize: '13px' },
      buttonAlt: { border: '1px solid rgba(127,127,127,.55)', borderRadius: '8px', padding: '6px 14px', background: 'rgba(127,127,127,.12)', color: 'inherit', cursor: 'pointer', fontSize: '13px' },
      input: { border: '1px solid rgba(127,127,127,.45)', borderRadius: '8px', padding: '6px 10px', background: 'transparent', color: 'inherit', fontSize: '13px' },
      badge: { border: '1px solid rgba(127,127,127,.4)', borderRadius: '999px', padding: '2px 10px', fontSize: '12px', opacity: .8 },
      message: { fontSize: '13px', marginTop: '10px', opacity: .9 },
    }

    function Section() {
      const t = k => DICT.zh[k] ?? k
      const [status, setStatus] = useState(null)
      const [message, setMessage] = useState('')
      const [threshold, setThreshold] = useState('')
      const [sessionId, setSessionId] = useState('@current')
      const state = status?.state ?? {}
      const sessions = status?.sessions ?? []
      const current = status?.currentSessionId
      const currentLabel = sessions.find(s => s.id === current)?.label ?? current

      const reload = useCallback(() => {
        api('/status').then(payload => {
          setStatus(payload)
          setThreshold(String(payload?.state?.minReasoningChars ?? 0))
        }).catch(err => setMessage(`${t('unavailable')} (${String(err?.message ?? err)})`))
      }, [])
      useEffect(() => { reload() }, [reload])

      const save = async patch => {
        try {
          await post('/config', patch)
          setMessage(t('saved'))
          await reload()
        } catch (err) { setMessage(`${t('saveFailed')}: ${String(err?.message ?? err)}`) }
      }
      const runAction = async (action, doneKey, failKey, countKey) => {
        if (sessionId === '@current' && !current) { setMessage(t('noCurrent')); return }
        const target = sessionId === '@current' ? current : sessionId
        try {
          const result = await post(`/${action}`, target ? { sessionId: target } : {})
          const done = (result?.results ?? []).reduce((n, row) => n + (row[countKey] || 0), 0)
          setMessage(`${t(doneKey)}: ${done}${result?.autoTrigger === false ? ` · ${t('autoOff')}` : ''}`)
          await reload()
        } catch (err) { setMessage(`${t(failKey)}: ${String(err?.message ?? err)}`) }
      }
      const strip = () => runAction('strip', 'stripDone', 'stripFailed', 'offloaded')
      const restore = () => runAction('restore', 'restoreDone', 'restoreFailed', 'restored')

      const children = [
        h('h2', { style: S.title }, t('title')),
        h('div', { style: S.hint }, t('desc')),
        h('div', { style: S.row }, [
          h('span', { style: S.badge }, `${t('runtime')}: ${status?.runtime ?? t('loading')}`),
          h('span', { style: S.badge }, `${t('sessions')}: ${sessions.length}`),
          h('span', { style: S.badge }, `${t('chars')}: ${sessions.reduce((n, s) => n + (s.chars || 0), 0)}`),
          h('span', { style: S.badge }, `${t('autoTrigger')}: ${state.autoTrigger === true ? t('autoOn') : t('autoOff')}`),
          h('span', { style: { ...S.badge, wordBreak: 'break-all' } }, `${t('current')}: ${currentLabel || t('noCurrent')}`),
        ]),
        h('div', { style: S.meta }, `${t('statePath')}: ${status?.statePath ?? '—'}`),
        status ? h('div', { style: { ...S.meta, marginTop: '10px' } }, [
          `${t('diag')}:`,
          sessions.length === 0 ? ` ${t('noSessions')}` : '',
          ...sessions.map(s => h('div', { key: s.id, style: { ...S.meta, marginTop: '4px' } },
            `· ${s.current ? '★ ' : ''}${s.label || s.id} (${s.id}) · ${t('nodes')} ${s.nodes ?? '?'} · ${t('assistant')} ${s.assistant ?? '?'} · ${t('kept')} ${s.kept ?? '?'} · ${t('stripped')} ${s.withoutReasoning ?? '?'} · ${t('compaction')} ${s.boundary ?? t('noCompaction')} · ${t('candidates')} ${s.candidates} · ${t('chars')} ${s.chars} · ${t('restoreCandidates')} ${s.restoreCandidates ?? 0} · ${t('restoreChars')} ${s.restoreChars ?? 0}${s.error ? ` · ERR ${s.error}` : ''}`)),
        ]) : null,
        h('div', { style: S.row }, [
          h('label', { style: S.label }, t('enabled')),
          h('input', {
            type: 'checkbox', checked: state.enabled === true,
            onChange: e => save({ enabled: Boolean(e?.target?.checked) }),
          }),
        ]),
        h('div', { style: S.row }, [
          h('label', { style: S.label }, t('autoTrigger')),
          h('input', {
            type: 'checkbox', checked: state.autoTrigger === true,
            onChange: e => save({ autoTrigger: Boolean(e?.target?.checked) }),
          }),
          h('span', { style: S.hint }, state.autoTrigger === true ? t('autoOn') : t('autoOff')),
        ]),
        h('div', { style: S.hint }, t('autoTriggerHint')),
        h('div', { style: S.row }, [
          h('label', { style: S.label }, t('trigger')),
          h('select', { style: S.input, value: state.trigger ?? 'manual', onChange: e => save({ trigger: String(e?.target?.value ?? 'manual') }) }, [
            h('option', { value: 'manual' }, t('manual')),
            h('option', { value: 'pre-step' }, t('pre-step')),
            h('option', { value: 'on-compaction' }, t('on-compaction')),
          ]),
        ]),
        h('div', { style: S.row }, [
          h('label', { style: S.label }, t('threshold')),
          h('input', {
            type: 'number', min: 0, style: S.input, value: threshold,
            onChange: e => setThreshold(String(e?.target?.value ?? '')),
          }),
          h('button', { style: S.button, onClick: () => save({ minReasoningChars: Number(threshold) || 0 }) }, t('save')),
        ]),
        h('div', { style: S.row }, [
          h('label', { style: S.label }, t('keepMode')),
          h('select', { style: S.input, value: state.keepMode ?? 'recent', onChange: e => save({ keepMode: String(e?.target?.value ?? 'recent') }) }, [
            h('option', { value: 'recent' }, t('recent')),
            h('option', { value: 'since-last-compaction' }, t('since-last-compaction')),
          ]),
        ]),
        h('div', { style: S.row }, [
          h('label', { style: S.label }, t('keepTurns')),
          h('select', {
            style: S.input,
            value: String(Math.min(10, Math.max(1, Number(state.keepLastAssistantTurns ?? 1)))),
            disabled: (state.keepMode ?? 'recent') === 'since-last-compaction',
            onChange: e => save({ keepLastAssistantTurns: Number(e?.target?.value ?? 1) }),
          }, Array.from({ length: 10 }, (_, i) => h('option', { key: i + 1, value: String(i + 1) }, String(i + 1)))),
          h('span', { style: S.hint }, t('keepRecent')),
        ]),
        h('div', { style: S.hint }, t('keepModeHint')),
        h('div', { style: S.row }, [
          h('label', { style: S.label }, t('sessions')),
          h('select', { style: S.input, value: sessionId, onChange: e => setSessionId(String(e?.target?.value ?? '')) }, [
            h('option', { value: '@current' }, `${t('current')} · ${currentLabel || t('noCurrent')}`),
            h('option', { value: '' }, t('allSessions')),
            ...sessions.map(s => h('option', { value: s.id }, `${s.current ? '★ ' : ''}${s.label || s.id} · ${t('candidates')} ${s.candidates} · ${t('chars')} ${s.chars}`)),
          ]),
          h('button', { style: S.button, onClick: strip }, t('strip')),
          h('button', { style: S.buttonAlt, onClick: restore }, t('restore')),
        ]),
        h('div', { style: S.hint }, t('stripHint')),
        h('div', { style: S.hint }, t('restoreHint')),
        h('div', { style: S.hint }, t('currentHint')),
        message ? h('div', { style: S.message }, message) : null,
      ]
      return h('div', { style: S.card }, children)
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'reasoning-offload: dictionaries')
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'compaction-reasoning-offload',
        order: 36,
        label: () => t('nav'),
        locale: NS,
      }, props => h(Section, { ...props })))
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = 'compaction-reasoning-offload'
    exports.__test = { Section, api, post, DICT, NS, API, S }
    return module.exports
  },
})
