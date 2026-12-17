# wasurenagusa

**Teach your AI coding agent to learn from its mistakes.**

[![npm version](https://img.shields.io/npm/v/wasurenagusa-mcp)](https://www.npmjs.com/package/wasurenagusa-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)
[![Ko-fi](https://img.shields.io/badge/Ko--fi-support-FF5E5B?style=flat&logo=ko-fi)](https://ko-fi.com/tsutushi0628)

> *wasurenagusa* (forget-me-not) — a Japanese flower whose name means "don't forget me."

---

## The Problem

AI coding agents are powerful but amnesiac. Every session starts from scratch — your project conventions, past decisions, and hard-learned lessons vanish the moment a session ends.

Existing solutions either require manual effort or simply store raw memories that grow until they overwhelm the context window.

## The Solution

wasurenagusa is an MCP server that doesn't just *remember* — it **learns**.

1. **Detects mistakes automatically** — Catches retry patterns, user frustration, and repeated failures
2. **Distills lessons into principles** — LLM compresses hundreds of raw entries into a handful of actionable rules
3. **Converts negatives to positives** — Generates `positiveRule` alongside each principle: "don't do X" becomes "do Y instead." Research shows LLMs follow affirmative instructions significantly better than prohibitions ([Pink Elephant problem](https://arxiv.org/abs/2404.15154))
4. **Compresses config into themes** — LLM groups scattered settings into coherent summaries, preserving facts like ports and paths
5. **Injects only what matters** — Consolidated wisdom + active settings only. No template bloat, no duplicate entries.
6. **Hybrid search (full-text + semantic)** — SQLite-backed storage with local embedding inference (no external API needed). Full-text search with Japanese support + vector semantic search, merged and deduplicated. Works completely offline.
7. **Smart tag retrieval** — LLM-generated weighted tags + composite scoring (freshness, tag weight, access frequency) optimize retrieval priority without discarding any data.
8. **Memory stash/restore** — Temporarily stash memories out of the active context to save context window space, then restore them when needed. Ideal for long sessions with sub-agents.

**Fully automated via Claude Code hooks — zero configuration after setup.**

### Real-world impact

From the author's daily use across 8 production projects (with cross-project memory sharing between them):

```
1,581 "dont" entries   →  5-9 principles per project    (LLM consolidation)
  each with positiveRule  →  affirmative-only injection  (Pink Elephant fix)
29 config entries      →  4-5 thematic summaries        (LLM consolidation)
21,800 chars raw data  →  6,200 chars injected           (71% reduction)
```

---

## Demo

<!-- TODO: Record a 30-second GIF showing the mistake-detection-and-learning loop -->

<!-- ![wasurenagusa demo](./docs/demo.gif) -->

<details>
<summary>What happens behind the scenes</summary>

1. **Session 1**: Claude uses port 3000 — user corrects it to 8080
2. **Stop Hook**: wasurenagusa auto-analyzes the conversation and records the mistake
3. **Session 2**: Claude correctly uses port 8080 without being told

</details>

---

## Why wasurenagusa

Most memory tools store what happened. wasurenagusa teaches your AI **why things went wrong** — and ensures it never repeats the same mistake.

It's not a memory bank. It's a **learning system**.

| | wasurenagusa | claude-mem | mcp-memory-service | CLAUDE.md |
|---|---|---|---|---|
| Auto-detect mistakes | Yes (retry + sentiment) | No | No | No |
| Auto-consolidate (LLM) | Yes (dont→principles, config→themes) | No | Yes (decay-based) | No |
| Vector semantic search | Yes (local inference, offline) | Yes (ChromaDB) | Yes (SQLite-vec / ChromaDB) | No |
| Memory tiers (short/mid/long) | Yes (cosine distance thresholds) | No | No | No |
| Auto-promotion (intensity) | Yes (access count → intensity 5) | No | No | No |
| Zero-effort via hooks | Yes | Yes | Partial | No |
| Human-readable storage | No (SQLite — auto-migrated from v1 Markdown) | No (SQLite) | No (SQLite-vec) | Yes |
| Multi-LLM support | Gemini / OpenAI / Anthropic (embedding is local — no API key needed) | Claude only | Local (MiniLM-L6-v2) | N/A |
| Token-efficient retrieval | Yes (index → detail, 70-90% savings) | Yes (3-layer) | N/A | No |
| Cross-project memory | Yes (top 5 active projects) | No | No | No |
| License | MIT | AGPL-3.0 | Apache-2.0 | N/A |

---

## How It Works

```
Session Start (Hook) — injection mode
  → Checks if consolidation is stale
  → Spawns background LLM worker if needed (non-blocking)
  → Spawns background embedding backfill worker (non-blocking)
  → Injects consolidated config + principles (layer 1) + recent 30-day entries (layer 2) + owner profile
  → Vector search injects semantically related short-term memories (layer 3)
  → Cross-project vector search injects related memories from other active projects (layer 4)
  → Only customized settings injected (defaults stripped)

Session Start (Hook) — agent mode
  → Injects dont summary + config index + owner profile (minimal footprint)
  → No vector search at startup (deferred to on-demand recall)

User Prompt (Hook) — agent mode
  → Injects 1-line reminder: "search memory if relevant"
  → Main agent spawns memory-recall sub-agent as needed
  → Sub-agent runs memory_search → returns summary only (no raw data in main context)
  → Survives compaction (re-injected on every user message)

During Session
  → memory_save auto-generates embedding via local inference (no API call)
  → memory_save enriches tags with LLM-assigned weights (0.0-1.0) (when API key available)
  → Theme shift triggers background re-tagging of related past entries
  → memory_search merges keyword + vector semantic + tag-weighted results
  → Vector hits increment access counts → auto-promote to intensity 5 at threshold

Session End (Hook)
  → LLM analyzes the conversation
  → Detects mistakes, frustration, retry patterns
  → Auto-saves lessons learned (with embedding)
  → Deduplicates against existing entries before saving
  → Updates active projects tracker (top 5 recent projects)

Background (async workers)
  → Consolidates "dont" entries → behavioral principles
  → Consolidates "config" entries → thematic summaries
  → Backfills embeddings for entries created before vector layer (20/run)
  → Results used in next session start
```

---

## Quick Start

> **💡 Recommended:** Paste this README into Claude Code and ask it to set up wasurenagusa for you. It'll handle everything below automatically.

### Prerequisites

- Node.js 18+
- Claude Code (CLI)
- **No external API key required** for core memory features (embedding runs locally)
- Optional: API key for LLM consolidation/analysis — [Gemini](https://aistudio.google.com/) / [OpenAI](https://platform.openai.com/) / [Anthropic](https://console.anthropic.com/)

### 1. Install

```bash
npm install -g wasurenagusa-mcp
```

Or from source:

```bash
git clone https://github.com/tsutushi0628/wasurenagusa-mcp.git
cd wasurenagusa-mcp
npm install && npm run build
npm link
```

> `npm run build` automatically runs `chmod +x` on CLI entry points. No manual permission setup needed.

### 2. Configure

Create `~/.wasurenagusa/.env`:

```bash
# Set at least one API key
GEMINI_API_KEY=your-key-here
# OPENAI_API_KEY=your-key-here
# ANTHROPIC_API_KEY=your-key-here
```

| Variable | Required | Description |
|----------|----------|-------------|
| `GEMINI_API_KEY` | One of three | Google Gemini API key |
| `OPENAI_API_KEY` | One of three | OpenAI API key |
| `ANTHROPIC_API_KEY` | One of three | Anthropic API key |
| `LLM_PROVIDER` | No | `gemini` (default), `openai`, or `anthropic` |
| `LLM_MODEL` | No | Override the default model for your provider |
| `LLM_FALLBACK_MODEL` | No | OpenAI model to continue with when `LLM_PROVIDER=anthropic` and Anthropic answers 400 "credit balance is too low". The switch happens only when `OPENAI_API_KEY` is also set (default: the OpenAI default model) |
| `MEMORY_DIR` | No | Memory directory (default: `.wasurenagusa`) |
| `MAX_ENTRIES_PER_CATEGORY` | No | Entry limit per category before auto-archiving (default: `100`) |
| `LOG_RETENTION_DAYS` | No | Log retention period in days (default: `30`) |
| `SLACK_WEBHOOK_URL` | No | Slack notifications for autonomous tasks |
| `WASURENAGUSA_SCENE_JUDGE` | No | Scene judge: `jev` to use it, `off` to not use it (default: `off`) |
| `WASURENAGUSA_SCENE_JUDGE_URL` | No | Judge API URL (default: `https://api.typesafe.ai/v1/systemone`) |
| `WASURENAGUSA_SCENE_JUDGE_MODEL` | No | Judge model (default: `jev-latest`) |
| `WASURENAGUSA_SCENE_JUDGE_API_KEY` | No | Judge API key. Used before `WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE` |
| `WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE` | No | Path to a file holding the judge API key on one line |
| `WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS` | No | Maximum wait for the judge's answer, in ms (default: `1200`) |
| `WASURENAGUSA_SCENE_THRESHOLD` | No | Minimum probability for a scene's notes to be injected, 0 to 1 (default: `0.55`) |
| `WASURENAGUSA_SCENES_PATH` | No | Path to the scenes file (default: `scenes.json` in the memory directory) |

For how the scene variables are used, see "Scene Notes" under Advanced Features.

### 3. Register MCP Server

```bash
claude mcp add wasurenagusa -- wasurenagusa-mcp
```

### 4. Set Up Hooks

> **⚠️ Required** — Without this step, memory is never injected at session start. This is the most commonly missed setup step.

Add to `~/.claude/settings.json` (or `settings.local.json` if you prefer to keep hooks separate):

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "wasurenagusa-context",
            "timeout": 5
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "wasurenagusa-context",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "wasurenagusa-analyze",
            "timeout": 30
          }
        ]
      }
    ],
    "PreCompact": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "wasurenagusa-context",
            "timeout": 15
          }
        ]
      }
    ]
  }
}
```

### 5. Start Using

Launch Claude Code. That's it.

- First session: `.wasurenagusa/` directory is created automatically
- After first conversation: Stop Hook analyzes and saves important context
- Second session onward: accumulated wisdom is auto-injected at start

> Add `.wasurenagusa/` to your `.gitignore` — it contains project-specific memory data.

---

## Memory Categories

| Category | What it stores | File |
|----------|---------------|------|
| **config** | API URLs, ports, auth locations | `memory.db` |
| **dont** | Mistakes, anti-patterns, user frustrations | `memory.db` |
| **decision** | Architecture decisions, tech choices | `memory.db` |
| **log** | Implementation records, resolved errors | `memory.db` |
| **snippet** | Frequently used commands & queries | `memory.db` |

---

## MCP Tools

| Tool | Description |
|------|-------------|
| `memory_get_context` | Get config + consolidated principles (auto-called at session start) |
| `memory_search` | Lightweight index search (ID, title, tags only). Use `project: "active"` for cross-project search |
| `memory_get_detail` | Get full detail by ID(s) |
| `memory_save` | Save a memory entry explicitly |
| `memory_stash` | Temporarily stash memories to save context window space |
| `memory_restore` | Restore previously stashed memories back into active context |
| `memory_delete` | Delete entries by ID |
| `task_submit` | Submit an autonomous task for 24/7 execution |
| `task_status` | Check task execution status |
| `task_action_list` | List and manage pending human actions |
| `project_init` | Initialize project quality standards |

---

## CLI Commands

| Command | Purpose | Invoked by |
|---------|---------|------------|
| `wasurenagusa-context` | Output config + dont + vector memories to stdout | SessionStart / UserPromptSubmit / PreCompact Hook |
| `wasurenagusa-analyze` | LLM-analyze conversation and auto-save | Stop Hook |
| `wasurenagusa-backfill` | Generate embeddings for entries without vectors | Background (auto-spawned) |
| `wasurenagusa-rebuild` | Repair corrupted memory data (dedup, re-sort logs) | Manual |
| `wasurenagusa-spec-update` | Auto-update spec documents | cron / systemd timer |
| `wasurenagusa-consolidate-all` | Run consolidation across all active projects | Manual / Scheduler |
| `wasurenagusa-scheduler` | Install/uninstall/status nightly consolidation scheduler | Manual |
| `wasurenagusa-rules inject-sub --query <request> [--project <name>] [--limit <count>]` | Print recorded rules related to the request (default: 5) and the scene notes to stdout | Your script or hook that sends requests |
| `wasurenagusa-rules record --rule <rule> --scene <situation> [--quote <original words>] [--project <name>]` | Record one rule. If the same rule text exists, only add the quote (`--scene` is a one-line situation attached to the rule, not a scene in `scenes.json`) | Manual |
| `wasurenagusa-rules list [--query <words>] [--project <name>] [--limit <count>]` | List recorded rules (default: 20) | Manual |
| `wasurenagusa-rules scene-check --text <text> [--kind prompt\|delegation] [--json]` | Try which scenes a text falls under | Manual |
| `wasurenagusa-rules scene-list` | List the loaded scenes | Manual |
| `wasurenagusa-rules scene-score [--json]` | Run the texts in the answer table (`scenes-regression.json`) against the current scenes and print how many were correct, missed, or extra | Manual (after editing scenes) |
| `wasurenagusa-rules scene-report [--json]` | Print, per week and per scene, how often its notes were shown and how often a correction was recorded | Manual |
| `wasurenagusa-scene-feedback [--days <count>] [--dry-run]` | Sort the corrections recorded on the previous day by whether a scene's notes had been shown (default: 1 day) | Daily (last step of the nightly job) |

---

## Output Mode

wasurenagusa supports two output modes for the SessionStart Hook, configurable per project via `.wasurenagusa/config.json`.

| Mode | Description | Best for |
|------|-------------|----------|
| **injection** (default) | Injects full memory text at session start | Environments without sub-agents (Cursor, Windsurf, etc.) |
| **agent** | Injects minimal index at session start + memory-recall reminder on each user message. Details retrieved on-demand via sub-agents | Claude Code + Agent Teams |

### Configuration

Add `outputMode` to your project's `.wasurenagusa/config.json`:

```json
{
  "outputMode": "agent"
}
```

If the file doesn't exist or `outputMode` is not set, the default is `"injection"` (full backward compatibility).

### Recommended CLAUDE.md rules for agent mode

When using `"agent"` mode with Claude Code Agent Teams, add these rules to your project's `CLAUDE.md`:

```markdown
- Read/write memories via sub-agents (memory_search / memory_get_detail / memory_save)
- Do not bring raw memory data into the main context
- When system-reminder suggests memory recall, spawn a sub-agent to run memory_search and return summary only
```

---

## Advanced Features

### Vector Memory Tiers

wasurenagusa introduces a biologically-inspired memory system powered by local embeddings. Every memory is converted to a 384-dimensional vector, enabling meaning-based retrieval that goes far beyond keyword matching.

**Three-tier architecture with cosine distance thresholds:**

| Tier | Threshold | Use case |
|------|-----------|----------|
| **Short-term** | ≤ 0.2 | Highly relevant — auto-injected at session start |
| **Medium-term** | ≤ 0.45 | Contextually related — surfaced during `memory_search` |
| **Long-term** | ≤ 0.7 | Loosely related — discoverable but not proactively shown |

**Automatic promotion:** Every time a memory is retrieved via vector search, its access count increments. After 5 retrievals, the memory auto-promotes to `intensity: 5` — ensuring frequently-needed knowledge gets maximum weight in consolidation. Long-dormant memories can be "woken up" by relevance and eventually earn top intensity through repeated access.

**How it works:**

```
memory_save
  → Text → local inference (Hugging Face Transformers) → embedding → SQLite (sqlite-vec)

