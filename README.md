# amem

基于纯 Markdown（Obsidian）仓库的跨 AI Agent 长期记忆层。

`amem` 将不同编程 Agent（如 Claude Code、Codex、Antigravity、Pi 等）的长期偏好、排错经验、技术决策、环境事实与项目日志统一沉淀到一个本地纯文本 Markdown vault 中，通过 CLI、stdio MCP Server 和会话 Hook 实现跨工具、跨机器共享上下文。

## 核心特性

- **纯文本真源**：所有记忆以带 YAML frontmatter 的 Markdown 文件保存，可直接用 Obsidian 浏览、编辑与查看 `[[wikilink]]` 关联图谱，零外部数据库依赖。
- **开场上下文注入（`brief`）**：按当前工作目录自动识别项目，将有效偏好、最近项目日志与相关记忆索引按字符预算裁剪后注入会话，并支持 Claude / Codex / Antigravity / Pi 的 Hook 封装格式（失败自动降级，退出码保持 0）。
- **内置中英文 BM25 检索**：中文按单字 + 双字切分、英文按词切分，支持跨词序匹配、项目加权、过期/陈旧事实标记、1 跳图谱扩展与写入去重提示。
- **最小权限与安全边界**：
  - 写入前扫描并拦截高置信度密钥（API Key、Token、私钥、数据库连接密码等），导入与注入时自动脱敏；
  - 路径解析校验真实路径，拒绝目录穿越与符号链接越界；
  - 注入内容自动转义框架标签并清理不可见控制字符；
  - MCP 层只追加不删除，Agent 只能修改自己写入的记录，修订他人记录或已批准偏好需走 `supersede` 保留历史链。
- **多主机与并发安全**：记录文件名嵌入主机名与 ULID 避免同步冲突；跨进程原子目录锁保存在主机本地缓存目录，不进入同步 vault；写入采用临时文件原子替换并兼容 Windows 重试。
- **规则与技能双向同步（`sync`）**：支持以 vault 内的 `rules/` 和 `skills/` 为源头，与各主机原生规则/技能文件按内容哈希做双向对账，双端同时改动时停止覆盖并提示冲突。

## 环境要求

- Node.js `>= 22`

## 安装与构建

```bash
npm install
npm run build
npm link
```

安装完成后会提供两个命令：

- `amem`：命令行工具与 Hook 入口
- `amem-mcp`：stdio MCP Server（JSON-RPC 2.0）

## 快速开始

### 1. 初始化 Vault 与配置

```bash
amem init --vault ~/.agent-memory --config ~/.config/amem/config.json --host my-host
```

配置文件示例（`~/.config/amem/config.json`）：

```json
{
  "vault": "/path/to/.agent-memory",
  "host": "my-host"
}
```

配置读取优先级：CLI 参数 → 环境变量（`AMEM_CONFIG` / `AMEM_VAULT` / `AMEM_CACHE` / `AMEM_HOST` / `AMEM_AGENT`）→ `~/.config/amem/config.json` → `<package>/../.amem.json` → 默认值（缓存目录默认 `~/.cache/amem`）。

### 2. 常用 CLI 命令

```bash
# 查看当前会话开场上下文
amem brief --agent codex --cwd /path/to/project

# 写入经验 / 决策 / 事实 / 偏好
amem remember --kind lesson --title "Redis 缓存并发击穿" --body "热点键失效时先加互斥锁。" --platform linux

# 检索与查看全文（含双向关联）
amem search "缓存击穿" --expand
amem get <RECORD_ID>

# 项目日志
amem journal add --project my-app --title "完成认证模块改造" --body "- 做了：切换为短期令牌\n- 下一步：补充集成测试"
amem journal show my-app -n 5

# 修订旧记录（保留历史链）
amem supersede <OLD_ID> --title "新标题" --body "修订后的结论"

# 检查待整合记录、过期项与超 90 天未复核的 fact
amem consolidate
amem consolidate --done

# 只读健康检查（断链、重复 ID、状态/位置不一致、同步冲突副本等）
amem lint

# 同步 vault 中的 rules/ 与 skills/
amem sync --dry-run
```

