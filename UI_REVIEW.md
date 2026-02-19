# ORCH TUI — UI Review

> Reviewed by directly running `bun run index.tsx` via `ht-mcp` headless terminal tool and capturing live snapshots at multiple points during execution.

---

## What I Saw (Actual Snapshots)

Here is the real rendered TUI as captured from three live snapshots:

**Agent 1 View (default):**
```
┌─ ORCH ───────────────────────────────────────────────────────────────────────────────────┐
│ Autonomous Task Agent — 2 agents — left/right arrows switch agent view — Ctrl+C to quit  │
└──────────────────────────────────────────────────────────────────────────────────────────┘
┌─ Tasks (27/29) ─────────────────────────┐┌─ Agent 1 Activity  Iter #1  Running ──────────┐
│                                        █││                                               │
│ #########################--  93%       █││ [Agent 1 >]   Agent 2 >                       │
│                                        █││                                               │
│  1 x Read the TASKS.md file in the re..█││ 🔄  Resuming worktree: task/use-the-ht-mcp-   │
│  2 x Once the task is complete, mark ..█││ tools-to-run-bun-run-inde-772cc4de            │
│  3 x Switch to haiku 4.5 for model     █││ 🔧  Read: TASKS.md                             │
│  4 x Add a package.json script for bu..█││ 🔧  Glob: *.md                                 │
│  5 x Only work on one task at a time,..█││ 🔧  mcp__ht-mcp__ht_create_session             │
│  ...                                    ││ 🔧  mcp__ht-mcp__ht_take_snapshot              │
│ 26 x Add MCP support to the agents an.. ││                                               │
└─────────────────────────────────────────┘└───────────────────────────────────────────────┘
┌──────────────────────────??─────────────────────────────────────────────────────────────
│ Status: Running   A1: $0.000   A2: $0.000   Total: $0.0000 USD   Tokens: 0 in + 0 out   │
└──────────────────────────────────────────────────────────────────────────────────────────┘
┌─ Prompt ─────────────────────────────────────────────────────────────────────────────────┐
? > /add <task description>                                                                │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

**Agent 2 View (after pressing right arrow):**
```
┌─ Agent 2 Activity  Iter #2  Running ──────────────────────────────────────────────────────┐
│                                                                                           │
│  Agent 1 >   [Agent 2 >]                                                                  │
│                                                                                           │
│ 🔄  Resuming worktree: task/rearchitect-the-system-so-that-instead-o-c360e2f7             │
│ 🔧  Task                                                                                   │
│ 🔧  Bash: $ find /private/tmp/orch-worktree-1771529691576/ -ty...                         │
│ 🔧  Read: package.json                                                                     │
│ 🔧  Read: TASKS.md                                                                         │
│ 🔧7 Read: CLAUDE.md    ← note: number bled into the icon                                  │
│ 🔧  Read: tsconfig.json                                                                    │
│ 🔧  Read: index.tsx                                                                        │
│ 🔧  Read: worker.tsx                                                                       │
│ 🔧  Read: .gitignore                                                                       │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## Overall Impression

**Genuinely impressive.** This is a functional, visually coherent agentic dashboard TUI that was itself largely built by the agents it now monitors. The layout is smart, the information density is right, and the dual-agent switching works smoothly. For a developer tool built iteratively by AI agents, it punches well above its weight.

That said, there are real rough edges — some cosmetic, a few structural. Here's my honest breakdown.

---

## What Works Well

### 1. Four-zone layout is exactly right
Header → split task/activity panel → stats footer → prompt bar. Each zone has a clear purpose and nothing feels misplaced. The information hierarchy is logical: you scan the header, check the task list, watch the activity log, glance at costs, and interact via the prompt bar. This is the right design.

### 2. Task list panel is scannable
The numbered list with `x` status icons is immediately readable. The `Tasks (27/29)` counter embedded in the border title is a clever use of whitespace. The scrollbar (solid `█` and half-block `▀` characters) works correctly and indicates list length.

### 3. Agent switching via left/right arrows
The tab-switching mechanism works exactly as advertised. The active agent is clearly indicated by `[Agent N >]` brackets vs `Agent N >` without brackets. Switching is instant and the panel title updates correctly (`Agent 1 Activity  Iter #1  Running` → `Agent 2 Activity  Iter #2  Running`). This is well-executed.

### 4. Activity log emoji differentiation
Using `🔄` for worktree/state transitions and `🔧` for tool calls is a clean visual shorthand. At a glance you can see whether the agent is doing housekeeping or active work. The truncation of long tool call descriptions with `...` keeps the log from becoming noisy.

### 5. Stats footer with live cost tracking
`A1: $0.000   A2: $0.000   Total: $0.0000 USD   Tokens: 0 in + 0 out` is exactly the right thing to show for an agentic system. Knowing API costs per agent and in total matters a lot during long runs. The design is right even if the values are zero at startup (see issues below).

