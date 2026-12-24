# 给 AI agent 的安装指令

> 本文件是给**运行在 DSH 里的模型**读的，不是给人看的教程。
> 目标环境：官方桌面端 DSH `0.2.1-rc.3`（Windows），安装 `dsh-compaction-reasoning-offload` v0.5.0。

## 铁律（先读，违反会出事）

1. **不要重启 DSH，不要结束自己的进程。** 装完只报告结果，重启由用户手动完成——你自己重启会掐断当前会话。
2. **不要运行 `patch-rc2.mjs`。** 那是 `0.2.0-rc.2` 专用，路径硬编码另一台机器的 D 盘。本版本内核自带 `appendPluginRecord`，走官方分支即可。
3. **不要手工编辑 profile 的 `cordis.patch.yml`。** 本包 `package.json` 声明了 `dsh.bundle.patch`，`dsh plugin add` 会自动把 `- insert` 层追加进 `dsh.profile.bundles`。
4. **不要猜 profile 名。** 传一个不存在的名字，CLI 会新建一个以 `@deepseek-ai/dsh-base` 为基础的空 profile，命令看着成功、桌面端毫无变化。
5. 任何一步失败，**停在原地**，把原始报错贴给用户；除步骤 2 明确列出的降级外不要自行换方案补救。

## 步骤

### 1. 确认 CLI 与当前 profile

```bat
where dsh
dsh --version
dir "%USERPROFILE%\.dsh\profiles"
```

- `dsh --version` 应报 `0.2.1-rc.3`。
- 若 `where dsh` 找不到，去桌面端安装目录下找 `dsh.cmd` / `bin\cli`，用绝对路径调用。
- 从 `.dsh\profiles\` 的目录名里挑出**桌面端当前正在用的**那个；有多个或不确定时**问用户**，别选一个试试。下面记作 `<NAME>`。

### 2. 安装（Git spec，用户给的就是仓库链接）

先做一次连通性预检（`github:` spec 实际是 `git ls-remote` 解析 SHA，再从 `codeload.github.com` 下 tarball，**不是** `git clone`）：

```bat
git --version
git ls-remote https://github.com/bailuo14/dsh-compaction-reasoning-offload.git HEAD
dsh plugin --profile <NAME> add github:bailuo14/dsh-compaction-reasoning-offload
```

仓库：<https://github.com/bailuo14/dsh-compaction-reasoning-offload>

要求 git 在 PATH、GitHub 与 `codeload.github.com` 都可达。本包是纯 JS 无构建产物、没有 `prepare` 脚本（pnpm 对 git 依赖仍会打印 "has to be built" 的通用警告，属正常）。

**仅当 GitHub 拉不动或没有 git 时**，改用本地目录（用户把 zip 解压后的绝对路径，例如 `D:\dsh-compaction-reasoning-offload`，目录里应有 `package.json`、`index.js`、`client.js`、`projection.js`、`runtime.js`、`settings.js`、`cordis.patch.yml`）：

```bat
dsh plugin --profile <NAME> add "D:\path\to\dsh-compaction-reasoning-offload"
```

除此之外不要自行换方案。

### 3. 验证层已激活（**不要**在这一步启动 DSH）

```bat
dsh --profile <NAME> --dump-config
```

输出中必须出现 `# == dsh-compaction-reasoning-offload` 层，且包含 `id: compaction-reasoning-offload`。
也可以检查 `<profile>\package.json` 的 `dsh.profile.bundles` 是否含 `dsh-compaction-reasoning-offload`。

### 4. 向用户报告

按顺序给出：profile 名、CLI 版本、走的是 git spec 还是本地目录降级、`--dump-config` 是否出现该层。然后**停下等用户重启**。

## 常见失败

| 现象 | 处理 |
| --- | --- |
| `CRYPT_E_NO_REVOCATION_CHECK` / `schannel: next InitializeSecurityContext failed` | Windows schannel 证书吊销检查失败，**不是网络不通**。执行 `git config --global http.schannelCheckRevoke false` 后重试；或临时用 `GIT_CONFIG_COUNT=2` + `GIT_CONFIG_KEY_0=http.sslBackend` / `GIT_CONFIG_VALUE_0=schannel` / `GIT_CONFIG_KEY_1=http.schannelCheckRevoke` / `GIT_CONFIG_VALUE_1=false` 环境变量。 |
| 装完 `<profile>\node_modules\dsh-compaction-reasoning-offload\` 里**没有 `package.json`** | 仓库文件没传全（只有 README/LICENSE 的空壳）。**停止安装**，告诉用户补齐仓库文件，别改 `cordis.patch.yml` 补救。 |
| `no dsh.bundle` 警告、层没出现 | 检查包目录 `package.json` 是否完整（`dsh.bundle.patch` 在不在），别去改 `cordis.patch.yml` |
| GitHub 超时 / 没有 git | 改用本地目录路径 |
| `dsh` 不在 PATH | 用安装目录里的 `dsh.cmd` 绝对路径 |
| `--dump-config` 报错 | 原样贴出，不要自行 `--from-default-profile` 或重置 profile |

## 重启后由用户确认

完全退出 DSH 再打开。设置页出现「思考剔除」卡片即成功；没出现也可调用 `reasoning_offload` 工具的 `dryRun` 看候选。
运行时状态写在 `<DSH_HOME>/reasoning-offload/settings.json`，默认 `autoTrigger: false` + `trigger: manual`，**不会自己动任何会话**。
