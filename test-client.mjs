/**
 * 浏览器半身回归测试：不启动 DSH，用 stub 执行 client.js 的 ModuleLoader
 * bundle，验证 settings.section 注册与卡片能渲染。
 *
 * 用法：node test-client.mjs
 */
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const code = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
let spec
const sandbox = {
  window: { __ModuleLoader__: { load: s => { spec = s } } },
  document: { baseURI: 'http://127.0.0.1:3080/' },
  console, setTimeout, clearTimeout, AbortController,
}
vm.runInNewContext(code, sandbox, { filename: 'client.js' })

let failed = false
const assert = (ok, msg) => { if (!ok) { console.error('FAIL: ' + msg); failed = true } else console.log('ok  - ' + msg) }

assert(spec?.id === 'dsh-compaction-reasoning-offload', 'ModuleLoader id 正确')
const React = {
  createElement: (tag, props, ...children) => ({ tag, props, children }),
  useState: init => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useCallback: fn => fn,
}
const requireStub = name => {
  if (name === 'react') return React
  throw new Error('unexpected require: ' + name)
}
const mod = spec.factory(requireStub)
assert(mod.name === 'compaction-reasoning-offload', '插件名与 host 半身一致')
assert(JSON.stringify(mod.inject) === JSON.stringify(['slots', 'locale']), 'inject 为 slots + locale')
assert(mod.__test.API === '/api/reasoning-offload', 'API 相对 baseURI 解析正确')
assert(mod.__test.DICT.zh.nav === '思考剔除' && mod.__test.DICT.en.nav === 'Reasoning Offload', '中英文案齐全')
assert(typeof mod.apply === 'function', '导出 apply')

let registered
const ctx = {
  locale: { bind: () => k => k, register: () => () => {} },
  effect: fn => fn(),
  slots: {
    inject: (name, fn) => { assert(name === 'settings.section', '挂载 settings.section slot'); return fn() },
    register: (meta, render) => { registered = { ...meta, render }; return () => {} },
  },
}
mod.apply(ctx)
assert(registered?.name === 'settings.section', '注册的是 settings.section')
assert(registered?.id === 'compaction-reasoning-offload', 'section id 正确')
assert(registered?.order === 36, '排在 Our Free Model(35) 之后')
assert(registered?.locale === mod.__test.NS, 'locale namespace 正确')
assert(typeof registered?.render === 'function', '提供渲染函数')

const element = registered.render({})
assert(typeof element?.tag === 'function', 'render 返回 Section 组件元素')
const tree = element.tag({})
assert(tree?.tag === 'div', '渲染出卡片根节点')
const flat = JSON.stringify(tree)
for (const label of ['思考剔除', '启用剔除', '自动触发', '不自动触发（推荐）', '不自动触发（仅手动）', '触发方式', '每轮 step 前', '压缩时参与', '立即剔除一次', '恢复投影', '自动触发阈值', '保留方式', '按条数（1~10）', '只保留上轮压缩后的思考', '保留条数', '上轮压缩']) {
  assert(flat.includes(label), '卡片含控件：' + label)
}
assert(flat.includes('checkbox') && flat.includes('select') && flat.includes('number'), '卡片含可点开关/下拉/数字输入')
assert((flat.match(/"type":"checkbox"/g) ?? []).length === 2, '总开关 + 自动触发总闸两个复选框')
assert(flat.includes('恢复投影') && typeof mod.__test.DICT.zh.restoreDone === 'string', '恢复按钮与结果文案齐全')
assert(typeof mod.__test.DICT.en.restore === 'string' && typeof mod.__test.DICT.en.autoOff === 'string', '英文文案同步')
assert(typeof mod.__test.DICT.zh.restoreCandidates === 'string' && typeof mod.__test.DICT.zh.restoreHint === 'string', '诊断与提示文案齐全')
assert((flat.match(/"value":"\d+"/g) ?? []).length >= 10, '保留条数下拉给出 1~10 十个选项')

console.log(failed ? '\n=== 浏览器半身有用例失败 ===' : '\n=== 浏览器半身全部通过（设置页开关卡片可挂载、可渲染） ===')
process.exitCode = failed ? 1 : 0
