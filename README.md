# dsh-compaction-reasoning-offload

把历史 `reasoning` 块从模型可见上下文里投影掉，**原始会话日志一字不改**，随时可恢复。

适配 DSH `0.2.0-rc.2` 起的 0.2.x 这一代（含 `0.2.2-rc.5`）；需要更新版本的更新请到 B 站
带一个能在设置页直接点的开关卡片。

---

## 为什么做这个

DSH 的会话是 append-only 事件日志，历史 assistant 消息里的 `reasoning` 会一直留在模型可见上下文里。实测一次压缩的遮蔽范围内：

| 项 | 值 |
| --- | --- |
| shadowed 节点 | 1,039 |
| 带 reasoning 的 assistant | 513 条 |
| reasoning 字符数 | 526,937（约 13.2 万 token，4 字符/token 启发式） |
| 占该范围文本量 | **93.4%** |

也就是说，一次 `/compact` 的摘要输入几乎全在为旧思考过程付钱。

一次剔除的实测：provider usage `93,140 → 73,861`，**下降 19,279 tokens**；涉及 194 个 assistant 节点、65,294 字符 reasoning。

## 原理

插件全程只有一种写操作：往日志追加一条 `ignorable` 的 plugin record。

1. 追加 `plugin:reasoning-offload/strip`，`data.seqs` 指向要剥的 `assistant/message` seq。
2. `ctx.sessions.registerMessageProjection()` 注册投影（官方 `image-offload` 同款机制，非自建旁路）。
3. `project()` 是纯函数，重建 immutable 消息副本，只过滤 `reasoning`，`text` / `tool-call` 原样保留。
4. 模型拿到的是 `session.deriveEventMessage(event)` 这份投影后的副本；计量层读原始 `deriveEventMessage(event)`。

`foldSurface` 按日志顺序把 `project()` 返回的 Map 写进 `projectedMessages`，**同 seq 后写覆盖先写**。所以恢复不需要删日志：再追加一条 `plugin:reasoning-offload/restore`，从原始事件重建含 reasoning 的副本盖回去即可。

插件未加载时，这两条事件都被当作 log-only 跳过，旧版本读取会话不会出错。

### 为什么不直接删

- 会话 append-only，回放依赖事件序列，删一条就破坏 replay 与 `compaction/summary.shadowedSeqs`。
- 用 `compaction/prune` 的 replace 换掉 `assistant/message` 会被 `assertSourceEventReferences` 否决。
- 挂 `session/event` 再写事件会撞 `session append cannot reenter`。

## 安装

纯文件安装，不动核心程序：

1. 把本目录（或 `files` 列出的文件）放到 profile 的 `node_modules/dsh-compaction-reasoning-offload/`。
2. 在 profile 的 `cordis.patch.yml` 追加：

```yaml
- insert:
    - id: compaction-reasoning-offload
      name: dsh-compaction-reasoning-offload
      config:
        keepLastAssistantTurns: 1
        keepMode: recent
        archivePath: ''
        enabled: true
        autoTrigger: false
        trigger: manual
        minReasoningChars: 0
```

3. **仅 `0.2.0-rc.2` 需要**给 `dsh-session` 内核打一行 ignorable 透传补丁：

```bash
node patch-rc2.mjs            # 幂等
node patch-rc2.mjs --check    # 查状态
node patch-rc2.mjs --rollback # 回滚，备份 index.js.bak-before-plugin-record
```

4. 重启 DSH。`0.2.2-rc.3` 及之后的 0.2.x（含 `0.2.2-rc.5`）走官方 `appendPluginRecord`，不需要第 3 步。

运行时状态写在 `DSH_HOME/reasoning-offload/settings.json`（temp + rename），**它覆盖配置树**，所以设置页改的值重启后仍在。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `autoTrigger` | `false` | **自动触发总闸**。false 时只有按钮和工具会动 |
| `trigger` | `manual` | `manual`（不自动触发）/ `pre-step` / `on-compaction` |
| `keepMode` | `recent` | `recent`（按条数保留）/ `since-last-compaction` |
| `keepLastAssistantTurns` | `1` | `recent` 模式下保留最近 1~10 条思考，钳在 0~10 |
| `minReasoningChars` | `0` | 自动触发的候选字符阈值 |
| `archivePath` | `''` | 预留：另存 reasoning 原文 |

`since-last-compaction` 通过 `lastCompactionSeq()` 读最后一条 `compaction/summary` 的 seq，只保留边界之后产生的思考；从没压缩过自动退回 `recent`。

`autoOffloadAllowed()` 是 pre-step / on-compaction / summary-error / 压缩入口包装的**唯一闸门**：只有显式 `true` 且 trigger 匹配才放行，状态文件缺字段或写坏都不会偷偷开始自动剔。

## 压缩联动

