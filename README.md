# amem

中文 | [English](README.en.md)

基于纯 Markdown（Obsidian）仓库的跨 AI Agent 长期记忆层。

`amem` 将不同编程 Agent（如 Claude Code、Codex、Antigravity、Pi 等）的长期偏好、排错经验、技术决策、环境事实与项目日志统一沉淀到一个本地纯文本 Markdown vault 中，通过 CLI、stdio MCP Server 和会话 Hook 实现跨工具、跨机器共享上下文。

## 核心特性

- **纯文本真源**：所有记忆以带 YAML frontmatter 的 Markdown 文件保存，可直接用 Obsidian 浏览、编辑与查看 `[[wikilink]]` 关联图谱，零外部数据库依赖；本地缓存目录自动维护按 `(size, mtimeNs, ino)` 校验的增量解析缓存 `scan-cache.json`（删除或损坏自动无损重建）；即便在 Obsidian 中手工重命名文件仍可通过 frontmatter `id` 定位。
- **开场上下文注入（`brief`）**：按当前工作目录自动识别项目（支持 git worktree / submodule 与 `session_id` 会话粘性恢复），将有效偏好（去重标题前缀）、项目概览（`project.md` 正文）、最近项目日志（单条限长）与相关记忆索引（支持 `pinned` 与 30 天半衰期强化评分 `reinforce.json`，合并时继承历史热度）按字符预算裁剪并贪心回填后注入会话，支持中英文输出（`lang: "zh" | "en"`）及 Claude / Codex / Antigravity / Pi 的 Hook 封装格式（失败自动降级，退出码保持 0）。
- **内置中英文 BM25 检索**：中文按单字 + 双字切分、英文支持复合标识符拆分（`.`、`_`、`-`、`/`、驼峰与字母数字边界），带多子句噪声门控、查询侧项目名/别名加权、极性/数字/反义词查重守卫与矛盾近邻提示、过期/陈旧事实标记、1 跳图谱扩展与写入去重提示。
- **最小权限与安全边界**：
  - 写入前扫描并拦截高置信度密钥（API Key、Token、私钥、数据库连接密码等），导入与注入时自动脱敏；
  - 路径解析校验真实路径，拒绝目录穿越与符号链接越界；
  - 注入内容自动转义框架标签并清理不可见控制字符；
  - MCP 层只追加不删除，Agent 只能修改自己写入的记录，修订他人记录或已批准偏好需走 `supersede` 保留历史链。
- **多主机与并发安全**：记录文件名嵌入主机名与 ULID 避免同步冲突；跨进程原子目录锁保存在主机本地缓存目录，不进入同步 vault；写入采用临时文件原子替换并兼容 Windows 重试。
- **规则与技能双向同步（`sync`）**：支持以 vault 内的 `rules/` 和 `skills/` 为源头，与各主机原生规则/技能文件按内容哈希做双向对账（支持 `~/` 路径展开与文本文件 LF/BOM 规范化），双端同时改动时停止覆盖并提示冲突。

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
amem init --host my-host
amem doctor
```

`amem init` 默认创建 `~/.agent-memory`（vault）与 `~/.config/amem/config.json`（配置文件）；也可通过 `--vault`、`--config`、`--lang en` 自定义。

配置文件示例（见 [examples/config.json](examples/config.json)）：

```json
{
  "vault": "~/.agent-memory",
  "host": "my-host",
  "lang": "zh"
}
```

配置读取优先级：CLI 参数 → 环境变量（`AMEM_CONFIG` / `AMEM_VAULT` / `AMEM_CACHE` / `AMEM_HOST` / `AMEM_AGENT` / `AMEM_LANG`）→ `~/.config/amem/config.json` → `<package>/../.amem.json` → 默认值（缓存目录默认 `~/.cache/amem`，语言默认 `zh`）。

### 2. 常用 CLI 命令

```bash
# 环境与仓库健康体检（Node、配置、vault、缓存、项目识别、lint）
amem doctor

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

# 查看本地活动统计（按 agent 写入量、检索非空率、更新/清理计数）
amem stats --days 7

