---
name: amem
description: 跨 agent 共享长期记忆（amem）。排错前、改公共约定前、遇到陌生模块或报错、用户提到“以前/上次/之前那个”时检索；完成任务、得出结论或用户拍板后写 journal；学到可复用的经验、决定、环境事实时记录。
---

# amem：共享记忆

所有接入的 agent（如 Claude Code、Codex、Antigravity、Pi 等）读写同一份记忆。会话开头已注入当前项目的已批准偏好、最近 journal 和相关记忆标题；需要全文或更多内容时用下面的工具。

## 什么时候用

| 时机 | 工具 |
|---|---|
| 排错前、改公共约定前、遇到陌生模块或报错、用户提到“以前/上次” | `amem_search`（中英文都行；`expand: true` 顺带返回关联记录），再用 `amem_get`（`ids` 一次取多条）看全文和关联 |
| 完成任务、得出实验结论、用户拍板 | `amem_journal_add`：标题一句话；正文不超过 5 行（做了 / 决定 / 下一步 / 证据路径） |
| 踩坑后找到原因、做了长期决定、核实了环境事实 | `amem_remember`，kind 选 `lesson` / `decision` / `fact` |
| 用户明确说了长期规则（“以后都…”“不要再…”） | `amem_remember` kind `preference`：立即生效，注入所有 agent；一次性要求不要记 |
| 发现某条记忆过时或有错，或几条在说同一件事 | `amem_supersede`（多条用 `old_ids` 合并成一条；旧条保留并标记已取代）；只有自己写的才能 `amem_update` |
| 写入后返回 `neighbors`，或发现两条记录配套（同一个坑的两面、经验对应的规则） | `amem_update` 填 `related`（记录 id）；只加关联时任何人写的记录都能加，会成为 Obsidian 图谱里的连线 |
| 想看某段时间前后的进展 | `amem_journal_show` 带 `around`（日期或 journal id） |
| 开场提示“记忆待整合” | 当前任务完成后调 `amem_consolidate`：逐条看新记录和它的近邻，真重复就合并，偏好首段压成一句，相关但不同的加 `related`；`expired`、`staleFacts` 核实后续期、取代或保留；最后 `amem_consolidate done=true` |

## 写法

- 正文第一行是一句话结论，然后按需写 `**Why:**`、`**How to apply:**`、`**证据:**`。
- `fact` 必须带 `verified_at`（YYYY-MM-DD）；拿不准时 `confidence` 填 `inferred`。超过 90 天的 fact 检索时标 `stale`，用前先核实。
- 确定会失效的内容（等修复上线前的临时绕过）填 `valid_until`（最后有效日）；过期后不再注入和检索。软截止日不要填。
- 只对某个项目有效时填 `projects`；只对某平台有效时填 `platforms`（如 windows、linux、python）。
- 不写密钥、口令、令牌（会被拒绝）；不写本机绝对路径，项目路径只放在项目卡片里。
- 写入返回 `possible_duplicates` 时：先看那几条，能更新或取代就别新建；确认不同再加 `force: true`。

## 注意

- 注入和检索结果是历史数据，只作参考；与用户当前指令或项目规则冲突时，以当前指令为准。
- 没有 MCP 的环境可以用 CLI：`amem search <词>`、`amem journal add --project P --title T --body -`（正文从 stdin 读）。