memory_search "authentication setup"
  → Full-text search (FTS5, Japanese support) ─┐
  → Embed query → vector similarity search     ─┤→ merge, deduplicate → results
                                                └→ increment access count
                                                   → auto-promote if threshold met

SessionStart Hook
  → Embed project name → short-tier search → inject related memories
```

**No external API required** — embeddings are generated locally via `@huggingface/transformers`. Data is stored in SQLite with `sqlite-vec` for vector indexing. Works completely offline.

**Automatic migration from v1** — existing Markdown-based memory files are automatically migrated to SQLite on first run. No manual steps required.

### Smart Tag Retrieval

Smart Tag Retrieval improves search precision through three mechanisms — without ever deleting or forgetting data:

1. **Weighted tag enrichment at save time** — When you save a memory, the LLM generates descriptive tags and assigns each a weight (0.0-1.0). Concrete facts like port numbers or API endpoints receive high weights; generic categories receive low weights.
2. **Background re-tagging on theme shift** — When a new topic is detected, a background worker updates tags on related past entries so they stay discoverable under the new context.
3. **Composite scoring** — Search results are ranked by a blend of freshness, tag weight, and access frequency — surfacing the most relevant memories first.

All memories are preserved at full fidelity. Smart Tag Retrieval only optimizes *retrieval priority*, never discards data.

### Cross-Project Memory

wasurenagusa automatically tracks your top 5 most recently used projects and searches across their memories for relevant context.

**How it works:**

1. **Stop Hook** records each project session in `~/.wasurenagusa/scheduler/active-projects.json`
2. **SessionStart** searches other active projects' vector stores (short tier ≤ 0.2, high-relevance only)
3. **`memory_search`** with `project: "active"` searches across all active projects (keyword + vector)

**Example:** You're working on `project-a` and previously discussed authentication in `project-b`. When you start a session in `project-a` and the topic is related, wasurenagusa automatically surfaces the relevant auth memories from `project-b`.

No configuration needed — works automatically after two or more projects have been used.

### LLM Consolidation

When memory entries accumulate, the LLM automatically compresses them into compact summaries:

- **Dont entries** → 5-9 behavioral principles scored by `sourceCount × maxIntensity`. Each principle includes both the original `rule` (❌→💡→✅ format) and a `positiveRule` (affirmative-only phrasing). The `positiveRule` is injected by default — research on the [Pink Elephant problem](https://arxiv.org/abs/2404.15154) shows LLMs struggle with negation in instructions.
- **Config entries** → 4-5 thematic summaries (e.g., 29 entries → 5 themes preserving all ports, paths, URLs)

Consolidation runs as a detached background process during session start, and optionally as a **nightly scheduled job** (2:00 AM). Results are cached as JSON and used from the next session onward. Staleness is detected by comparing file modification times and entry counts.

Raw entries are always preserved. The consolidated version is injected at session start; original entries remain searchable via `memory_search`.

#### Positive Rule Conversion

Every consolidated principle stores two forms:

| Field | Format | Purpose |
|-------|--------|---------|
| `rule` | ❌ Bad pattern → 💡 Why it's bad → ✅ Correct behavior | Full context for `memory_get_detail` |
| `positiveRule` | Affirmative-only action statement ("do X", "use Y") | Injected into LLM context |

**Why?** LLM attention mechanisms activate concepts mentioned in negations — "don't use innerHTML" still activates "innerHTML." Affirmative instructions ("use textContent") activate only the desired behavior. The raw user feedback (`dont.md`) is preserved unchanged; conversion happens only at the consolidation layer.

#### Memory Intensity (1-5)

Every dont entry carries an **intensity** score (1-5) representing the severity of the lesson:

| Intensity | Meaning | Example |
|-----------|---------|---------|
| 5 | Rage / resignation — user nearly gave up | "I told you 10 times, STOP doing this" |
| 4 | Strong frustration — explicit anger | "No! Don't do that!" |
| 3 | Clear correction — firm but calm | "That's wrong, do it this way" |
| 2 | Mild note — gentle guidance | "Next time, prefer X over Y" |
| 1 | Suggestion — informational | "FYI, we usually do it like this" |

**Auto-detection:** The LLM analyzes user messages for emotional signals (exclamation marks, strong language, repeated corrections) and assigns intensity automatically. Conversation metadata (turns since last positive feedback, message length ratio) provides additional boost signals.

**Manual override:** Pass `intensity: N` to `memory_save` to set or adjust the score.

**Scoring formula:** During consolidation, each principle gets `score = sourceCount × maxIntensity`. Principles are sorted by score descending — frequently repeated, high-anger lessons appear first with stronger wording.

### Auto-Archiving

Each memory category has an entry limit (default: 100). When exceeded, oldest entries are automatically moved to archive files (`*-archive.md`). Logs have separate 30-day rotation. Your data is never deleted — just moved out of the active search path.

### Sentiment Detection

Detects user frustration through text patterns, message length changes, and absence of positive signals. Records what went wrong, why, and what to do instead.

### Autonomous Tasks

Submit tasks via `task_submit` and wasurenagusa runs them using Claude CLI as a subprocess. The LLM evaluates completion conditions and retries if needed. Useful for spec updates, refactoring, and test generation.

### Owner Profile

On first run, an `owner-profile.md` template is generated. Fill it in to teach the AI your decision-making preferences for autonomous task execution.

Only sections you've actually customized are injected — default selections and empty fields are automatically stripped, keeping injection minimal.

### Nightly Consolidation Scheduler

Instead of only consolidating at session start, you can schedule nightly consolidation across all active projects — like "sleeping on it overnight."

```bash
# Install (macOS: launchd, Linux: crontab)
wasurenagusa-scheduler install