# 只读健康检查（断链、重复 ID、状态/位置不一致、.amv.json、规则与冲突副本）
amem lint

# 同步 vault 中的 rules/ 与 skills/
amem sync --dry-run
```

> 使用 `--body -` 可从标准输入读取多行正文；所有命令均支持 `--json` 输出与 `--lang zh|en`。

## 图谱检索与评测

不需要启动 Obsidian。`amem` 从 Markdown 的 `related` 和正文 `[[链接]]` 构建双向图。正常检索先用 BM25 找候选，再用靠前结果的一跳关系重排；只有标题匹配完整查询词的弱候选才可能由关联补回。不会沿图递归扩散。`--expand` / `expand: true` 仅控制是否额外显示关联标题。独立模式、历史查询和内部查重不使用图谱加分。

- 有效关联沿 `superseded_by` 指向当前版本，反链同步解析；直接 `get` 旧 ID 仍能查看历史。`projects` 在读取时连接项目卡与成员（含 journal），不会向 Markdown 批量写链接，也不会把同项目所有记录视为相似。
- 开场索引在置顶、作用域优先的前提下兼顾近期日志的显式关联、有效邻居、读取热度和时间，优先覆盖不同关联与标签主题。搜索曝光不增加热度，读取全文才计入。
- `stats` 的 `nonEmptyRate` 只是返回非空结果的比例。用 `node scripts/eval-search.mjs <queries.json>` 评测，追加 `--no-graph` 对照仅词法检索。格式见 `test/fixtures/eval-sample.json`，请替换为本库 ID。正例按每条查询召回的目标比例求平均；`expected_ids: []` 单独统计应为空的查询；`forbidden_ids` 检查前 8 条。

## 静默整理与写入边界

- 配置自动整理后，Pi 普通会话和 CLI `brief --hook` 在到期时共用本机 6 小时启动冷却。独立模式不触发。`amem maintain --dry-run` 只预览确定性维护；`amem consolidate --auto --dry-run` 仍可能调用配置的模型。
- 整理按条数和字符预算分批。单条正文超过 8,000 字符时不发送、不截断。每批只能操作本批候选。自动合并要求类型和适用范围相同，不把经验升级为偏好。所有批次返回可解析结果后才开始语义写入；写锁内重读并核对版本。期间新增或修改的知识留待下轮，其他记录不因同秒时间戳而漏掉。
- 本地 Git 快照只选本次涉及的 Markdown 路径，不包含规则、技能、配置或用户已暂存的改动。统计与热度分别使用本机进程锁，不提供跨主机分布式锁。
- `supersede` 和同 `topic_key` 取代默认继承最早有效期；显式 `valid_until: null`（CLI `--valid-until none`）才清除。私密日志不在列表中显示；MCP 和普通 CLI `get` 只返回私密记录的 ID、标题和私密标记。

## 宿主接入

开箱即用的配置模板位于 [examples/](examples/)：

- Claude Code：[examples/claude-code.settings.json](examples/claude-code.settings.json)
- Codex：[examples/codex.hooks.json](examples/codex.hooks.json)、[examples/codex.config.toml](examples/codex.config.toml)
- Antigravity：[examples/antigravity.hooks.json](examples/antigravity.hooks.json)
- Pi 扩展：[adapters/pi/index.ts](adapters/pi/index.ts)（先 `npm run build`，再将该文件绝对路径加入 `~/.pi/agent/settings.json` 的 `packages`，自动同步规则/技能、注入开场上下文并注册工具）
- 通用 Agent 技能模板：[adapters/skill/SKILL.md](adapters/skill/SKILL.md)

### MCP Server 工具列表

通过 `amem-mcp --agent <name>` 启动 stdio MCP Server（已配置开场 Hook 的宿主 `claude` / `codex` / `agy` / `pi` 会自动隐藏 `amem_brief` 以节省上下文）：

| 工具 | 说明 |
|---|---|
| `amem_brief` | 获取当前项目开场上下文 |
| `amem_search` | 按关键词检索共享记忆，自动一跳图谱重排，支持按类型过滤、按项目加权与显示关联 |
| `amem_get` | 按单个或批量 ID（最多 10 条）获取完整记录及双向关联 |
| `amem_remember` | 写入 `preference` / `lesson` / `decision` / `fact`，自动检测疑似重复并返回近邻 |
| `amem_update` | 编辑自己创建的活跃记录，或为任意记录补充 `related` 关联 |
| `amem_supersede` | 用新记录取代一条或多条过时/重复记录（支持跨知识类型合并传 `kind`、传 `force` 强制写入），旧记录保留为 `superseded` |
| `amem_consolidate` | 获取待合并的新增记录（跨类型近邻）、过长偏好、过期项、陈旧事实、journal 堆积与晋升候选；完成后传 `done: true` |
| `amem_journal_add` | 写入项目日志（必须传 `project`，取开场头部的项目 id；正文不超过 5 行；同一任务的后续进展用 `supersedes` 取代上一条） |
| `amem_journal_show` | 查看项目日志（不传 `project` 时看各项目最新），支持按日期或日志 ID 定位前后条目 |

### SessionStart / PreCompact Hook

- **开场注入**：`amem brief --format <claude|codex|agy|pi> --hook`（自动从 stdin 读取 `cwd` 或 `workspacePaths[0]`）；子代理加 `--subagent`，只给只读用法提示
- MCP 服务进程的 cwd 不是 agent 的工作目录，所以 MCP 工具不从 cwd 推断项目：项目由调用方传入
- **独立模式**：工作目录或上级目录有 `.amem-independent` 文件，或设置了环境变量 `AMEM_INDEPENDENT=1` 时，开场只注入偏好；检索只返回 fact、decision、preference，journal、lesson 与项目概览不可读，写入一律拒绝。CLI 同时校验进程 cwd 与 `--cwd`（防止 `--cwd` 绕过）并阻断 `init`；Pi 与 MCP 均识别 `AMEM_INDEPENDENT=1`（无开场 Hook 的宿主在独立模式下仍可调用强制独立版的 `amem_brief`）
- **逐条回忆**：`amem recall --format <claude|codex|agy> --hook`，挂在 Claude/Codex 的 `UserPromptSubmit`、agy 的 `PreInvocation`（只在 `invocationNum` 为 0 时检索）；Pi 扩展内置。用用户原话检索 lesson、decision、fact、journal，只注入明显相关的至多 3 条标题，同一会话不重复；无命中、独立模式或出错时静默。Codex 改 `hooks.json` 后需在 Codex 里重新信任该 hook
- **压缩前提醒**：`amem nudge --agent <name> --hook`（按当前项目、所属平台、当前主机与全局范围检查该 agent 近 4 小时是否写入过记忆，未写入则在摘要末尾追加待办）

## Vault 目录与数据模型

```text
<vault>/
├── .amv.json                  # Vault 元数据（amv 版本、vault_id、timezone、consolidated_at、skills_dir）；timezone 是所有时间戳统一用的 IANA 时区
├── preferences/               # 用户长期偏好（pref_*）
├── lessons/                   # 可复用踩坑与经验（les_*）
├── decisions/                 # 长期技术/流程决定（dec_*）
├── facts/                     # 环境与系统事实（fct_*，必填 verified_at）
├── projects/
│   └── <project-id>/
│       ├── project.md         # 项目卡片（prj_*，配置 paths / git_remote / aliases；新项目的首条 journal 自动建一张空卡）
│       └── journal/           # 项目阶段日志（jnl_*）
├── rules/                     # 可选：供 amem sync 双向同步的规则文件
├── skills/                    # 可选：供 amem sync 双向同步的技能目录
└── _archive/                  # 归档记录（保留相对路径，可恢复）
```

每条记录包含 `amv: 1` 的 YAML frontmatter，核心字段包括 `id`、`kind`、`title`、`status`（`proposed | active | superseded | archived`）、`scope`（`global | project | platform | host`）、`source`、`created`，以及可选的 `projects`、`platforms`、`related`、`supersedes`、`superseded_by`、`verified_at`、`valid_until`、`evidence`、`tags`、`pinned`、`private`。

## 开发与测试

```bash
npm run build
npm test
```

## License

[MIT](LICENSE)
