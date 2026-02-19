/**
 * index.tsx - ORCH Lead Agent System
 *
 * Architecture:
 * - One "Lead Agent" (Claude) manages the task queue, spawns worker agents, and
 *   answers user questions.  It runs via the Claude Code Agent SDK.
 * - Worker agents are spawned as independent background processes (worker.tsx) by
 *   the Lead Agent using the Bash tool.  They write real-time status/logs to
 *   /tmp/orch-status/{taskHash}.json.
 * - The TUI polls those status files and shows the lead agent's conversation
 *   alongside live worker logs.
 * - The prompt bar lets the user send messages directly to the lead agent at any
 *   time – even while workers are running.
 */

import { createCliRenderer } from "@opentui/core";
import { createRoot, useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useState, useEffect, useRef, useCallback } from "react";
import { query, type ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from "fs";
import { join } from "path";
import { createHash } from "crypto";

const mainRepoPath = process.cwd();
const tasksPath = join(mainRepoPath, "TASKS.md");
const WORKER_SCRIPT = join(mainRepoPath, "worker.tsx");
const STATUS_DIR = "/tmp/orch-status";

// --- Types ---

interface TaskItem {
  status: "complete" | "incomplete";
  text: string;
}

/** A message in the lead agent conversation */
interface LeadMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  timestamp: number;
}

/** Live status of a worker (read from status files) */
interface WorkerInfo {
  task: string;
  taskHash: string;
  status: "running" | "complete" | "error";
  log: string[];
  stats: { input: number; output: number; costUSD: number };
  branchName: string;
  pid: number;
  startTime: number;
  endTime?: number;
  error?: string;
}

// --- Task helpers ---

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

function addTaskToFile(taskText: string): void {
  const content = readFileSync(tasksPath, "utf-8");
  writeFileSync(tasksPath, content.trim() + "\n[ ] " + taskText + "\n");
}

// --- Worker status helpers ---

function readWorkerStatuses(): WorkerInfo[] {
  try {
    mkdirSync(STATUS_DIR, { recursive: true });
    const files = readdirSync(STATUS_DIR).filter((f) => f.endsWith(".json"));
    return files
      .map((f) => {
        try {
          return JSON.parse(readFileSync(join(STATUS_DIR, f), "utf-8")) as WorkerInfo;
        } catch {
          return null;
        }
      })
      .filter((w): w is WorkerInfo => w !== null);
  } catch {
    return [];
  }
}

// --- Lead agent prompt builder ---

function buildLeadAgentPrompt(
  conversationHistory: LeadMessage[],
  currentTasks: TaskItem[],
  workers: WorkerInfo[]
): string {
  const taskListText = currentTasks
    .map((t) => `[${t.status === "complete" ? "x" : " "}] ${t.text}`)
    .join("\n");

  const runningWorkers = workers.filter((w) => w.status === "running");
  const workerStatusText =
    workers.length > 0
      ? workers
          .map(
            (w) =>
              `  [${w.status}] "${w.task}" (pid:${w.pid}, hash:${w.taskHash})`
          )
          .join("\n")
      : "  (no workers)";

  const conversationText = conversationHistory
    .filter((m) => m.role !== "tool") // hide tool-use lines from history
    .map((m) => (m.role === "user" ? `User: ${m.content}` : `You: ${m.content}`))
    .join("\n\n");

  return `You are the Lead Orchestration Agent for ORCH.  Your job is to manage a task queue and spawn worker agents that execute the tasks.

━━━ CURRENT TASKS (${tasksPath}) ━━━
${taskListText || "(empty)"}

━━━ ACTIVE WORKERS ━━━
${workerStatusText}

━━━ TOOLS (use Bash) ━━━
• Read task queue:
    cat ${tasksPath}

• Add a task:
    echo "" >> ${tasksPath} && echo "[ ] TASK DESCRIPTION" >> ${tasksPath}

• Spawn a worker for a task (runs in background, writes status to ${STATUS_DIR}/):
    cd "${mainRepoPath}" && nohup bun run "${WORKER_SCRIPT}" "EXACT TASK TEXT" > /dev/null 2>&1 &

• Check worker status:
    ls ${STATUS_DIR}/ && cat ${STATUS_DIR}/*.json 2>/dev/null || echo "no status files"

• Wait briefly before re-checking:
    sleep 2

━━━ INSTRUCTIONS ━━━
1. Scan the task list for INCOMPLETE tasks that do NOT have a running worker.
2. Spawn a worker for each such task using the exact command above.
   - Use the EXACT task text from TASKS.md (copy-paste it).
   - Do NOT spawn duplicate workers for tasks already in the workers list.
3. After spawning, briefly confirm what you did.
4. If ALL incomplete tasks have running workers (or there are no incomplete tasks),
   say: "All tasks are being handled. Waiting for more tasks or your instructions."
5. If the user asks a question, answer it helpfully, then check tasks again.
6. Always use ABSOLUTE paths (main repo: ${mainRepoPath}).

━━━ CONVERSATION HISTORY ━━━
${conversationText || "(start of conversation)"}

Now please check the task list and spawn workers for any unhandled incomplete tasks.
If asked a specific question by the user, answer it first, then do the above.`;
}

