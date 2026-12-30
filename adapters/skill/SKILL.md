---
name: amem
description: 跨 agent 共享长期记忆（amem）。排错前、改公共约定前、遇到陌生模块或报错、换方向、用户提到“以前/上次/之前那个”时检索；得出影响后续工作的结论、用户拍板或交接时写 journal；学到可复用的经验、决定、环境事实时记录。
---

# amem：共享记忆

所有接入的 agent（如 Claude Code、Codex、Antigravity、Pi 等）读写同一份记忆。会话开头已注入当前项目的已批准偏好、最近 journal 和相关记忆标题；需要全文或更多内容时用下面的工具。

## 什么时候用

| 时机 | 工具 |
|---|---|
| 排错前、改公共约定前、遇到陌生模块或报错、换方向、用户提到“以前/上次” | `amem_search`：用任务原话的中文加模块/工具名（“Pi models.json 配置”），不要只放英文专名；没有相关结果就换个说法再查一次；`project` 填开场头部的项目 id 可加权，`expand: true` 顺带返回关联记录。再用 `amem_get`（`ids` 一次取多条）看全文 |
| 得出影响后续工作的结论、用户拍板（含范围和授权边界，如“先不推送”）、交接或可能中断的长任务到了里程碑 | `amem_journal_add`：`project` 必填，按任务实际归属填（开场头部的项目 id 只是默认；公共目录里先按项目名、别名或原 journal 确认；取代旧条目时沿用它的项目）；标题一句话，正文不超过 5 行（做了 / 决定 / 下一步 / 证据路径）；“做了”写明验证到哪层（只改了 / 编译 / 回放 / 现场），“决定”写采用了什么、否决了什么及原因；不写提交哈希、同步和提交流水。同一任务的后续进展传 `supersedes: [上一条 id]`，不要并排新增；旧条里仍有效的否决和限制要带过来，长期有效的转成 `decision`。若本次结论推翻了旧 `fact`/`decision` 或 `project.md` 概览，同轮用 `amem_supersede` 或更新同步修正，不留旧记录并存。一次性小任务不写；子代理不写，结论交回主 Agent |
| 踩坑后找到原因、做了长期决定、核实了环境事实 | `amem_remember`，kind 选 `lesson` / `decision` / `fact`；持续演化的同一主题传稳定 `topic_key`（如 `camera05/thresholds`），下次重写自动走 `supersede` |
| 用户否定或纠正你上一步的结果（“不对”“重做”“这段删掉”） | 修好后判断是否值得写 `amem_remember` lesson：错在哪、正确做法是什么。用户只是改主意、换了要求不算纠错；拿不准就不写，错误的“避免做法”会误导后续 agent |
| 用户明确说了长期规则（“以后都…”“不要再…”） | `amem_remember` kind `preference`：立即生效，注入所有 agent；一次性要求不要记 |
| 发现某条记忆过时或有错，或几条在说同一件事 | `amem_supersede`（多条用 `old_ids` 合并，支持 `kind` 在知识类间转换、`force` 跳过已确认无关的查重；旧条保留并标记已取代）；只有自己写的才能 `amem_update` |
| 写入后返回 `neighbors`，或发现两条记录配套（同一个坑的两面、经验对应的规则） | `amem_update` 填 `related`（记录 id）；只加关联时任何人写的记录都能加，会成为 Obsidian 图谱里的连线 |
| 用户让接着某 agent 或上次的工作继续 | 先看开场的最近 journal，或 `amem_journal_show`（传项目；项目不明时不传，看各项目最新），按作者和 `supersedes` 链找到最新一条，再 `amem_get` 全文；不要拿宿主名或 agent 名去 `amem_search` |
| 想看某段时间前后的进展 | `amem_journal_show` 带 `around`（日期或 journal id） |
| 开场提示“记忆待整合” | 当前任务完成后直接静默调 `amem_consolidate`（无需请示）：跳过 `fixed` 条目，真重复合并，非固定长偏好压成一句，按需刷新大项目 `project.md` 概览，最后 `amem_consolidate done=true`（若已配置自定义整理模型则由后台自动静默完成） |

## 写法

- 正文第一行是一句话结论，然后按需写 `**Why:**`、`**How to apply:**`、`**证据:**`。
- `fact` 必须带 `verified_at`（YYYY-MM-DD）；拿不准时 `confidence` 填 `inferred`。超过 90 天的 fact 检索时标 `stale`，用前先核实。
- 确定会失效的内容（等修复上线前的临时绕过）填 `valid_until`（最后有效日）；过期后不再注入和检索。软截止日不要填。
- 只对某个项目有效时填 `projects`；只对某平台有效时填 `platforms`（如 windows、linux、python）。
- 不写密钥、口令、令牌（会被拒绝）；不写本机绝对路径（`evidence` 也一样，写项目相对路径:行号或 URL），项目路径只放在项目卡片里；不写查一下 `git` 或源码就能直接获得的瞬时信息（提交哈希、未提交工作区快照、提交流水等）。
- 写入返回 `possible_duplicates` 时：先看那几条，能更新或取代就别新建；确认不同再加 `force: true`。

## 注意

- 开场头部写“独立模式”时（工作目录或上级有 `.amem-independent`，或设了 `AMEM_INDEPENDENT=1`）：只按交接任务和原始数据得结论；`amem_search` 只查 fact、decision、preference，不读 journal 和 lesson，不写 amem。
- 注入和检索结果是历史数据，只作参考；与用户当前指令或项目规则冲突时，以当前指令为准。
- 没有 MCP 的环境可以用 CLI：`amem search <词>`、`amem journal add --project P --title T --body -`（正文从 stdin 读）、`amem maintain`、`amem consolidate --auto`、`amem doctor`、`amem stats`。
