import { createCliRenderer } from "@opentui/core";
import { createRoot, useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useState, useEffect, useRef, useCallback } from "react";
import { query, type ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { execSync } from "child_process";
import { createHash } from "crypto";

const mainRepoPath = process.cwd();
const tasksPath = join(mainRepoPath, "TASKS.md");

// --- Types ---

interface TaskItem {
  status: "complete" | "incomplete";
  text: string;
}

interface TokenStats {
  input: number;
  output: number;
  costUSD: number;
}

interface AgentState {
  activityLog: string[];
  currentTaskIdx: number;
  iteration: number;
  stats: TokenStats;
  status: "Starting" | "Running" | "Done" | "Idle";
}

// --- Helper Functions ---

function loadTasks(): TaskItem[] {
  try {
    const content = readFileSync(tasksPath, "utf-8");
    return content
      .split("\n")
      .map((line) => {
        const match = line.match(/^\[(.)\]\s(.+)$/);
        if (match) {
          return {
            status: match[1] === "x" ? ("complete" as const) : ("incomplete" as const),
            text: match[2],
          };
        }
        return null;
      })
      .filter((t): t is TaskItem => t !== null);
  } catch {
    return [];
  }
}

function getIncompleteTaskCount(): number {
  return loadTasks().filter((t) => t.status === "incomplete").length;
}

// --- Worktree helpers ---

function createWorktree(branchName: string, worktreePath: string): void {
  execSync(`git worktree add -b "${branchName}" "${worktreePath}"`, {
    cwd: mainRepoPath,
    stdio: "pipe",
  });
}

function commitInWorktree(worktreePath: string, message: string): void {
  try {
    execSync("git add -A", { cwd: worktreePath, stdio: "pipe" });
    execSync(`git commit -m ${JSON.stringify(message)}`, { cwd: worktreePath, stdio: "pipe" });
  } catch {
    // Nothing to commit
  }
}

function mergeToMain(branchName: string, taskDescription: string): boolean {
  try {
    execSync(
      `git merge --no-ff "${branchName}" -m ${JSON.stringify(`Complete task: ${taskDescription}`)}`,
      { cwd: mainRepoPath, stdio: "pipe" }
    );
    return true;
  } catch {
    return false;
  }
}

function getConflictFiles(): string[] {
  try {
    const output = execSync("git status --porcelain", {
      cwd: mainRepoPath,
      stdio: "pipe",
    }).toString();
    return output
      .split("\n")
      .filter((l) => l.match(/^(UU|AA|DD|AU|UA|DU|UD)\s/))
      .map((l) => l.slice(3).trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function removeWorktree(worktreePath: string, branchName: string): void {
  try {
    execSync(`git worktree remove --force "${worktreePath}"`, {
      cwd: mainRepoPath,
      stdio: "pipe",
    });
  } catch {
    // ignore
  }
  try {
    execSync(`git branch -D "${branchName}"`, {
      cwd: mainRepoPath,
      stdio: "pipe",
    });
  } catch {
    // ignore
  }
}

/**
 * Generate a unique, stable branch name from a task description.
 * The name is deterministic so the same task always maps to the same branch.
 */
function taskToBranchName(taskText: string): string {
  // Build a slug from the first ~40 characters of the task
  const slug = taskText
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");

  // Append a short hash of the full task text for uniqueness
  const hash = createHash("sha1").update(taskText).digest("hex").slice(0, 8);
  return `task/${slug}-${hash}`;
}

/**
 * Find an existing git worktree that is checked out on the given branch.
 * Returns the worktree path, or null if none exists.
 */
function findExistingWorktree(branchName: string): string | null {
  try {
    const output = execSync("git worktree list --porcelain", {
      cwd: mainRepoPath,
      stdio: "pipe",
    }).toString();

    // Each worktree entry is separated by a blank line
    const entries = output.trim().split(/\n\n+/);
    for (const entry of entries) {
      const lines = entry.trim().split("\n");
      const worktreeLine = lines.find((l) => l.startsWith("worktree "));
      const branchLine = lines.find((l) => l.startsWith("branch "));

      if (worktreeLine && branchLine) {
        const worktreePath = worktreeLine.slice("worktree ".length);
        const branch = branchLine.slice("branch refs/heads/".length);
        if (branch === branchName) {
          return worktreePath;
        }
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Create a new worktree or reuse an existing one for the given branch.
 * Returns { path, resumed } where resumed=true when an existing worktree was reused.
 */
function getOrCreateWorktree(
  branchName: string
): { path: string; resumed: boolean } {
  // Check if a worktree already exists for this branch (resumption case)
  const existing = findExistingWorktree(branchName);
  if (existing) {
    return { path: existing, resumed: true };
  }

  // Create a fresh worktree path with a timestamp to avoid collisions
  const worktreePath = `/tmp/orch-worktree-${Date.now()}`;

  try {
    // Try to create a new branch + worktree
    execSync(`git worktree add -b "${branchName}" "${worktreePath}"`, {
      cwd: mainRepoPath,
      stdio: "pipe",
    });
  } catch {
    // Branch already exists (but has no worktree) — check it out instead
    execSync(`git worktree add "${worktreePath}" "${branchName}"`, {
      cwd: mainRepoPath,
      stdio: "pipe",
    });
  }

  return { path: worktreePath, resumed: false };
}

// --- Concurrent task claiming (module-level, atomic in single-threaded JS) ---

const claimedTasks = new Set<string>();

function claimNextTask(): string | null {
  const tasks = loadTasks();
  const available = tasks.find(
    (t) => t.status === "incomplete" && !claimedTasks.has(t.text)
  );
  if (!available) return null;
  claimedTasks.add(available.text);
  return available.text;
}

function releaseTask(taskText: string): void {
  claimedTasks.delete(taskText);
}

// --- Merge lock (serialize merges to main) ---

let mergeLockHeld = false;
const mergeLockQueue: Array<() => void> = [];

async function acquireMergeLock(): Promise<void> {
  if (!mergeLockHeld) {
    mergeLockHeld = true;
    return;
  }
  return new Promise((resolve) => {
    mergeLockQueue.push(() => {
      mergeLockHeld = true;
      resolve();
    });
  });
}

function releaseMergeLock(): void {
  if (mergeLockQueue.length > 0) {
    const next = mergeLockQueue.shift()!;
    next();
  } else {
    mergeLockHeld = false;
  }
}

// --- Constants ---

const AGENT_COUNT = 2;
const AGENT_COLORS = ["#8be9fd", "#ff79c6"] as const;

const initialAgentState = (): AgentState => ({
  activityLog: [],
  currentTaskIdx: -1,
  iteration: 0,
  stats: { input: 0, output: 0, costUSD: 0 },
  status: "Starting",
});

// --- App Component ---

function App() {
  const [tasks, setTasks] = useState<TaskItem[]>(() => loadTasks());
  const [agentStates, setAgentStates] = useState<AgentState[]>(() =>
    Array.from({ length: AGENT_COUNT }, initialAgentState)
  );
  const [activeAgentView, setActiveAgentView] = useState(0);
  const [overallStatus, setOverallStatus] = useState<"Starting" | "Running" | "Done">("Starting");
  const [promptMsg, setPromptMsg] = useState<{ text: string; color: string } | null>(null);
  const [inputKey, setInputKey] = useState(0);
  const { width, height } = useTerminalDimensions();
  const iterRef = useRef(0);
  const agentRunningRef = useRef<boolean[]>(Array.from({ length: AGENT_COUNT }, () => false));

  const updateAgent = useCallback((id: number, update: Partial<AgentState>) => {
    setAgentStates((prev) => {
      const next = [...prev];
      next[id] = { ...next[id], ...update };
      return next;
    });
  }, []);

  const appendLog = useCallback((id: number, entry: string) => {
    setAgentStates((prev) => {
      const next = [...prev];
      next[id] = {
        ...next[id],
        activityLog: [...next[id].activityLog.slice(-200), entry],
      };
      return next;
    });
  }, []);

  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      process.exit(0);
    }
    if (key.name === "left") {
      setActiveAgentView((v) => Math.max(0, v - 1));
    }
    if (key.name === "right") {
      setActiveAgentView((v) => Math.min(AGENT_COUNT - 1, v + 1));
    }
  });

  const runSingleAgent = useCallback(
    async (agentId: number) => {
      // Guard: don't start an agent that's already running
      if (agentRunningRef.current[agentId]) return;
      agentRunningRef.current[agentId] = true;

      while (true) {
        // Atomically claim the next available task
        const currentTask = claimNextTask();
        if (!currentTask) break;

        iterRef.current++;
        const iterNum = iterRef.current;

        updateAgent(agentId, {
          iteration: iterNum,
          status: "Running",
          activityLog: [],
          currentTaskIdx: -1,
        });
        setOverallStatus("Running");

        const freshTasks = loadTasks();
        const taskIdx = freshTasks.findIndex(
          (t) => t.status === "incomplete" && t.text === currentTask
        );
        updateAgent(agentId, { currentTaskIdx: taskIdx });
        setTasks(freshTasks);

        // Derive a unique, stable branch name from the task text
        const branchName = taskToBranchName(currentTask);
        let worktreePath = "";
        let worktreeCreated = false;

        try {
          const wt = getOrCreateWorktree(branchName);
          worktreePath = wt.path;
          worktreeCreated = true;
          if (wt.resumed) {
            appendLog(agentId, `\u{1F504} Resuming worktree: ${branchName}`);
          } else {
            appendLog(agentId, `\u{1F333} Worktree: ${branchName}`);
          }
        } catch (e) {
          appendLog(agentId, `\u26A0\uFE0F Worktree failed (${e}), skipping task`);
          releaseTask(currentTask);
          continue;
        }

        // Run the agent — use absolute paths so concurrent agents don't conflict
        for await (const message of query({
          prompt: `You are Agent ${agentId + 1}. You are working in a git worktree at: ${worktreePath}
The main repository is at: ${mainRepoPath}

Your assigned task is: "${currentTask}"

Instructions:
1. All file operations MUST use absolute paths under ${worktreePath}/
2. Read tasks at ${worktreePath}/TASKS.md
3. Work on ONLY the single task: "${currentTask}"
4. For Bash commands always start with: cd "${worktreePath}" && <rest of command>
5. After completing the task, mark it complete in ${worktreePath}/TASKS.md (change [ ] to [x])
6. Work on ONLY this one task, then stop.`,
          options: {
            model: "claude-sonnet-4-6",
            allowedTools: ["Read", "Write", "Edit", "Bash", "Glob", "Grep", "WebSearch", "WebFetch"],
            permissionMode: "bypassPermissions",
            mcpServers: {
              "ht-mcp": {
                command: "ht-mcp",
                args: ["--debug"],
              },
            },
          },
        })) {
          if (message.type === "assistant") {
            for (const block of message.message.content) {
              if (block.type === "tool_use") {
                const input = block.input as Record<string, unknown>;
                let hint = "";
                if (typeof input.command === "string") hint = `$ ${input.command}`;
                else if (typeof input.file_path === "string")
                  hint = input.file_path.replace(worktreePath + "/", "");
                else if (typeof input.pattern === "string") hint = input.pattern;
                else if (typeof input.path === "string")
                  hint = input.path.replace(worktreePath + "/", "");
                const trimmed = hint.length > 55 ? hint.slice(0, 52) + "..." : hint;
                appendLog(agentId, `\u{1F527} ${block.name}${trimmed ? ": " + trimmed : ""}`);
              }
            }
          } else if (message.type === "result") {
            const usages = Object.values(message.modelUsage) as ModelUsage[];
            updateAgent(agentId, {
              stats: {
                input: usages.reduce((s, m) => s + m.inputTokens, 0),
                output: usages.reduce((s, m) => s + m.outputTokens, 0),
                costUSD: message.total_cost_usd,
              },
            });
          }
        }

        if (worktreeCreated) {
          // Commit the task work inside the worktree
          commitInWorktree(worktreePath, `Complete task: ${currentTask}`);

          // Acquire merge lock — only one agent merges to main at a time
          await acquireMergeLock();
          try {
            appendLog(agentId, `\u{1F500} Merging ${branchName} -> main...`);
            const merged = mergeToMain(branchName, currentTask);

            if (!merged) {
              const conflictFiles = getConflictFiles();
              appendLog(agentId, `\u26A0\uFE0F Conflicts: ${conflictFiles.join(", ") || "see git status"}`);
              appendLog(agentId, `\u{1F916} Running conflict-resolution agent...`);

              for await (const message of query({
                prompt: `There are merge conflicts in the git repository at ${mainRepoPath}. Please:
1. Run 'git status' in ${mainRepoPath} to see conflicting files
2. Read each conflicting file to understand the conflict markers (<<<<<<<, =======, >>>>>>>)
3. Resolve each conflict by editing the file (remove all conflict markers)
4. Stage resolved files with 'git add <file>'
5. Complete the merge with: cd "${mainRepoPath}" && git commit --no-edit

Conflicting files: ${conflictFiles.length > 0 ? conflictFiles.join(", ") : "run git status to find them"}`,
                options: {
                  model: "claude-sonnet-4-6",
                  allowedTools: ["Read", "Write", "Edit", "Bash", "Glob", "Grep"],
                  permissionMode: "bypassPermissions",
                  mcpServers: {
                    "ht-mcp": {
                      command: "ht-mcp",
                      args: ["--debug"],
                    },
                  },
                },
              })) {
                if (message.type === "assistant") {
                  for (const block of message.message.content) {
                    if (block.type === "tool_use") {
                      const input = block.input as Record<string, unknown>;
                      let hint = "";
                      if (typeof input.command === "string") hint = `$ ${input.command}`;
                      else if (typeof input.file_path === "string")
                        hint = input.file_path.replace(mainRepoPath + "/", "");
                      const trimmed = hint.length > 55 ? hint.slice(0, 52) + "..." : hint;
                      appendLog(agentId, `\u{1F527} ${block.name}${trimmed ? ": " + trimmed : ""}`);
                    }
                  }
                }
              }
            }

            appendLog(agentId, `\u2705 Merged & cleaned up`);
          } finally {
            releaseMergeLock();
          }

          removeWorktree(worktreePath, branchName);
        }

        // Release the claim and refresh task list
        releaseTask(currentTask);
        setTasks(loadTasks());
        updateAgent(agentId, { currentTaskIdx: -1 });

        // Check if there are still tasks left; if not, break early
        if (getIncompleteTaskCount() === 0 && claimedTasks.size === 0) break;
      }

      agentRunningRef.current[agentId] = false;
      updateAgent(agentId, { status: "Done", currentTaskIdx: -1 });

      // If every agent has finished, mark the overall run as Done
      if (agentRunningRef.current.every((r) => !r)) {
        setOverallStatus("Done");
      }
    },
    [updateAgent, appendLog]
  );

  const startAgentLoop = useCallback(() => {
    // Start any agent that isn't currently running.
    // This way, adding a new task while one agent is still working
    // will correctly wake up the idle agent(s) instead of doing nothing.
    for (let id = 0; id < AGENT_COUNT; id++) {
      if (!agentRunningRef.current[id]) {
        runSingleAgent(id);
      }
    }
  }, [runSingleAgent]);

  useEffect(() => {
    startAgentLoop();
  }, [startAgentLoop]);

  function handlePromptSubmit(value: string) {
    const trimmed = value.trim();
    setInputKey((k) => k + 1);

    if (trimmed.startsWith("/add ")) {
      const taskText = trimmed.slice(5).trim();
      if (taskText) {
        const content = readFileSync(tasksPath, "utf-8");
        writeFileSync(tasksPath, content.trim() + "\n[ ] " + taskText + "\n");
        const updated = loadTasks();
        setTasks(updated);
        setPromptMsg({ text: `+ Task added: ${taskText}`, color: "#50fa7b" });
        setTimeout(() => setPromptMsg(null), 3000);
        startAgentLoop();
      } else {
        setPromptMsg({ text: "Usage: /add <task description>", color: "#f1fa8c" });
        setTimeout(() => setPromptMsg(null), 3000);
      }
    } else if (trimmed === "/add") {
      setPromptMsg({ text: "Usage: /add <task description>", color: "#f1fa8c" });
      setTimeout(() => setPromptMsg(null), 3000);
    } else if (trimmed) {
      setPromptMsg({ text: `Unknown command. Try: /add <task>`, color: "#ff5555" });
      setTimeout(() => setPromptMsg(null), 3000);
    }
  }

  const leftPanelWidth = Math.max(28, Math.floor(width * 0.36));
  const completedCount = tasks.filter((t) => t.status === "complete").length;
  const incompleteCount = tasks.filter((t) => t.status === "incomplete").length;
  const totalCount = completedCount + incompleteCount;
  const progressPct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;
  const progressBarWidth = Math.max(4, leftPanelWidth - 16);
  const progressFilled = Math.round((progressPct / 100) * progressBarWidth);
  const progressFilledStr = "#".repeat(progressFilled);
  const progressEmptyStr = "-".repeat(progressBarWidth - progressFilled);

  const activeAgent = agentStates[activeAgentView];
  const activeColor = AGENT_COLORS[activeAgentView];
  const statusColor =
    overallStatus === "Done" ? "#50fa7b" : overallStatus === "Running" ? "#f1fa8c" : "#8be9fd";

  // All task indices currently being worked on (for highlighting)
  const busyTaskIndices = new Set(
    agentStates.map((a) => a.currentTaskIdx).filter((i) => i >= 0)
  );

  const a0 = agentStates[0];
  const a1 = agentStates[1];
  const a0Icon = a0.status === "Done" ? "x" : a0.status === "Running" ? ">" : ".";
  const a1Icon = a1.status === "Done" ? "x" : a1.status === "Running" ? ">" : ".";

  return (
    <box flexDirection="column" width={width} height={height} backgroundColor="#282a36">
      {/* Header */}
      <box
        border
        title=" ORCH "
        backgroundColor="#1e1f2a"
        height={3}
        paddingLeft={1}
        borderColor="#6272a4"
      >
        <text>
          <span fg="#bd93f9">Autonomous Task Agent</span>
          <span fg="#6272a4"> — 2 agents — </span>
          <span fg="#f8f8f2">left/right arrows</span>
          <span fg="#6272a4"> switch agent view — </span>
          <span fg="#f8f8f2">Ctrl+C</span>
          <span fg="#6272a4"> to quit</span>
        </text>
      </box>

      {/* Main content */}
      <box flexDirection="row" flexGrow={1}>
        {/* Task List Panel */}
        <scrollbox
          title={` Tasks (${completedCount}/${totalCount}) `}
          focused
          width={leftPanelWidth}
          borderColor="#6272a4"
          stickyScroll={false}
          style={{
            rootOptions: { backgroundColor: "#1e1f2a", borderColor: "#6272a4" },
            wrapperOptions: { backgroundColor: "#1e1f2a" },
            viewportOptions: { backgroundColor: "#1e1f2a" },
            contentOptions: { backgroundColor: "#1e1f2a" },
            scrollbarOptions: {
              trackOptions: {
                foregroundColor: "#6272a4",
                backgroundColor: "#44475a",
              },
            },
          }}
        >
          {/* Progress bar */}
          <box paddingLeft={1} paddingTop={1} paddingBottom={1}>
            <text>
              <span fg="#50fa7b">{progressFilledStr}</span>
              <span fg="#44475a">{progressEmptyStr}</span>
              <span fg="#bd93f9">  {progressPct}%</span>
            </text>
          </box>
          {tasks.map((task, i) => {
            const isBusy = busyTaskIndices.has(i);
            const isComplete = task.status === "complete";
            // Find which agent (if any) is working on this task
            const agentOnTask = agentStates.findIndex((a) => a.currentTaskIdx === i);
            const fg = isBusy
              ? agentOnTask >= 0 ? AGENT_COLORS[agentOnTask] : "#ffd700"
              : isComplete
              ? "#50fa7b"
              : "#6272a4";
            const icon = isBusy
              ? agentOnTask >= 0 ? `${agentOnTask + 1}` : ">"
              : isComplete
              ? "x"
              : ".";
            const numStr = String(i + 1).padStart(2, " ");
            const maxTextLen = Math.max(8, leftPanelWidth - 9);
            const label =
              task.text.length > maxTextLen
                ? task.text.slice(0, maxTextLen - 2) + ".."
                : task.text;
            return (
              <box
                key={i}
                paddingLeft={1}
                backgroundColor={isBusy ? "#2e303e" : "#1e1f2a"}
              >
                <text fg={fg}>
                  {numStr} {icon} {label}
                </text>
              </box>
            );
          })}
        </scrollbox>

        {/* Activity Log Panel */}
        <scrollbox
          title={` Agent ${activeAgentView + 1} Activity  Iter #${activeAgent.iteration}  ${activeAgent.status} `}
          focused={false}
          flexGrow={1}
          stickyScroll
          stickyStart="bottom"
          borderColor={activeColor}
          style={{
            rootOptions: { backgroundColor: "#282a36", borderColor: activeColor },
            wrapperOptions: { backgroundColor: "#282a36" },
            viewportOptions: { backgroundColor: "#282a36" },
            contentOptions: { backgroundColor: "#282a36" },
            scrollbarOptions: {
              trackOptions: {
                foregroundColor: "#6272a4",
                backgroundColor: "#44475a",
              },
            },
          }}
        >
          {/* Agent switcher tabs */}
          <box paddingLeft={1} paddingTop={1} paddingBottom={1}>
            <text>
              <span fg={activeAgentView === 0 ? AGENT_COLORS[0] : "#6272a4"}>
                {activeAgentView === 0 ? "[" : " "}Agent 1 {a0Icon}{activeAgentView === 0 ? "]" : " "}
              </span>
              <span fg="#44475a">  </span>
              <span fg={activeAgentView === 1 ? AGENT_COLORS[1] : "#6272a4"}>
                {activeAgentView === 1 ? "[" : " "}Agent 2 {a1Icon}{activeAgentView === 1 ? "]" : " "}
              </span>
            </text>
          </box>

          {activeAgent.activityLog.length === 0 ? (
            <box paddingLeft={1} paddingTop={1}>
              <text fg="#6272a4">Waiting for agent to start...</text>
            </box>
          ) : (
            activeAgent.activityLog.map((entry, i) => (
              <box key={i} paddingLeft={1}>
                <text fg="#8be9fd">{entry}</text>
              </box>
            ))
          )}
        </scrollbox>
      </box>

      {/* Footer Stats */}
      <box border height={3} paddingLeft={1} backgroundColor="#1e1f2a" borderColor="#6272a4">
        <text>
          <span fg="#6272a4">Status: </span>
          <span fg={statusColor}>{overallStatus}</span>
          <span fg="#44475a">   </span>
          <span fg={AGENT_COLORS[0]}>A1: </span>
          <span fg="#f8f8f2">${a0.stats.costUSD.toFixed(3)}</span>
          <span fg="#44475a">   </span>
          <span fg={AGENT_COLORS[1]}>A2: </span>
          <span fg="#f8f8f2">${a1.stats.costUSD.toFixed(3)}</span>
          <span fg="#44475a">   </span>
          <span fg="#6272a4">Total: </span>
          <span fg="#f8f8f2">
            ${(a0.stats.costUSD + a1.stats.costUSD).toFixed(4)} USD
          </span>
          <span fg="#44475a">   </span>
          <span fg="#6272a4">Tokens: </span>
          <span fg="#f8f8f2">
            {(a0.stats.input + a1.stats.input).toLocaleString()} in +{" "}
            {(a0.stats.output + a1.stats.output).toLocaleString()} out
          </span>
        </text>
      </box>

      {/* Prompt Bar */}
      <box
        border
        height={3}
        paddingLeft={1}
        paddingRight={1}
        backgroundColor="#1e1f2a"
        borderColor={promptMsg ? promptMsg.color : "#44475a"}
        title=" Prompt "
      >
        <box flexDirection="row" flexGrow={1}>
          <text fg="#bd93f9">&gt; </text>
          <input
            key={inputKey}
            focused
            placeholder="/add <task description>"
            onSubmit={handlePromptSubmit}
            flexGrow={1}
          />
          {promptMsg && (
            <text fg={promptMsg.color}>   {promptMsg.text}</text>
          )}
        </box>
      </box>
    </box>
  );
}

// --- Entry Point ---

const args = process.argv.slice(2);

// Handle subcommands before starting the TUI
if (args[0] === "add" && args[1]) {
  const newTask = args.slice(1).join(" ");
  const content = readFileSync(tasksPath, "utf-8");
  writeFileSync(tasksPath, content.trim() + "\n[ ] " + newTask + "\n");
  console.log(`Added task: ${newTask}`);
  process.exit(0);
}

if (args[0] === "list") {
  const tasks = loadTasks();
  const completed = tasks.filter((t) => t.status === "complete").length;
  const incomplete = tasks.filter((t) => t.status === "incomplete").length;
  console.log("Tasks:\n");
  tasks.forEach((task) => {
    console.log(`  [${task.status === "complete" ? "x" : " "}] ${task.text}`);
  });
  console.log(`\nTotal: ${completed} completed, ${incomplete} incomplete`);
  process.exit(0);
}

// Start the interactive TUI
const renderer = await createCliRenderer({ exitOnCtrlC: true });
createRoot(renderer).render(<App />);