# Check status
wasurenagusa-scheduler status

# Remove
wasurenagusa-scheduler uninstall
```

Runs daily at **2:00 AM**, consolidating dont and config entries for all recently active projects. This ensures your AI starts every morning with freshly organized principles, even if you never close your sessions.

### Scene Notes

You define scenes, each with its own notes. When a user message or a request to a sub-agent falls under a scene, wasurenagusa injects that scene's notes.
By default, scenes are picked by whether any of a scene's `keywords` appear in the text, and no text is sent anywhere to pick scenes.
With the judge enabled (`WASURENAGUSA_SCENE_JUDGE=jev`), an external judge API decides whether a scene applies, so a scene is no longer triggered just because a related word appears.
The injected text is a heading `場面の注意（今回関係）` followed by each scene's `title` and its note lines.

#### Writing scenes

Scenes live in `scenes.json` directly under the memory directory (`MEMORY_DIR`, default `.wasurenagusa/`).
Because the default `MEMORY_DIR` is relative to the project, each project has its own scenes.
To keep the file somewhere else, set `WASURENAGUSA_SCENES_PATH` to its path.
`scenes.json` is your own data and stays out of git (step 5 of Quick Start adds the memory directory to `.gitignore`).
To add or change scenes, edit this file directly.

```json
{
  "version": 1,
  "scenes": [
    {
      "id": "db-migration",
      "title": "Database migration",
      "applies": "The work changes tables or columns in the production database, or writes the steps for a migration",
      "not_applies": "Only asks how migrations work, without doing any migration work",
      "keywords": ["migration", "schema change"],
      "notes": [
        "Back up the production database before the migration",
        "Run the same steps on staging first"
      ],
      "enabled": true
    }
  ]
}
```

| Field | Required | Content |
|-------|----------|---------|
| `id` | Yes | Scene name, on one line. If two scenes share an `id`, only the first is read |
| `title` | Yes | Scene title shown in the injected text, on one line |
| `applies` | Yes | Text describing when the scene applies. Sent to the judge |
| `not_applies` | No | Text describing when the scene does not apply. Sent to the judge |
| `keywords` | No | Words matched when the judge is not available (default: empty) |
| `notes` | Yes | Notes to inject. One line per note, at least one note |
| `enabled` | No | Set to `false` to stop using the scene (default: `true`) |
| `covers` | No | Bundle keys of the corrections whose content this scene's notes now carry. With `WASURENAGUSA_GRADUATION=on`, the nightly job (`graduation-export`) stops injecting the listed corrections on each message. Recording the same correction again puts it back at once. Not sent to the judge (default: empty) |

Wrap the whole file in `{"version": 1, "scenes": [...]}`.
A scene with the wrong shape is skipped, and an unreadable file means zero scenes. Neither case shows an error.
After editing, run `wasurenagusa-rules scene-list` to see which scenes were loaded.

#### When notes are injected

- On each user message: the `UserPromptSubmit` hook runs `wasurenagusa-context`, which picks scenes from the message text (hook settings: step 4 of Quick Start)
- When sending a request to a sub-agent: `wasurenagusa-rules inject-sub --query "<request text>"` prints the related recorded rules and the scene notes to stdout

Call `inject-sub` from the script or hook that sends the request, and add its output to the request.

When the judge is used, in both cases all enabled scenes are sent to the judge in a single call.
Only scenes whose probability is at or above `WASURENAGUSA_SCENE_THRESHOLD` (default: `0.55`) have their notes injected.

For user messages, each scene is shown at most once per session.
Scenes already shown in the session are neither sent to the judge nor matched against keywords. If every enabled scene has already been shown, the judge is not called and no text is sent.
The SessionStart and PreCompact hooks clear that record, so a scene can appear again after a session starts and after the conversation is compacted.
`inject-sub` has no such limit and prints the notes every time a scene applies.

For user messages, scene selection runs in parallel with the rest of `wasurenagusa-context` (memory and correction injection).
If scene selection does not finish within the hook's time budget, only the scene notes are dropped; the rest of the injection is output as usual.

#### When the judge is not available

In these cases, wasurenagusa falls back to checking whether any of a scene's `keywords` appear in the text (case-insensitive for Latin letters):

- The judge is `off` (the default)
- The judge URL is not `https` (`http` is allowed only for `127.0.0.1` and `localhost`, so the key is never sent unencrypted)
- No API key is set
- The judge API returns an error
- The judge's answer contains no usable probability
- The judge does not answer in time

So when the judge is not available, notes still appear for scenes that have `keywords`. Scenes with empty `keywords` do not match in this fallback.
If you do not use the judge, scenes are picked by `keywords` alone.

The time limit for the judge's answer is `WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS` (default: `1200` ms).
A value outside 100 to 3000 falls back to 1200 ms.
The call is cut off earlier than this limit in these cases:

- User messages: when little time is left for the whole hook
- `inject-sub`: 2.5 seconds after the command starts

#### What is sent to the judge

With the judge set to `jev`, the following is sent to the judge API (default: `https://api.typesafe.ai/v1/systemone`):

