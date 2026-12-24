/**
 * 给 0.2.0-rc.2 的 @deepseek-ai/dsh-session 补「ignorable 事件写入」能力。
 *
 * 背景：rc2 的读取路径本来就认 ignorable（unknown ignorable records 保留但
 * 不进 surface），但 Session.append 只透传 sourceEventSeqs / surfaceOp，
 * 没有给外部插件写 ignorable 标记的通道；rc3 才加了 appendPluginRecord。
 * 这个补丁只加一行透传，不改任何校验或 surface 逻辑。
 *
 * 幂等；首次执行会备份；--check 只检查；--rollback 从备份还原。
 * 用法：node patch-rc2.mjs [--check|--rollback] [dsh-session/lib/index.js 路径]
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs'
import { resolve } from 'node:path'

const argv = process.argv.slice(2)
const mode = argv.includes('--rollback') ? 'rollback' : argv.includes('--check') ? 'check' : 'apply'
const positional = argv.filter(a => !a.startsWith('--'))
const target = resolve(positional[0] ?? 'D:/文档/deepseek-harness/versions/0.2.0-rc.2/node_modules/@deepseek-ai/dsh-session/lib/index.js')
const backup = `${target}.bak-before-plugin-record`

const NEEDLE = `\t\tconst surfaceMetadata = {\n\t\t\t...surfaceOpts?.sourceEventSeqs === void 0 ? {} : { sourceEventSeqs: surfaceOpts.sourceEventSeqs },\n\t\t\t...surfaceOpts?.surfaceOp === void 0 ? {} : { surfaceOp: surfaceOpts.surfaceOp }\n\t\t};`
const REPLACEMENT = `\t\tconst surfaceMetadata = {\n\t\t\t...surfaceOpts?.sourceEventSeqs === void 0 ? {} : { sourceEventSeqs: surfaceOpts.sourceEventSeqs },\n\t\t\t...surfaceOpts?.surfaceOp === void 0 ? {} : { surfaceOp: surfaceOpts.surfaceOp },\n\t\t\t...surfaceOpts?.ignorable === true ? { ignorable: true } : {}\n\t\t};`
const MARK = '...surfaceOpts?.ignorable === true ? { ignorable: true } : {}'

if (!existsSync(target)) {
  console.error(`找不到目标文件：${target}`)
  process.exit(2)
}
const source = readFileSync(target, 'utf8')

if (mode === 'rollback') {
  if (!existsSync(backup)) { console.error('没有备份可还原：' + backup); process.exit(2) }
  copyFileSync(backup, target)
  console.log('已从备份还原：' + backup)
  process.exit(0)
}

if (/export \{[^}]*appendPluginRecord/.test(source)) {
  console.log('检测到 appendPluginRecord 导出（rc3+），无需补丁。')
  process.exit(0)
}

if (source.includes(MARK)) {
  console.log('已打过补丁（幂等）：' + target)
  process.exit(0)
}

if (!source.includes(NEEDLE)) {
  console.error('未匹配到 Session.append 的 surfaceMetadata 构造，拒绝盲改。请人工核对 rc2 版本。')
  process.exit(3)
}

if (mode === 'check') {
  console.log('未打补丁；目标片段匹配正常，可以执行 apply。')
  process.exit(1)
}

if (!existsSync(backup)) copyFileSync(target, backup)
writeFileSync(target, source.replace(NEEDLE, REPLACEMENT), 'utf8')
const after = readFileSync(target, 'utf8')
if (!after.includes(MARK)) { console.error('写入后校验失败'); process.exit(4) }
console.log('补丁完成：' + target)
console.log('备份：' + backup)
console.log('需重启 DSH 后端才能生效（当前后端是 0.2.0-rc.2 / 端口 3080）。')