> 使用 `--body -` 可从标准输入读取多行正文；所有命令均支持 `--json` 输出。

## 宿主接入

### MCP Server（Claude Code / Codex / Antigravity 等）

将 `amem-mcp` 注册为 stdio MCP Server，并通过 `--agent` 标明宿主名称：

```json
{
  "command": "amem-mcp",
  "args": ["--agent", "codex"]
}
```

暴露的 MCP 工具：

| 工具 | 说明 |
|---|---|
| `amem_brief` | 获取当前项目开场上下文（已配开场 Hook 的宿主自动隐藏以节省上下文） |
| `amem_search` | 按关键词检索共享记忆，支持按类型/项目过滤与 1 跳图谱扩展 |
| `amem_get` | 按单个或批量 ID（最多 10 条）获取完整记录及双向关联 |
| `amem_remember` | 写入 `preference` / `lesson` / `decision` / `fact`，自动检测疑似重复并返回近邻 |
| `amem_update` | 编辑自己创建的活跃记录，或为任意记录补充 `related` 关联 |
| `amem_supersede` | 用新记录取代一条或多条过时/重复记录，旧记录保留为 `superseded` |
| `amem_consolidate` | 获取待合并的新增记录、过长偏好、过期项与陈旧事实；完成后传 `done: true` |
| `amem_journal_add` | 写入项目日志（正文不超过 5 行） |
| `amem_journal_show` | 查看项目日志，支持按日期或日志 ID 定位前后条目 |

### SessionStart / PreCompact Hook

- **开场注入**：`amem brief --format <claude|codex|agy|pi> --hook`（自动从 stdin 读取 `cwd` 或 `workspacePaths[0]`）
- **压缩前提醒**：`amem nudge --agent <name> --hook`（若该 Agent 近 4 小时未写入记忆，则提示在摘要末尾补充待办）

### Pi 扩展

Pi 无原生 MCP，可使用仓库内自带适配器 [adapters/pi/index.ts](adapters/pi/index.ts)：先运行 `npm run build`，再将该文件绝对路径加入 `~/.pi/agent/settings.json` 的 `packages` 字段即可自动注入开场上下文并注册工具。

### 通用 Agent 技能模板

[adapters/skill/SKILL.md](adapters/skill/SKILL.md) 提供了可直接复用的技能说明模板，用于引导各 Agent 何时检索、何时写入与如何组织正文。

## Vault 目录与数据模型

```text
<vault>/
├── .amv.json                  # Vault 元数据（amv 版本、vault_id、consolidated_at、skills_dir）
├── preferences/               # 用户长期偏好（pref_*）
├── lessons/                   # 可复用踩坑与经验（les_*）
├── decisions/                 # 长期技术/流程决定（dec_*）
├── facts/                     # 环境与系统事实（fct_*，必填 verified_at）
├── projects/
│   └── <project-id>/
│       ├── project.md         # 项目卡片（prj_*，配置 paths / git_remote / aliases）
│       └── journal/           # 项目阶段日志（jnl_*）
├── rules/                     # 可选：供 amem sync 双向同步的规则文件
├── skills/                    # 可选：供 amem sync 双向同步的技能目录
└── _archive/                  # 归档记录（保留相对路径，可恢复）
```

每条记录包含 `amv: 1` 的 YAML frontmatter，核心字段包括 `id`、`kind`、`title`、`status`（`proposed | active | superseded | archived`）、`scope`（`global | project | platform | host`）、`source`、`created`，以及可选的 `projects`、`platforms`、`related`、`supersedes`、`superseded_by`、`verified_at`、`valid_until`、`evidence`、`tags`、`private`。

## 开发与测试

```bash
npm run build
npm test
```

## License

[MIT](LICENSE)