- The first 4,000 characters of the user message or sub-agent request
- The `id`, `applies`, and `not_applies` of each enabled scene (for user messages, excluding scenes already shown in the session)

A scene's `title`, `keywords`, and `notes` are not sent. Text you try with `scene-check` is sent the same way.

Two more commands send text to the same judge:

- `wasurenagusa-scene-feedback` (the nightly check): for each recorded correction, it sends the original words, the rule, and the one-line situation. Strings that look like keys are replaced with `[REDACTED]` before sending
- `wasurenagusa-rules scene-score`: it sends each text in the answer table

#### Judge API key

Keep the key out of your repository. Use one of these:

1. Put `WASURENAGUSA_SCENE_JUDGE_API_KEY` in `~/.wasurenagusa/.env`
2. Write the key on a single line in a file, and set `WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE` to that file's path

If you built from source, you can use the `.env` at the root of the cloned directory instead of the one in option 1 (that `.env` is already in `.gitignore`).

```bash
# Example ~/.wasurenagusa/.env (option 2)
WASURENAGUSA_SCENE_JUDGE=jev
WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE=/path/to/scene-judge.key
```

If both are set, `WASURENAGUSA_SCENE_JUDGE_API_KEY` is used.
To change the key, edit that one place.
The scene log (`scene-judge-*.jsonl` below) records neither the key nor the message text.