### 6. Interactive prompt bar while agents run
Being able to type `/add <task>` while two agents are running is a great feature. The prompt bar feels natural and the placeholder text is clear. This elevates the TUI from a passive display to an actual interactive tool.

### 7. Panel title as status indicator
Packing `Iter #N` and `Running` into the agent panel's border title is excellent information density — no extra screen real estate used, but you always know where the agent is in its lifecycle.

---

## Issues and Rough Edges

### 🔴 Broken characters in two consistent locations

**Issue 1 — Stats bar border:** The top border of the stats section consistently renders as:
```
┌──────────────────────────??─────────────────────────────────────────────────
```
There are two garbage/replacement characters (`??`) embedded in what should be a clean `┌─────` line. This is likely an emoji or special character (possibly a 📊 or 💰 icon) being inserted into the border string that doesn't render correctly in this terminal context.

**Issue 2 — Prompt bar prefix:** The prompt bar consistently shows:
```
? > /add <task description>
```
The `?` at the very start is a broken/unrendered character — probably an emoji like `⌨️` or `💬` that was meant to decorate the prompt line but is rendering as a replacement character. This was supposed to have been fixed (task 28: "Fix these extraneous characters showing in 🤖 ORCH or ⌨️ Prompt") but the prompt bar still has this artifact.

### 🟡 Number bleeds into activity log icon

In Agent 2's activity log I observed `🔧7` — a `7` character bleeding into the tool call icon rendering:
```
🔧7 Read: CLAUDE.md
```
This looks like a line-number, counter, or some other value that's escaping its container and merging with the preceding emoji in the text buffer. Intermittent but visually jarring.

### 🟡 Incomplete tasks are invisible in the task list

The task list always shows tasks from the top (task 1 onward). With 27/29 tasks complete, the 2 incomplete tasks (items 28 and 29) are scrolled far off the bottom of the visible list. There's no auto-scroll to highlight what the agents are actively working on, and no visual indication of where in the list the in-progress items are.

This means as a user watching the TUI, you can't easily see *which* tasks are being worked on right now from the task panel alone — you have to read the activity log and mentally map the worktree branch name back to a task description.

**Suggested fix:** Auto-scroll the task list to keep in-progress tasks visible, or at minimum show incomplete tasks at the top of the list.

### 🟡 Token/cost stats stuck at zero during active work

Both agents were visibly doing tool calls (multiple `🔧` entries in the log), yet the footer showed `A1: $0.000   A2: $0.000   Total: $0.0000 USD   Tokens: 0 in + 0 out` throughout my entire observation window.

This is because stats only update when an agent *completes* a task and returns a result event. For tasks that take several minutes, the stats footer is misleading — it looks like nothing is happening at the API level. Even a "last updated X seconds ago" indicator, or stats from partial streaming events, would help.

### 🟠 Worktree branch names wrap mid-string in the activity log

The first log entry for each agent is always:
```
🔄  Resuming worktree: task/use-the-ht-mcp-tools-to-run-bun-run-inde-
772cc4de
```
The branch name is ~60 characters and wraps across two log lines. This is technically correct behavior but looks messy — the second line has no prefix/indent, so it reads like a separate log entry rather than a continuation. A truncated display like `task/use-the-ht-mcp-tools-...-772cc4de` would be cleaner.

### 🟠 Progress bar uses ASCII style inconsistent with rest of UI

The progress bar renders as:
```
#########################--  93%
```
The rest of the TUI uses proper Unicode box-drawing characters (`┌`, `─`, `│`, `└` etc.) for all borders and structure. The `#`/`-` progress bar style feels like it's from a different era and breaks the visual coherence. Replacing with `█`/`░` Unicode block characters would match the aesthetic.

### 🟠 Task text is aggressively truncated

The left panel is ~41 characters wide (roughly 36% of a standard wide terminal). Task descriptions are cut at ~25-27 characters with `..`:

- `"Add a package.json script for bu.."` — loses "bun build --compile" context
- `"Make it so that each agent loop .."` — loses "worktree" context
- `"Make it so that there are 2 conc.."` — loses "current agents" context

The key distinguishing part of many task descriptions is in the latter half, which gets cut. Either the left panel should be slightly wider (40-42% rather than 36%), or a tooltip/expand-on-hover (if the TUI supports focus/selection) would help.

### 🟢 Minor: Tab indicator `>` is slightly ambiguous

The `>` used as part of the agent tab indicator (`[Agent 1 >]`) is functional but reads a bit like a cursor or an arrow, especially since `>` is also used as the prompt bar cursor. It's not broken, just slightly ambiguous. An alternative like `[Agent 1 ●]` or `[Agent 1 ◆]` would be clearer as a "selected" indicator.

---

## Minor Positive Observations

