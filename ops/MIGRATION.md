# Antigravity 客户端切换为 `antigravity-hindsight` 插件操作指南

本文用于将**任意系统（macOS / Linux / Windows）**上的 Antigravity 客户端从官方 `@vectorize-io/hindsight-coding-agents` 安装方式切换为本插件 `antigravity-hindsight`。

---

## 一、为什么要替换？官方功能是否受影响？

- **官方原版问题**：官方插件通过 `~/.gemini/config/mcp_config.json` 注册全局 `mcp-server.js`，默认假设以 CLI 方式在项目目录中启动。在 **Antigravity 桌面端** 中，全局 MCP 进程以 `/`（或插件目录）为 `cwd` 常驻启动，导致开启 `optInOnly: true` 时工具列表直接为空（0 个工具），即使关闭白名单也无法按不同工作区动态切换 `bankId`。
- **本插件的做法（零侵入）**：本插件完整保留官方 `@vectorize-io/hindsight-coding-agents` 作为 npm 依赖（**不修改官方任何一行源码**），仅在外围包一层多工作区 MCP 路由与 Hook 上下文桥接：
  - 所有 8 个官方 MCP 工具、白名单规则（`optInOnly` / `optInPaths` / `requireGitRepo` / `mapPathToBank` / worktree 解析）、`bankId` 拼接、`PreInvocation` / `Stop` Hook、官方 Skill **100% 沿用官方实现，原有功能不受任何影响**；
  - 一次全局安装，切换/新建任何工作区无需维护工作区级插件；修改 `~/.hindsight/coding-agent.json` 后自动热感知生效。
- **只替换 Antigravity 端**：本流程不会影响 DeepSeek Harness（DSH）、Claude Code、Codex 等其他宿主，也不会改动 `~/.hindsight/coding-agent.json` 中的已有配置。

---

## 二、前置条件

1. **Node.js >= 22** 与 **Git**。
2. 已有共享配置文件 `~/.hindsight/coding-agent.json`（Windows 为 `%USERPROFILE%\.hindsight\coding-agent.json`）。
   - 如果使用自建 Hindsight 服务且发现首轮自动召回（`autoInject: "recall"`）偶尔超过默认 5 秒超时，建议在 `~/.hindsight/coding-agent.json` 中加上：
     ```json
     "injectTimeoutMs": 15000
     ```
   - 如果自建服务端前有反向代理（Nginx / Caddy / 云 SLB 等），建议将 `proxy_read_timeout` 调大到 `>= 300s` 以避免长耗时 `/reflect` 在 60 秒被 TCP 重置（`ECONNRESET`）；即便服务端 `/reflect` 临时断连或上游 LLM 报 `503`，本插件也会自动降级调用 `/memories/recall` + 页面搜索返回原始记忆事实。
   - 如果同时安装了写入插件 `agent-hindsight-digest`，请确保配置保持 `"retainSessions": false`（避免重复写入同一会话）。

---

## 三、迁移步骤（全平台）

### Step 1：拉取本仓库并安装依赖

#### macOS / Linux
```bash
mkdir -p ~/dsh-plugin
git clone git@github.com:744855705/antigravity-hindsight.git ~/dsh-plugin/antigravity-hindsight
# 若未配置 SSH key，改用 HTTPS：
# git clone https://github.com/744855705/antigravity-hindsight.git ~/dsh-plugin/antigravity-hindsight

cd ~/dsh-plugin/antigravity-hindsight
npm install
npm run sync:upstream
```

#### Windows（PowerShell）
```powershell
New-Item -ItemType Directory -Force "$HOME\dsh-plugin" | Out-Null
git clone git@github.com:744855705/antigravity-hindsight.git "$HOME\dsh-plugin\antigravity-hindsight"
# 若未配置 SSH key，改用 HTTPS：
# git clone https://github.com/744855705/antigravity-hindsight.git "$HOME\dsh-plugin\antigravity-hindsight"

Set-Location "$HOME\dsh-plugin\antigravity-hindsight"
npm install
npm run sync:upstream
```

---

### Step 2：仅卸载官方插件在 Antigravity 端的旧注册

> 这一步只清理 `~/.gemini/config/` 中官方写入的旧 `hooks.json`、`mcp_config.json` 与独立 `skills/`，避免与本插件同名冲突或重复触发 Hook。**不会**触碰 DSH、Claude Code、Codex 或 `~/.hindsight/coding-agent.json`。

在 `antigravity-hindsight` 仓库目录下执行（macOS / Linux / Windows 通用）：

```bash
node ./node_modules/@vectorize-io/hindsight-coding-agents/dist/installer.js uninstall antigravity-cli
```