#### Checking scenes and the log

Run these in your project directory (the memory directory is resolved from there).

```bash
# Try which scenes a text falls under (--kind defaults to prompt)
wasurenagusa-rules scene-check --text "Write the migration steps for production"
wasurenagusa-rules scene-check --text "Fix the README" --kind delegation --json

# List the loaded scenes
wasurenagusa-rules scene-list
```

`scene-check` output with the judge `off`:

```
fallback
db-migration	true
selectedSceneIds	["db-migration"]
```

The first line is the route: `judge` when the judge answered, `fallback` when keyword matching was used.
Each following line is one scene's result: the probability for `judge`, or whether a keyword appeared (`true` or `false`) for `fallback`.
The last line lists the `id`s of the scenes whose notes would be injected.
`scene-check` does not apply the once-per-session limit. With `--json`, it prints the same content as one line of JSON.
`scene-list` prints each scene's `id`, `title`, number of notes, and `enabled`, separated by tabs.

#### Checking whether the notes worked

`wasurenagusa-scene-feedback` looks at each correction recorded in the previous day's sessions (`correction_record` and `correction_recur`) and sorts it into one of four kinds.

| Kind | Meaning | What to fix |
|---|---|---|
| `not_shown` | A scene fits, but its notes had not been shown before the correction | The scene's `applies` and `not_applies` |
| `shown_not_followed` | The notes had been shown, and a correction came in the same scene anyway | The wording of `notes` |
| `no_scene` | No scene fits | Whether to add a scene |
| `unjudged` | The judge could not be reached | The key and the network |