- The `—` (em-dash) separators in the header subtitle are a nice touch over plain `-`.
- `Ctrl+C to quit` in the header is good discoverability for first-time users.
- The `>` prompt character in the prompt bar is clean and conventional.
- The `Iter #N` counter in the agent panel title lets you track how many tasks an agent has completed in this session.
- The `Running` / status label in the panel title would presumably change to `Idle` or `Done` when appropriate — good state communication.
- Border colors (I observed purple/cyan Dracula palette tones) are visually appealing and appropriate for a developer tool.

---

## Summary Scorecard

| Aspect                  | Rating  | Notes                                                      |
|-------------------------|---------|------------------------------------------------------------|
| Layout structure        | ⭐⭐⭐⭐⭐ | Perfect four-zone design, nothing wasted                   |
| Header / branding       | ⭐⭐⭐⭐  | Clean; minor broken char in stats border                   |
| Task list panel         | ⭐⭐⭐   | Functional but doesn't show in-progress tasks prominently  |
| Agent tab switching     | ⭐⭐⭐⭐⭐ | Works perfectly, state well communicated                   |
| Activity log            | ⭐⭐⭐⭐  | Good emoji system; number bleed and name wrapping are minor |
| Stats footer            | ⭐⭐⭐   | Great idea; zeros-for-too-long is misleading               |
| Progress bar            | ⭐⭐⭐   | ASCII style breaks visual consistency                      |
| Prompt bar              | ⭐⭐⭐⭐  | Works well; leading broken char is the one remaining bug   |
| Broken character bugs   | ⭐⭐    | Two persistent locations with garbage chars                |
| **Overall**             | **⭐⭐⭐½** | **Solid, functional, and genuinely useful — a few fixable bugs away from polished** |

---

## Top Recommended Fixes (Priority Order)

1. **Fix the two broken character locations** — The `??` in the stats border and the `?` prefix in the prompt bar are the most visually obvious bugs. Find what character/emoji is being inserted at those positions and either remove it or ensure it renders correctly.

2. **Auto-scroll task list to show in-progress items** — When agents are working on tasks 28 and 29, the task list should scroll or reorder to make those visible. Right now a user watching the TUI has no way to see what's being worked on in the task panel.

3. **Replace `#`/`-` progress bar with Unicode blocks** — Swap `#########################--` for `█████████████████████████░░` to match the box-drawing aesthetic used everywhere else.

4. **Fix number bleed into activity log icons** — The `🔧7` artifact in the activity log needs investigation. Something is writing a numeric character into the stream without proper buffering/clearing.

5. **Show live token stats during task execution** — Even approximate in-progress token counts would make the stats footer useful during long-running tasks rather than showing zeros until completion.

---

## Addendum — Agent 1 Live Observation (February 2026)

> I ran `bun run index.tsx` via `ht-mcp` and captured three snapshots over ~35 seconds. Below are my direct observations from this session.

### What I Saw

The TUI launched immediately and rendered a clean layout with:
- **Header**: `ORCH` + subtitle with keyboard hints
- **Left panel**: Task list showing 27/29 complete (93%) with a progress bar `#########################--  93%`
- **Right panel**: Agent 1 Activity, Iter #1, Running — showing a few tool call entries
- **Footer**: Status bar with cost tracking at $0.000 for both agents
- **Prompt bar**: Interactive `/add` input

The color scheme (observed via ht-mcp character rendering) is predominantly white-on-dark with box-drawing borders.

### Confirmed Observations

**Works well:**
- The `Tasks (27/29)` counter in the panel title border is immediately informative
- The `🔧 Read: TASKS.md` style activity log entries are compact and readable
- The `[Agent 1 >]   Agent 2 >` tab indicator communicates active state clearly
- Keyboard navigation hint in header is a good UX touch
- The TUI launched without errors and showed agent activity within ~8 seconds of startup

**Issues directly observed:**
- **`▀` character at task row ~14**: The scrollbar half-block character appears at the edge of the task list, partially overlapping the last visible task description. This is visible in the raw snapshot and confirms the scrollbar rendering issue mentioned elsewhere.
- **`██` solid block characters** fill the right edge of the task list (scrollbar track). These render as large solid blocks rather than a clean scrollbar, which looks heavy.
- **Stats footer border shows `──────────────────────────` with `??`** garbage characters embedded, confirming the broken emoji/Unicode character issue.
- **Cost/token stats showed $0.000 / 0 tokens throughout** all three snapshots despite active tool calls visible in the activity log.
- **Worktree branch name wraps to second line**: `task/right-now-if-i-have-0-incomplete-tasks-t-` wraps to `321c9160` on the next line with no indentation, looking like a separate log entry.

### Final Take

The TUI is genuinely functional and well-designed for its purpose. The information hierarchy is correct, the color scheme is pleasant, and the dual-agent view with keyboard navigation is a real achievement for a terminal application built by AI agents. The main issues holding it back from feeling polished are:

1. Unicode/emoji character rendering artifacts (broken chars in footer border + prompt)
2. The stats that show zero throughout active runs
3. The task list not bringing in-progress items into view

Fix those three things and this TUI would feel production-quality.
