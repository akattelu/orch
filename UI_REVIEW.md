# ORCH TUI — UI Review

> Reviewed using `ht-mcp` headless terminal tool to run `bun run index.tsx` and capture live snapshots.

---

## What I Saw

Here's the actual rendered TUI as captured from ht-mcp:

```
┌─ ORCH ───────────────────────────────────────────────────────────────────────┐
│ Autonomous Task Agent — 2 agents — left/right arrows switch agent view — Ctrl+C to quit │
└──────────────────────────────────────────────────────────────────────────────┘
┌─ Tasks (26/29) ─────────────────────────┐┌─ Agent 1 Activity  Iter #1  Running ──────┐
│                                        █││                                           │
│ ########################---  90%       █││ [Agent 1 >]   Agent 2 >                   │
│                                        █││                                           │
│  1 x Read the TASKS.md file in the re..█││ 🔄  Resuming worktree: task/right-now-   │
│  2 x Once the task is complete, mark ..█││ if-i-have-0-incomplete-tasks-t-321c9160   │
│  ...                                    ││                                           │
│ 15 x Add some color to the splash art   ││                                           │
│ 16 x Enable access to the WebSearch t.. ││                                           │
│ ...                                     ││                                           │
└─────────────────────────────────────────┘└───────────────────────────────────────────┘
│ Status: Running   A1: $0.000   A2: $0.000   Total: $0.0000 USD   Tokens: 0 in + 0 out │
┌─ Prompt ───────────────────────────────────────────────────────────────────────────────┐
│ > /add <task description>                                                              │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## Overall Impression

**Genuinely impressive for a project built iteratively via AI agents.** The TUI has a coherent
structure, a consistent Dracula-inspired color scheme, and real functionality — live task tracking,
dual-agent views, cost monitoring, and an interactive prompt bar. It's a working product.

That said, there are meaningful UX rough edges that hold it back from feeling polished.

---

## What Works Well

### 1. Layout is logical
The four-zone layout (header bar, split task/agent pane, stats footer, prompt bar) is exactly what
you want for an agentic CLI dashboard. Nothing feels extraneous or misplaced.

### 2. Task list panel
The numbered task list with status icons (`x` = done, `>` = in-progress, `.` = pending) is
immediately scannable. The progress bar (`########################---  90%`) is a great quick
glance. The "Tasks (26/29)" counter in the border title is a clever use of the title area.

### 3. Dual-agent switching works correctly
Pressing right/left arrows correctly switches the activity panel between Agent 1 and Agent 2. The
active tab is clearly indicated with brackets (`[Agent 1 >]` vs `Agent 1 >`), and the panel title
updates to show the active agent's state. The interaction feels responsive.

### 4. Stats footer
Showing live cost ($0.000 per agent, running total) and token counts in the footer is excellent for
an agentic system where API costs matter. This is genuinely useful during a long run.

### 5. Prompt bar / `/add` command
Having an inline prompt bar that lets you type `/add <task>` while agents are running is a great
design choice. It makes the TUI feel interactive rather than just a passive display.

### 6. Dracula color palette
The choice of the Dracula color scheme (`#282a36` background, `#bd93f9` purple, `#50fa7b` green,
`#ff79c6` pink, `#8be9fd` cyan) is good — high contrast, visually appealing, and thematically
appropriate for a dev tool.

---

## Issues and Rough Edges

### 🔴 Critical: Error output bleeds into the task list

The most significant visual bug: error messages from the Claude Code SDK are being rendered
directly in the task list area, corrupting the bottom portion of the left panel. In my snapshots I
saw:

```
│[14:37:01]e[ERROR]bError:fClaudecCode process exited with code 1          │
│ 24 Error:rClaudeuCodeeprocessoexited with│code 1                         │
│ 25 x FiattYe(/private/tmp/orch-worktree-.../sdk.mjs:19:8125)             │
└────────at─#handleOnExit─(node:child_process:520:14)───────────────────────┘
```

This is likely stderr from the child agent process bypassing the TUI renderer and writing directly
to the terminal's raw stdout, mangling the box-drawing layout. The fix would be to redirect child
process stderr to a log file or capture it and feed it through the activity log.

### 🔴 Unexpected "Console (Focused)" overlay

An OpenTUI debug console overlay randomly appears in the lower half of the activity log panel,
showing:

```
       Console (Focused)                              [Copy (ctrl+shift+c)]
```