// --- App Component ---

function App() {
  const [tasks, setTasks] = useState<TaskItem[]>(() => loadTasks());
  const [workers, setWorkers] = useState<WorkerInfo[]>([]);
  const [leadMessages, setLeadMessages] = useState<LeadMessage[]>([]);
  const [leadStatus, setLeadStatus] = useState<"idle" | "thinking">("idle");
  const [viewMode, setViewMode] = useState<"lead" | "workers">("lead");
  const [activeWorkerIdx, setActiveWorkerIdx] = useState(0);
  const [promptMsg, setPromptMsg] = useState<{ text: string; color: string } | null>(null);
  const [inputKey, setInputKey] = useState(0);
  const [totalCostUSD, setTotalCostUSD] = useState(0);

  const { width, height } = useTerminalDimensions();
  const leadRunningRef = useRef(false);
  const pendingUserMessageRef = useRef<string | null>(null);
  // Keep a ref to the current lead messages so async callbacks can read latest value
  const leadMessagesRef = useRef<LeadMessage[]>([]);
  // Track worker hashes that were "running" last time we ran the lead agent
  const prevRunningTaskHashesRef = useRef<Set<string>>(new Set());

  // Keep refs in sync
  useEffect(() => {
    leadMessagesRef.current = leadMessages;
  }, [leadMessages]);

  // --- Keyboard ---
  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      process.exit(0);
    }
    if (key.name === "left") {
      if (viewMode === "workers") {
        if (activeWorkerIdx === 0) {
          setViewMode("lead");
        } else {
          setActiveWorkerIdx((v) => v - 1);
        }
      }
    }
    if (key.name === "right") {
      if (viewMode === "lead") {
        if (workers.length > 0) {
          setViewMode("workers");
          setActiveWorkerIdx(0);
        }
      } else {
        setActiveWorkerIdx((v) => Math.min(workers.length - 1, v + 1));
      }
    }
  });

  // --- Worker status polling ---
  useEffect(() => {
    const poll = () => {
      const statuses = readWorkerStatuses();
      setWorkers(statuses);
      setTasks(loadTasks());
    };
    const interval = setInterval(poll, 1000);
    poll();
    return () => clearInterval(interval);
  }, []);

  // --- Lead agent runner ---

  const runLeadAgent = useCallback(
    async (userMessage?: string) => {
      if (leadRunningRef.current) {
        // Queue the message and let the running instance finish
        if (userMessage) {
          pendingUserMessageRef.current = userMessage;
        }
        return;
      }
      leadRunningRef.current = true;
      setLeadStatus("thinking");

      // Build updated message list
      const currentMessages = [...leadMessagesRef.current];
      if (userMessage) {
        const msg: LeadMessage = { role: "user", content: userMessage, timestamp: Date.now() };
        currentMessages.push(msg);
        setLeadMessages([...currentMessages]);
        leadMessagesRef.current = [...currentMessages];
      }

      const currentTasks = loadTasks();
      const currentWorkers = readWorkerStatuses();

      const prompt = buildLeadAgentPrompt(currentMessages, currentTasks, currentWorkers);

      // Ensure any currently-running workers are tracked for completion detection
      for (const w of currentWorkers.filter((w) => w.status === "running")) {
        prevRunningTaskHashesRef.current.add(w.taskHash);
      }

      let assistantBuffer = "";

      try {
        for await (const message of query({
          prompt,
          options: {
            model: "claude-sonnet-4-6",
            allowedTools: ["Read", "Write", "Edit", "Bash"],
            permissionMode: "bypassPermissions",
          },
        })) {
          if (message.type === "assistant") {
            for (const block of message.message.content) {
              if (block.type === "text" && block.text.trim()) {
                assistantBuffer += (assistantBuffer ? "\n" : "") + block.text;
                // Update the last assistant message in real-time
                setLeadMessages((prev) => {
                  const last = prev[prev.length - 1];
                  if (last && last.role === "assistant") {
                    return [
                      ...prev.slice(0, -1),
                      { ...last, content: assistantBuffer },
                    ];
                  }
                  return [
                    ...prev,
                    { role: "assistant", content: assistantBuffer, timestamp: Date.now() },
                  ];
                });
              } else if (block.type === "tool_use") {
                const input = block.input as Record<string, unknown>;
                let hint = "";
                if (typeof input.command === "string")
                  hint = `$ ${input.command.slice(0, 80)}`;
                const toolMsg: LeadMessage = {
                  role: "tool",
                  content: `🔧 ${block.name}${hint ? ": " + hint : ""}`,
                  timestamp: Date.now(),
                };
                setLeadMessages((prev) => [...prev, toolMsg]);
              }
            }
          } else if (message.type === "result") {
            const usages = Object.values(message.modelUsage) as ModelUsage[];
            const cost = message.total_cost_usd;
            setTotalCostUSD((prev) => prev + cost);
          }
        }
      } catch (e) {
        const errMsg: LeadMessage = {
          role: "assistant",
          content: `❌ Lead agent error: ${e}`,
          timestamp: Date.now(),
        };
        setLeadMessages((prev) => [...prev, errMsg]);
      }

      // Persist final assistant message to ref
      setLeadMessages((prev) => {
        leadMessagesRef.current = prev;
        return prev;
      });

      leadRunningRef.current = false;
      setLeadStatus("idle");
      setTasks(loadTasks());

      // Process any pending user message
      const pending = pendingUserMessageRef.current;
      if (pending) {
        pendingUserMessageRef.current = null;
        setTimeout(() => runLeadAgent(pending), 100);
      }
    },
    [] // no deps – uses refs for current state
  );

  // --- Worker completion trigger ---
  // Track all running workers. When one transitions to complete/error,
  // notify the lead agent so it can pick up more tasks.
  useEffect(() => {
    const prevHashes = prevRunningTaskHashesRef.current;

    // Add any newly-seen running workers to our tracking set
    for (const w of workers.filter((w) => w.status === "running")) {
      prevHashes.add(w.taskHash);
    }

    // Find workers that were previously running and are now done
    const nowComplete = workers.filter(
      (w) => (w.status === "complete" || w.status === "error") && prevHashes.has(w.taskHash)
    );

    if (nowComplete.length > 0) {
      // Remove completed workers from tracking
      for (const w of nowComplete) {
        prevHashes.delete(w.taskHash);
      }
      if (!leadRunningRef.current) {
        const taskSummary = nowComplete.map((w) => `"${w.task}"`).join(", ");
        runLeadAgent(`Worker completed: ${taskSummary}. Please check if more tasks need workers.`);
      }
    }
  }, [workers, runLeadAgent]);

  // --- Initial lead agent trigger ---
  useEffect(() => {
    runLeadAgent(
      "You are starting up. Please check the task queue and spawn workers for any incomplete tasks."
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- Prompt handler ---
  function handlePromptSubmit(value: string) {
    const trimmed = value.trim();
    setInputKey((k) => k + 1);

    if (!trimmed) return;

    if (trimmed.startsWith("/add ")) {
      const taskText = trimmed.slice(5).trim();
      if (taskText) {
        addTaskToFile(taskText);
        setTasks(loadTasks());
        setPromptMsg({ text: `+ Task added: ${taskText}`, color: "#50fa7b" });
        setTimeout(() => setPromptMsg(null), 3000);
        // Notify lead agent about the new task
        runLeadAgent(`New task added: "${taskText}". Please spawn a worker for it.`);
      } else {
        setPromptMsg({ text: "Usage: /add <task description>", color: "#f1fa8c" });
        setTimeout(() => setPromptMsg(null), 3000);
      }
    } else {
      // Send to lead agent as a direct user message
      runLeadAgent(trimmed);
      setPromptMsg({ text: "Sent to lead agent", color: "#bd93f9" });
      setTimeout(() => setPromptMsg(null), 2000);
    }
  }

  // --- Layout calculations ---
  const leftPanelWidth = Math.max(28, Math.floor(width * 0.36));
  const completedCount = tasks.filter((t) => t.status === "complete").length;
  const incompleteCount = tasks.filter((t) => t.status === "incomplete").length;
  const totalCount = completedCount + incompleteCount;
  const progressPct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;
  const progressBarWidth = Math.max(4, leftPanelWidth - 16);
  const progressFilled = Math.round((progressPct / 100) * progressBarWidth);
  const progressFilledStr = "#".repeat(progressFilled);
  const progressEmptyStr = "-".repeat(progressBarWidth - progressFilled);

  const runningWorkers = workers.filter((w) => w.status === "running");
  const completedWorkers = workers.filter((w) => w.status === "complete");
  const statusColor =
    leadStatus === "thinking"
      ? "#f1fa8c"
      : runningWorkers.length > 0
      ? "#50fa7b"
      : "#6272a4";

  const activeWorker = workers[activeWorkerIdx];

  // Lead messages to display (filter out internal tool lines from the visible chat)
  const visibleLeadMessages = leadMessages.filter((m) => m.role !== "tool");
  const toolMessages = leadMessages.filter((m) => m.role === "tool");

  return (
    <box flexDirection="column" width={width} height={height} backgroundColor="#282a36">
      {/* Header */}
      <box
        border
        title=" ORCH Lead Agent "
        backgroundColor="#1e1f2a"
        height={3}
        paddingLeft={1}
        borderColor="#6272a4"
      >
        <text>
          <span fg="#bd93f9">Lead Agent Orchestration</span>
          <span fg="#6272a4"> — </span>
          <span fg="#f8f8f2">left/right</span>
          <span fg="#6272a4"> switch view — </span>
          <span fg="#f8f8f2">Ctrl+C</span>
          <span fg="#6272a4"> to quit — type to talk to lead agent</span>
        </text>
      </box>

      {/* Main content */}
      <box flexDirection="row" flexGrow={1}>
        {/* Task List Panel (left) */}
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
            const hash = createHash("sha1").update(task.text).digest("hex").slice(0, 8);
            const worker = workers.find((w) => w.taskHash === hash);
            const isBusy = worker?.status === "running";
            const isComplete = task.status === "complete";

            const fg = isBusy
              ? "#8be9fd"
              : isComplete
              ? "#50fa7b"
              : "#6272a4";
            const icon = isBusy ? ">" : isComplete ? "x" : ".";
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

        {/* Right Panel: Lead Agent Chat or Worker Logs */}
        {viewMode === "lead" ? (
          <scrollbox
            title={` Lead Agent  ${leadStatus === "thinking" ? "Thinking..." : "Idle — type to chat"}  [${runningWorkers.length} workers running] `}
            focused={false}
            flexGrow={1}
            stickyScroll
            stickyStart="bottom"
            borderColor="#bd93f9"
            style={{
              rootOptions: { backgroundColor: "#282a36", borderColor: "#bd93f9" },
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
            {/* View mode tabs */}
            <box paddingLeft={1} paddingTop={1} paddingBottom={1}>
              <text>
                <span fg="#bd93f9">[Lead Agent]</span>
                <span fg="#44475a">  </span>
                <span fg="#6272a4">
                  {workers.length > 0
                    ? `Workers (${workers.length}) →`
                    : "No workers yet"}
                </span>
              </text>
            </box>

            {/* Tool activity log (compact) */}
            {toolMessages.slice(-5).map((m, i) => (
              <box key={`tool-${i}`} paddingLeft={1}>
                <text fg="#44475a">{m.content}</text>
              </box>
            ))}

            {/* Conversation messages */}
            {visibleLeadMessages.length === 0 ? (
              <box paddingLeft={1} paddingTop={1}>
                <text fg="#6272a4">Lead agent starting...</text>
              </box>
            ) : (
              visibleLeadMessages.map((m, i) => (
                <box key={i} paddingLeft={1} paddingTop={1} paddingBottom={1}>
                  {m.role === "user" ? (
                    <text>
                      <span fg="#ff79c6">You: </span>
                      <span fg="#f8f8f2">{m.content}</span>
                    </text>
                  ) : (
                    <text>
                      <span fg="#8be9fd">Lead: </span>
                      <span fg="#f8f8f2">{m.content}</span>
                    </text>
                  )}
                </box>
              ))
            )}
          </scrollbox>
        ) : (
          <scrollbox
            title={
              activeWorker
                ? ` Worker: ${activeWorker.task.slice(0, 40)}  [${activeWorker.status}] `
                : " Workers "
            }
            focused={false}
            flexGrow={1}
            stickyScroll
            stickyStart="bottom"
            borderColor="#8be9fd"
            style={{
              rootOptions: { backgroundColor: "#282a36", borderColor: "#8be9fd" },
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
            {/* Worker tabs */}
            <box paddingLeft={1} paddingTop={1} paddingBottom={1}>
              <text>
                <span fg="#6272a4">← Lead Agent  </span>
                {workers.map((w, i) => (
                  <span key={i} fg={i === activeWorkerIdx ? "#8be9fd" : "#6272a4"}>
                    {i === activeWorkerIdx ? "[" : " "}
                    W{i + 1} {w.status === "complete" ? "x" : w.status === "error" ? "!" : ">"}
                    {i === activeWorkerIdx ? "]" : " "}
                    {"  "}
                  </span>
                ))}
              </text>
            </box>

            {activeWorker ? (
              <>
                <box paddingLeft={1} paddingBottom={1}>
                  <text fg="#6272a4">
                    Task: {activeWorker.task} | hash:{activeWorker.taskHash} | pid:{activeWorker.pid}
                  </text>
                </box>
                {activeWorker.log.length === 0 ? (
                  <box paddingLeft={1}>
                    <text fg="#6272a4">Waiting for worker output...</text>
                  </box>
                ) : (
                  activeWorker.log.map((entry, i) => (
                    <box key={i} paddingLeft={1}>
                      <text fg="#8be9fd">{entry}</text>
                    </box>
                  ))
                )}
              </>
            ) : (
              <box paddingLeft={1} paddingTop={1}>
                <text fg="#6272a4">No workers yet. Add tasks and the lead agent will spawn workers.</text>
              </box>
            )}
          </scrollbox>
        )}
      </box>

      {/* Footer Stats */}
      <box border height={3} paddingLeft={1} backgroundColor="#1e1f2a" borderColor="#6272a4">
        <text>
          <span fg="#6272a4">Lead: </span>
          <span fg={statusColor}>{leadStatus === "thinking" ? "Thinking" : "Idle"}</span>
          <span fg="#44475a">   </span>
          <span fg="#8be9fd">Workers: </span>
          <span fg="#f8f8f2">{runningWorkers.length} running</span>
          <span fg="#44475a">, </span>
          <span fg="#50fa7b">{completedWorkers.length} done</span>
          <span fg="#44475a">   </span>
          <span fg="#6272a4">Cost: </span>
          <span fg="#f8f8f2">${totalCostUSD.toFixed(4)} USD</span>
          <span fg="#44475a">   </span>
          <span fg="#6272a4">Tasks: </span>
          <span fg="#f8f8f2">{completedCount}/{totalCount}</span>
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
        title=" Chat with Lead Agent "
      >
        <box flexDirection="row" flexGrow={1}>
          <text fg="#bd93f9">&gt; </text>
          <input
            key={inputKey}
            focused
            placeholder="Message lead agent, or /add <task>"
            onSubmit={handlePromptSubmit}
            flexGrow={1}
          />
          {promptMsg && <text fg={promptMsg.color}>   {promptMsg.text}</text>}
        </box>
      </box>
    </box>
  );
}

// --- Entry Point ---

const args = process.argv.slice(2);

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

// Start the interactive TUI with Lead Agent
const renderer = await createCliRenderer({ exitOnCtrlC: true });
createRoot(renderer).render(<App />);