The result is written to `scene-feedback/YYYY-MM-DD.json` under the memory directory. With `--dry-run`, nothing is written and the result is printed to stdout.
For each `not_shown` correction, the user message just before it is added to the answer table (`scenes-regression.json` under the memory directory), paired with the scene that should have fired. If the answer table is broken, it is left as it is and nothing is added.
The answer table holds the text of user messages. Keep the memory directory out of git.

After editing scenes, run `wasurenagusa-rules scene-score` and check that the missed and extra counts have not gone up.
The "shown" count in `wasurenagusa-rules scene-report` counts only notes shown on user messages.

The nightly job (the consolidation registered by `wasurenagusa-scheduler install`) runs this as its last step when the judge is `jev`. Nothing extra needs to be registered.

Each run is logged as one line in `logs/scene-judge-YYYY-MM-DD.jsonl` under the memory directory. Each line holds:

- Whether it was a user message or a request
- The route (`none` when there are no scenes, or every scene has already been shown)
- The time taken
- The number of scenes sent to the judge
- The `id`s of the scenes shown
- User-message lines only: the session ID, the transcript path, and the `id`s of scenes already shown in that session

The text of the message or request is not logged.

---

## Current Limitations

- **Claude Code only** — Hook-based auto-injection requires Claude Code. The MCP server itself works with any MCP-compatible client, but without auto-injection.

---

## Design Philosophy

- **Autonomous by default, manual by choice** — Hooks automate everything. Manual tools exist but are optional.
- **Context-efficient** — LLM consolidation + smart filtering achieves 71% injection reduction. Two-stage retrieval (index then detail) further reduces on-demand consumption.
- **SQLite storage** — All memory stored in SQLite with sqlite-vec for vector indexing. Auto-migrated from v1 Markdown format.
- **Externalized prompts** — LLM prompts live in `prompts/` as plain text. Iterate without rebuilding.

---

## Development

```bash
npm run build        # Compile TypeScript
npm test             # Run tests
npm run test:watch   # Watch mode
```

---

## License

MIT

---

[Japanese README (日本語)](./README.ja.md)