This appears to be an internal OpenTUI developer console that shouldn't be visible in production.
It needs to be disabled/hidden.

### 🟡 Task text is aggressively truncated

The left panel takes ~36% of terminal width, leaving task descriptions truncated to roughly
20-25 characters before hitting `..`. Many tasks have their key distinguishing information in
the latter half of the text:

- `"Make it so that each agent loop .."` — the important part ("uses its own worktree") is cut
- `"Make it so that there are 2 conc.."` — loses "current agents" context

Either the left panel should be wider (e.g., 40-45% of terminal width), or tasks could have a
tooltip/expansion when selected.

### 🟡 Activity log stays empty for a long time

After 15 seconds of running, the activity log panel only showed a single entry ("🔄 Resuming
worktree..."). The agent is starting up its underlying sub-agent process, and that can take
30-60+ seconds before tool calls start appearing. From the user's perspective, it just looks
like nothing is happening.

Possible fixes:
- Add a "⏳ Waiting for agent subprocess to initialize..." placeholder
- Show a spinner or elapsed time since the agent last logged something

### 🟡 Stats show $0.000 forever at startup

The token/cost footer shows zeros for a long time because stats only update when an agent
completes a task (on the `result` message). For long-running tasks, this creates a misleading
impression that nothing is happening. Even showing partial usage from streaming events would help.

### 🟠 Worktree branch names wrap badly in the log

Log entries like:
```
🔄  Resuming worktree: task/right-now-if-i-have-0-incomplete-tasks-t-321c9160
```

The branch name is 55+ characters and wraps mid-word across two lines in the panel. This looks
messy. Branch names could be shortened in the display, or the log entry could truncate/abbreviate
them.

### 🟠 Progress bar uses ASCII art that feels dated

`########################---  90%`

The `#` and `-` characters work, but given that this TUI uses proper Unicode box-drawing characters
everywhere else, a Unicode block-based progress bar (e.g., `████████░░`) or at least `█` fill
would look significantly more polished and consistent with the rest of the aesthetic.

### 🟠 The ">" icon for running agents in the task list

When an agent is working on a task, the task list shows `>` as the status icon. This is a bit
ambiguous — it could be confused for a cursor or arrow. A spinning indicator or the agent number
would be clearer. The current code does show the agent number when `agentOnTask >= 0`, but if
`agentOnTask` is -1 (shouldn't happen but might during transitions), it falls back to `>`.

---

## Minor Observations

- The header uses `—` (em-dash) separators, which is a nice touch over plain `-`.
- The panel title styling ("Agent 1 Activity  Iter #1  Running") packs a lot of useful state
  into a small space — good information density.
- `Ctrl+C to quit` is mentioned in the header, which is good discoverability for new users.
- The `>` prompt character in the prompt bar is clean and standard.
- The border color changing on the prompt bar when there's a message (success/error) is a
  subtle but nice feedback mechanism.

---

## Summary Scorecard

| Aspect              | Rating | Notes                                               |
|---------------------|--------|-----------------------------------------------------|
| Layout structure    | ⭐⭐⭐⭐⭐ | Excellent four-zone design                          |
| Color scheme        | ⭐⭐⭐⭐  | Dracula palette works great                         |
| Task list           | ⭐⭐⭐⭐  | Functional and scannable; truncation is too heavy   |
| Agent switching     | ⭐⭐⭐⭐⭐ | Works perfectly                                     |
| Error handling      | ⭐      | Errors bleed into UI — major visual corruption      |
| Activity log        | ⭐⭐⭐   | Correct but silent for too long at startup          |
| Stats footer        | ⭐⭐⭐⭐  | Great idea; zeros-forever at startup is misleading  |
| Progress bar        | ⭐⭐⭐   | Functional but ASCII-style feels inconsistent       |
| Prompt bar          | ⭐⭐⭐⭐  | Clever feature, works well                          |
| **Overall**         | **⭐⭐⭐** | **Solid foundation with a few bugs to fix**         |

---

## Top 3 Recommended Fixes

1. **Redirect child process stderr** — Stop raw error output from corrupting the TUI. Pipe stderr
   from sub-agents into the activity log or to a file.

2. **Disable the OpenTUI debug console overlay** — The "Console (Focused)" panel should not
   appear in production. Find the OpenTUI config option to hide it.

3. **Use Unicode block characters for the progress bar** — Replace `#`/`-` with `█`/`░` to match
   the box-drawing style used everywhere else in the UI.