`wrapCompaction()` 等 `inject(['compaction'])` 服务就绪后，包住 `ctx.compaction` 的 `compactIfNeeded` / `compactRegion` / `compactNow` 三个入口，在压缩事务**开始前**剥 reasoning。

这个时机最值钱：`compaction-basic` 的 `buildSummarizationInput()` 回放历史用 `session.deriveEventMessage()` —— 带我们的投影。剥完再 `meter.measure()`，摘要请求变轻，压力甚至可能掉到阈值下，直接省掉这次摘要调用。`compaction/summary-error` 只留作摘要失败时的同步兜底。

压缩自身 shadow 掉的节点不在 `surface.nodes` 里，`planReasoningOffload()` 天然只处理还在场的思考，不会重复剥。

> 注意：本路由 `contextWindow 524288` / header `maxTokens 524280`，消息预算只剩 8 tokens，`8 − 65536 < 0` 抛 `TargetPressureConfigError`，**自动压力压缩被跳过**，实际靠手动 `/compact`。

## 设置页与 API

`client.js` 通过 `dsh.client` 声明浏览器半身，`settings.section`（order 36）挂出卡片：总开关、自动触发、触发方式、保留方式、保留条数、阈值、会话下拉、**立即剔除一次 / 恢复投影**，以及当前会话名、候选字符、可恢复节点、上轮压缩边界等诊断。

Host 侧同源 API（loopback + Host 白名单 + Origin/Referer + `connection.admit` 信任围栏）：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/reasoning-offload/status` | 状态、运行时版本、各会话摘要 |
| POST | `/api/reasoning-offload/config` | 合并更新配置 |
| POST | `/api/reasoning-offload/strip` | 立即剔除一次，可带 `sessionId` |
| POST | `/api/reasoning-offload/restore` | 恢复投影，可带 `sessionId` |

模型工具：`reasoning_offload`，带 `dryRun` 可先试算不写入。

恢复成功后会自动把 `autoTrigger` 关掉，否则下一个 step 又给剥回去。

## 安全边界

- 日志从不删除或改写；`compaction/summary.shadowedSeqs` 照旧记录。
- `planRestore()` 按日志重放求「仍被剥」集合，再与 `surface.nodes` 求交，压缩 shadow 掉的旧 seq 自动排除，不会写出指向脏节点的事件。
- `wrapCompaction` 换服务方法引用是唯一侵入式改动，失败有 try/catch + warn，最坏退化成「不自动剔」；服务重建时重新包装，重复包装幂等跳过。
- 压缩摘要等待期间不要手动点「立即剔除」：会改 measurement，`assertWholeSurfaceUnchanged` 判定 surface 变了，该次压缩失败（写一条带 error 的 `compaction/end`），日志不坏。
- 恢复后模型重新看到历史 reasoning → 上下文占用回升，并打一次 prompt cache。同理，`pre-step` 每轮剥会让 cache 反复失效。

回滚按代价从小到大：

1. 卡片关「启用剔除」或改「仅手动」——即时生效，不用重启。
2. 删 profile `cordis.patch.yml` 里的 `- insert` 块，重启。
3. `node patch-rc2.mjs --rollback`。
4. 最坏：用 live 会话日志的时点快照。

## 测试

```bash
npm test
```

八层回归：`test-offline.mjs`（rc2 / rc3 内核与投影协议）、`test-load.mjs`（双版本加载、API、挂点、live store）、`test-compaction.mjs`（压缩联动）、`test-restore.mjs`（往返、重放、压缩边界、反面校验）、`test-replay-safety.mjs`（剔除 → 压缩 → 新思考 → 再剔除 → 再压缩 的 foldSurface 与真 Session 回放）、`test-client.mjs`、`test-settings.mjs`。

跨 DSH 版本升级后应重跑这八层——投影事件引用 seq，如果官方改了回放窗口规则，这是最先会响的警报。

**当前唯一未知数**：真机「同一轮压缩 + 剔除」联调尚未跑过，测试是离线 fold + mock 服务。

## 目录

```
index.js          host 半身：工具 / 投影 / 挂点 / 压缩包装 / 状态与诊断
client.js         web 半身：设置页卡片
projection.js     OFFLOAD_EVENT / RESTORE_EVENT 与两个纯函数投影
runtime.js        版本探测 + appendOffloadRecord(Sync)
settings.js       状态文件读写 + 同源 API + 信任围栏
patch-rc2.mjs     rc2 内核 ignorable 透传补丁（幂等 / --check / --rollback）
cordis.patch.yml  插件配置树块
test-*.mjs        八层回归
```

## 致谢

机制来自 DSH 官方 `@deepseek-ai/dsh-session` 的 `registerMessageProjection` 与 `image-offload` 实现；插件只在其上做 reasoning 维度的一次投影。
