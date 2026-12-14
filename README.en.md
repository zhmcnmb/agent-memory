# amem

[中文](README.md) | English

A cross-agent long-term memory layer built on a plain Markdown (Obsidian) vault.

`amem` unifies preferences, debugging lessons, architectural decisions, environment facts, and project journals across AI coding agents (Claude Code, Codex, Antigravity, Pi, and more) in one local Markdown vault—exposed via CLI, stdio MCP Server, and session hooks with zero external database dependencies.

## Key Features

- **Plain-Text Source of Truth**: Every record is a Markdown file with YAML frontmatter, natively browsable in Obsidian with `[[wikilink]]` graph links. Records remain addressable by frontmatter `id` even if hand-renamed in Obsidian.
- **Session-Start Injection (`brief`)**: Auto-detects the active project from `cwd` (via env, project card paths, git remote, or directory name/alias), injects active preferences, recent journals, and a memory index within per-host character budgets, supports `lang: "zh" | "en"`, and fails open (exit code 0) in hooks.
- **Built-In CJK + English BM25 Search**: CJK unigram + bigram tokenization paired with ASCII word tokens, project boosting, expiry/staleness flags, 1-hop graph expansion, and write-time duplicate warnings.
- **Safety & Trust Boundaries**:
  - Blocks writes containing high-confidence secrets (API keys, tokens, private keys, DB passwords) and redacts secrets on import and injection.
  - Validates `realpath` on every vault write to block directory traversal and symlink escapes.
  - Escapes framing tags and strips invisible control/format characters from injected text.
  - Append-only MCP layer: agents can edit only their own active records; correcting others' notes or approved preferences uses `supersede` to preserve history.
- **Multi-Host & Concurrency Safe**: Collision-free file names embed host + ULID; atomic cross-process directory locks live in the per-host cache directory outside the synced vault; atomic temp-file writes retry transient Windows locks.
- **Two-Way Rules & Skills Sync (`sync`)**: Keeps `rules/` and `skills/` in the vault reconciled with each host's native paths (with `~/` expansion and LF/BOM normalization for text files), stopping safely on two-sided conflicts.

## Requirements

- Node.js `>= 22`

## Install & Build

```bash
npm install
npm run build
npm link
```

This exposes two binaries:

- `amem`: CLI and hook entry point
- `amem-mcp`: stdio MCP server (JSON-RPC 2.0)

## Quick Start

### 1. Initialize Vault & Config

```bash
amem init --host my-host --lang en
amem doctor
```

By default, `amem init` creates `~/.agent-memory` (vault) and `~/.config/amem/config.json`. Override with `--vault`, `--config`, or `--lang`.

Example `~/.config/amem/config.json` (see [examples/config.json](examples/config.json)):

```json
{
  "vault": "~/.agent-memory",
  "host": "my-host",
  "lang": "en"
}
```

Precedence: CLI flags → env vars (`AMEM_CONFIG`, `AMEM_VAULT`, `AMEM_CACHE`, `AMEM_HOST`, `AMEM_AGENT`, `AMEM_LANG`) → `~/.config/amem/config.json` → `<package>/../.amem.json` → defaults (cache `~/.cache/amem`, lang `zh`).

### 2. Common CLI Commands

```bash
# Diagnose Node version, config, vault, cache, project resolution, and lint health
amem doctor

# Render session-start context
amem brief --agent codex --cwd /path/to/project --lang en

# Save a lesson / decision / fact / preference
amem remember --kind lesson --title "Redis cache stampede" --body "Guard hot keys with a mutex on expiry." --platform linux

# Search and inspect records (with 1-hop links)
amem search "cache stampede" --expand
amem get <RECORD_ID>

# Project journal
amem journal add --project my-app --title "Switched auth to short-lived tokens" --body "- Done: short-lived JWT\n- Next: add integration tests"
amem journal show my-app -n 5

# Replace an outdated record while keeping history
amem supersede <OLD_ID> --title "Updated conclusion" --body "Revised rule"

# Review newly added records, duplicates, expired entries, and stale (>90d) facts
amem consolidate
amem consolidate --done

# Read-only vault health check
amem lint

# Reconcile rules/ and skills/ with native host paths
amem sync --dry-run
```

> Pass `--body -` to read multi-line content from stdin. Every command supports `--json` and `--lang zh|en`.

## Host Integration

Ready-to-copy templates are in [examples/](examples/):

- **Claude Code**: [examples/claude-code.settings.json](examples/claude-code.settings.json)
- **Codex**: [examples/codex.hooks.json](examples/codex.hooks.json) and [examples/codex.config.toml](examples/codex.config.toml)
- **Antigravity**: [examples/antigravity.hooks.json](examples/antigravity.hooks.json)
- **Pi Extension**: [adapters/pi/index.ts](adapters/pi/index.ts) (run `npm run build`, then add its absolute path to `packages` in `~/.pi/agent/settings.json`)
- **Agent Skill Template**: [adapters/skill/SKILL.md](adapters/skill/SKILL.md)

### MCP Tools (`amem-mcp --agent <name>`)

Hosts with a session-start hook (`claude`, `codex`, `agy`, `pi`) automatically hide `amem_brief` to save context tokens:

| Tool | Description |
|---|---|
| `amem_brief` | Return session-start context for a working directory |
| `amem_search` | Query shared memory with kind/project filters and 1-hop graph expansion |
| `amem_get` | Fetch full record(s) (up to 10 IDs) with bidirectional links |
| `amem_remember` | Write a `preference`, `lesson`, `decision`, or `fact` with duplicate detection and neighbors |
| `amem_update` | Edit your own active record, or append `related` links to any record |
| `amem_supersede` | Replace one or more outdated/duplicate records with a new record |
| `amem_consolidate` | Return consolidation candidates (new records, long preferences, expired, stale facts); pass `done: true` when finished |
| `amem_journal_add` | Append a project journal entry (≤5 lines) |
| `amem_journal_show` | Show project journal entries, optionally centered around a date or journal ID |

## Vault Layout

```text
<vault>/
├── .amv.json                  # Vault metadata (amv version, vault_id, consolidated_at, skills_dir)
├── preferences/               # User preferences (pref_*)
├── lessons/                   # Reusable lessons (les_*)
├── decisions/                 # Architectural/process decisions (dec_*)
├── facts/                     # Verified facts (fct_*, requires verified_at)
├── projects/
│   └── <project-id>/
│       ├── project.md         # Project card (prj_*, paths / git_remote / aliases)
│       └── journal/           # Project journals (jnl_*)
├── rules/                     # Optional: managed rules synced by amem sync
├── skills/                    # Optional: managed skills synced by amem sync
└── _archive/                  # Archived records (recoverable)
```

## Development & Tests

```bash
npm run build
npm test
```

## License

[MIT](LICENSE)
