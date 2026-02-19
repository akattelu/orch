import { createCliRenderer } from "@opentui/core";
import { createRoot, useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useState, useEffect, useRef, useCallback } from "react";
import { query, type ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { execSync } from "child_process";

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

function getFirstIncompleteTask(): string | null {
  return loadTasks().find((t) => t.status === "incomplete")?.text ?? null;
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

// --- App Component ---

function App() {
  const [tasks, setTasks] = useState<TaskItem[]>(() => loadTasks());
  const [activityLog, setActivityLog] = useState<string[]>([]);
  const [currentTaskIdx, setCurrentTaskIdx] = useState<number>(-1);
  const [iteration, setIteration] = useState(0);
  const [stats, setStats] = useState<TokenStats>({ input: 0, output: 0, costUSD: 0 });
  const [agentStatus, setAgentStatus] = useState<"Starting" | "Running" | "Done">("Starting");
  const [promptMsg, setPromptMsg] = useState<{ text: string; color: string } | null>(null);
  const [inputKey, setInputKey] = useState(0);
  const { width, height } = useTerminalDimensions();
  const iterRef = useRef(0);
  const loopRunningRef = useRef(false);

  // Only Ctrl+C to quit — avoids conflicting with the prompt bar's text input
  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      process.exit(0);
    }
  });

  const startAgentLoop = useCallback(async () => {
    if (loopRunningRef.current) return;
    loopRunningRef.current = true;

    while (getIncompleteTaskCount() > 0) {
      iterRef.current++;
      const iterNum = iterRef.current;
      setIteration(iterNum);
      setAgentStatus("Running");
      setActivityLog([]);

      const freshTasks = loadTasks();
      const taskIdx = freshTasks.findIndex((t) => t.status === "incomplete");
      setCurrentTaskIdx(taskIdx);
      setTasks(freshTasks);

      const currentTask = getFirstIncompleteTask();

      // Create an isolated git worktree for this task
      const branchName = `task/iter-${iterNum}`;
      const worktreePath = `/tmp/orch-worktree-${iterNum}-${Date.now()}`;
      let worktreeCreated = false;

      try {
        createWorktree(branchName, worktreePath);
        worktreeCreated = true;
        process.chdir(worktreePath);
        setActivityLog((prev) => [...prev, `\u{1F333} Worktree: ${branchName}`]);
      } catch (e) {
        setActivityLog((prev) => [
          ...prev,
          `\u26A0\uFE0F Worktree failed (${e}), working in main repo`,
        ]);
      }

      // Run the agent — if worktreeCreated, cwd is now the worktree
      for await (const message of query({
        prompt:
          "Read the TASKS.md file in the repository root. Find the first task that is incomplete (marked with [ ]) and start working on it. Once the task is complete, mark it as complete in TASKS.md by changing [ ] to [x]. Work on only one task.",
        options: {
          model: "claude-sonnet-4-6",
          allowedTools: ["Read", "Write", "Edit", "Bash", "Glob", "Grep", "WebSearch", "WebFetch"],
          permissionMode: "bypassPermissions",
        },
      })) {
        if (message.type === "assistant") {
          for (const block of message.message.content) {
            if (block.type === "tool_use") {
              const input = block.input as Record<string, unknown>;
              let hint = "";
              if (typeof input.command === "string") hint = `$ ${input.command}`;
              else if (typeof input.file_path === "string")
                hint = input.file_path.replace(process.cwd() + "/", "");
              else if (typeof input.pattern === "string") hint = input.pattern;
              else if (typeof input.path === "string")
                hint = input.path.replace(process.cwd() + "/", "");
              const trimmed = hint.length > 55 ? hint.slice(0, 52) + "..." : hint;
              const entry = `\u{1F527} ${block.name}${trimmed ? ": " + trimmed : ""}`;
              setActivityLog((prev) => [...prev.slice(-200), entry]);
            }
          }
        } else if (message.type === "result") {
          const usages = Object.values(message.modelUsage) as ModelUsage[];
          setStats({
            input: usages.reduce((s, m) => s + m.inputTokens, 0),
            output: usages.reduce((s, m) => s + m.outputTokens, 0),
            costUSD: message.total_cost_usd,
          });
        }
      }

      // Restore cwd to main repo
      if (worktreeCreated) {
        process.chdir(mainRepoPath);
      }

      if (worktreeCreated) {
        // Commit the task work inside the worktree
        if (currentTask) {
          commitInWorktree(worktreePath, `Complete task: ${currentTask}`);
        }

        // Merge the worktree branch back into main
        setActivityLog((prev) => [...prev, `\u{1F500} Merging ${branchName} \u2192 main...`]);
        const merged = mergeToMain(branchName, currentTask ?? `iter-${iterNum}`);

        if (!merged) {
          // Merge failed due to conflicts — let the agent resolve them
          const conflictFiles = getConflictFiles();
          setActivityLog((prev) => [
            ...prev,
            `\u26A0\uFE0F Conflicts: ${conflictFiles.join(", ") || "see git status"}`,
            `\u{1F916} Running conflict-resolution agent...`,
          ]);

          for await (const message of query({
            prompt: `There are merge conflicts in the git repository at ${mainRepoPath}. You just completed a task and the changes conflict with what was in main. You have the most context on the intended changes.

Please:
1. Run 'git status' to see all conflicting files
2. Read each conflicting file to understand the conflict markers (<<<<<<<, =======, >>>>>>>)
3. Resolve each conflict by editing the file to keep the correct content (remove all conflict markers)
4. Stage resolved files with 'git add <file>'
5. Complete the merge with: git commit --no-edit

Conflicting files: ${conflictFiles.length > 0 ? conflictFiles.join(", ") : "run git status to find them"}`,
            options: {
              model: "claude-sonnet-4-6",
              allowedTools: ["Read", "Write", "Edit", "Bash", "Glob", "Grep"],
              permissionMode: "bypassPermissions",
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
                  const entry = `\u{1F527} ${block.name}${trimmed ? ": " + trimmed : ""}`;
                  setActivityLog((prev) => [...prev.slice(-200), entry]);
                }
              }
            }
          }
        }

        setActivityLog((prev) => [...prev, `\u2705 Merged & cleaned up`]);

        // Clean up the worktree and branch
        removeWorktree(worktreePath, branchName);
      }

      const updatedTasks = loadTasks();
      setTasks(updatedTasks);
      setCurrentTaskIdx(-1);
    }

    loopRunningRef.current = false;
    setAgentStatus("Done");
    setCurrentTaskIdx(-1);
  }, []);

  useEffect(() => {
    startAgentLoop();
  }, [startAgentLoop]);

  function handlePromptSubmit(value: string) {
    const trimmed = value.trim();
    setInputKey((k) => k + 1); // Always reset the input after submit

    if (trimmed.startsWith("/add ")) {
      const taskText = trimmed.slice(5).trim();
      if (taskText) {
        const content = readFileSync(tasksPath, "utf-8");
        writeFileSync(tasksPath, content.trim() + "\n[ ] " + taskText + "\n");
        const updated = loadTasks();
        setTasks(updated);
        setPromptMsg({ text: `\u2713 Task added: ${taskText}`, color: "#50fa7b" });
        setTimeout(() => setPromptMsg(null), 3000);
        // Restart the agent loop if it stopped (no more tasks before)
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
  const statusColor =
    agentStatus === "Done" ? "#50fa7b" : agentStatus === "Running" ? "#f1fa8c" : "#8be9fd";

  const completedCount = tasks.filter((t) => t.status === "complete").length;
  const incompleteCount = tasks.filter((t) => t.status === "incomplete").length;
  const totalCount = completedCount + incompleteCount;
  const progressPct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;
  const progressBarWidth = Math.max(4, leftPanelWidth - 16);
  const progressFilled = Math.round((progressPct / 100) * progressBarWidth);
  const progressFilledStr = "\u2588".repeat(progressFilled);
  const progressEmptyStr = "\u2591".repeat(progressBarWidth - progressFilled);

  return (
    <box flexDirection="column" width={width} height={height} backgroundColor="#282a36">
      {/* Header */}
      <box
        border
        title=" \u{1F916} ORCH "
        backgroundColor="#1e1f2a"
        height={3}
        paddingLeft={1}
        borderColor="#6272a4"
      >
        <text>
          <span fg="#bd93f9">Autonomous Task Agent</span>
          <span fg="#6272a4"> — powered by Claude Sonnet — press </span>
          <span fg="#f8f8f2">Ctrl+C</span>
          <span fg="#6272a4"> to quit</span>
        </text>
      </box>

      {/* Main content */}
      <box flexDirection="row" flexGrow={1}>
        {/* Task List Panel */}
        <scrollbox
          title={` \u{1F4CB} Tasks (${completedCount}/${totalCount}) `}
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
            const isCurrent = i === currentTaskIdx;
            const isComplete = task.status === "complete";
            const fg = isCurrent ? "#ffd700" : isComplete ? "#50fa7b" : "#6272a4";
            const icon = isCurrent ? "\u25b6" : isComplete ? "\u2713" : "\u00b7";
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
                backgroundColor={isCurrent ? "#2e303e" : "#1e1f2a"}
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
          title={` Agent Activity — Iteration #${iteration} `}
          focused={false}
          flexGrow={1}
          stickyScroll
          stickyStart="bottom"
          borderColor="#6272a4"
          style={{
            rootOptions: { backgroundColor: "#282a36", borderColor: "#6272a4" },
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
          {activityLog.length === 0 ? (
            <box paddingLeft={1} paddingTop={1}>
              <text fg="#6272a4">Waiting for agent to start...</text>
            </box>
          ) : (
            activityLog.map((entry, i) => (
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
          <span fg={statusColor}>{agentStatus}</span>
          <span fg="#44475a">  \u2502  </span>
          <span fg="#6272a4">Iter: </span>
          <span fg="#f8f8f2">#{iteration}</span>
          <span fg="#44475a">  \u2502  </span>
          <span fg="#6272a4">Tokens: </span>
          <span fg="#f8f8f2">
            {stats.input.toLocaleString()} in + {stats.output.toLocaleString()} out
          </span>
          <span fg="#44475a">  \u2502  </span>
          <span fg="#6272a4">Cost: </span>
          <span fg="#f8f8f2">${stats.costUSD.toFixed(4)} USD</span>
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
        title=" \u2328\ufe0f  Prompt "
      >
        <box flexDirection="row" flexGrow={1}>
          <text fg="#bd93f9">\u203a </text>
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