> 若该机器从未安装过官方 Antigravity 插件，执行此命令也会安全幂等退出，跳过即可。

---

### Step 3：将本插件挂载到 Antigravity 全局插件目录

#### macOS / Linux（推荐软链，方便后续直接 `git pull` / 升级）
```bash
mkdir -p ~/.gemini/config/plugins
ln -sfn ~/dsh-plugin/antigravity-hindsight ~/.gemini/config/plugins/antigravity-hindsight
```

#### Windows（PowerShell 或 CMD，推荐目录联接 Junction，无需管理员权限）
```cmd
mkdir "%USERPROFILE%\.gemini\config\plugins" 2>nul
rmdir "%USERPROFILE%\.gemini\config\plugins\antigravity-hindsight" 2>nul
mklink /J "%USERPROFILE%\.gemini\config\plugins\antigravity-hindsight" "%USERPROFILE%\dsh-plugin\antigravity-hindsight"
```

---

### Step 4：本地巡检与端到端验证

在 `antigravity-hindsight` 目录运行：

```bash
# 1. 语法检查 + 自动化测试（模拟 cwd=/ 多工作区并发、白名单、热更新）
npm run check && npm test

# 2. 巡检本机挂载、旧配置清理、并用真实白名单工作区验证 bankId 路由
node bin/doctor.js --cwd /path/to/your-opted-in-workspace

# 3. 用非白名单目录验证拦截生效（应看到 DISABLED，零网络请求）
node bin/doctor.js --cwd /tmp
```

预期关键输出：
- `[OK] No legacy global hindsight MCP collision in ~/.gemini/config/mcp_config.json`
- `[OK] No legacy official hook duplication in ~/.gemini/config/hooks.json`
- `[OK] MCP router launched from cwd=/ and exposed 8 tools: ...`
- `[OK] Workspace <你的项目> routed -> bank="coding-agent::<项目名>"`

---

### Step 5：在 Antigravity 客户端内验收

1. 新开一个对话（或在桌面端插件管理页确认 `Antigravity Hindsight` 为启用状态；如刚挂载尚未刷新出来，重启一次桌面端即可）。
2. 在白名单工作区中向 Agent 发一句测试：
   > “调用 `hindsight_diagnose` 和 `hindsight_list_pages` 检查记忆库。”
3. 确认返回中：
   - `bank_id` 为当前工作区对应的 `coding-agent::<repo>`；
   - `config.disabled` 为 `false`；
   - `_router.resolved_workspace` 指向当前工作区；
   - `hindsight_list_pages` 返回了当前项目的真实记忆页面。

---

## 四、后续同步官方插件更新

当官方 `@vectorize-io/hindsight-coding-agents` 发布新版本时，本插件支持一键拉取上游新版、同步 Skill 并跑完兼容回归测试：

#### macOS / Linux
```bash
cd ~/dsh-plugin/antigravity-hindsight
./ops/update-upstream.sh            # 升级到最新官方版本并自动测试
# ./ops/update-upstream.sh --dry-run # 仅查看当前版本与 npm 最新版本
# ./ops/update-upstream.sh 0.11.0    # 指定升级到某个版本
```

#### Windows（或任意系统通过 npm / node）
```bash
cd ~/dsh-plugin/antigravity-hindsight
node ops/update-upstream.mjs            # 或 npm run update:upstream
# node ops/update-upstream.mjs --dry-run
# node ops/update-upstream.mjs 0.11.0
```

如果多台机器都部署了本插件，在一台机器跑完更新并推回 Git 后，其他机器只需：

```bash
cd ~/dsh-plugin/antigravity-hindsight
git pull && npm install && npm run sync:upstream && npm test
```

---

## 五、与现有组件共存核对

| 组件 | 状态 | 说明 |
| :--- | :--- | :--- |
| `antigravity-hindsight`（本插件） | 负责 Antigravity **读/检索路径**（Hook + 8 个 MCP 工具 + Skill） | 底层 100% 委托官方原版代码 |
| `agent-hindsight-digest` | 负责 **写决策层摘要** | 保持 `~/.hindsight/coding-agent.json` 中 `retainSessions: false` |
| DeepSeek Harness (`dsh`) | 保持官方进程内插件不变 | 不受本次切换任何影响 |

---

## 六、如需回滚到官方插件

```bash
# macOS / Linux
rm -f ~/.gemini/config/plugins/antigravity-hindsight
npx @vectorize-io/hindsight-coding-agents install antigravity-cli

# Windows (CMD)
rmdir "%USERPROFILE%\.gemini\config\plugins\antigravity-hindsight"
npx @vectorize-io/hindsight-coding-agents install antigravity-cli
```
