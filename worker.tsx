/**
 * worker.tsx - Standalone Worker Agent
 *
 * Spawned by the Lead Agent to work on a single task.
 * Usage: bun run worker.tsx "task description"
 *
 * Writes status to /tmp/orch-status/{taskHash}.json
 * Uses a file-based merge lock (/tmp/orch-merge-lock) for cross-process coordination.
 */

import { query, type ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "fs";
import { join } from "path";
import { execSync } from "child_process";
import { createHash } from "crypto";

const mainRepoPath = process.cwd();
const STATUS_DIR = "/tmp/orch-status";
const MERGE_LOCK_DIR = "/tmp/orch-merge-lock";

// Task text comes from CLI args
const taskText = process.argv.slice(2).join(" ").trim();

if (!taskText) {
  console.error("Usage: bun run worker.tsx <task description>");
  process.exit(1);
}

const taskHash = createHash("sha1").update(taskText).digest("hex").slice(0, 8);
const statusPath = join(STATUS_DIR, `${taskHash}.json`);

// --- Status file interface ---

export interface WorkerStatus {
  task: string;
  taskHash: string;
  status: "running" | "complete" | "error";
  log: string[];
  stats: { input: number; output: number; costUSD: number };
  branchName: string;
  worktreePath: string;
  pid: number;
  startTime: number;
  endTime?: number;
  error?: string;
}

let statusData: WorkerStatus = {
  task: taskText,
  taskHash,
  status: "running",
  log: [],
  stats: { input: 0, output: 0, costUSD: 0 },
  branchName: "",
  worktreePath: "",
  pid: process.pid,
  startTime: Date.now(),
};

function saveStatus() {
  mkdirSync(STATUS_DIR, { recursive: true });
  writeFileSync(statusPath, JSON.stringify(statusData, null, 2));
}

function appendLog(entry: string) {
  statusData.log = [...statusData.log.slice(-200), entry];
  saveStatus();
}

// --- Git helpers (duplicated from index.tsx for standalone use) ---

function taskToBranchName(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  const hash = createHash("sha1").update(text).digest("hex").slice(0, 8);
  return `task/${slug}-${hash}`;
}

function findExistingWorktree(branchName: string): string | null {
  try {
    const output = execSync("git worktree list --porcelain", {
      cwd: mainRepoPath,
      stdio: "pipe",
    }).toString();
    const entries = output.trim().split(/\n\n+/);
    for (const entry of entries) {
      const lines = entry.trim().split("\n");
      const worktreeLine = lines.find((l) => l.startsWith("worktree "));
      const branchLine = lines.find((l) => l.startsWith("branch "));
      if (worktreeLine && branchLine) {
        const worktreePath = worktreeLine.slice("worktree ".length);
        const branch = branchLine.slice("branch refs/heads/".length);
        if (branch === branchName) return worktreePath;
      }
    }
  } catch {}
  return null;
}

function getOrCreateWorktree(branchName: string): { path: string; resumed: boolean } {
  const existing = findExistingWorktree(branchName);
  if (existing) return { path: existing, resumed: true };

  const worktreePath = `/tmp/orch-worktree-${Date.now()}`;
  try {
    execSync(`git worktree add -b "${branchName}" "${worktreePath}"`, {
      cwd: mainRepoPath,
      stdio: "pipe",
    });
  } catch {
    execSync(`git worktree add "${worktreePath}" "${branchName}"`, {
      cwd: mainRepoPath,
      stdio: "pipe",
    });
  }
  return { path: worktreePath, resumed: false };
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
  } catch {}
  try {
    execSync(`git branch -D "${branchName}"`, { cwd: mainRepoPath, stdio: "pipe" });
  } catch {}
}

// --- File-based merge lock (cross-process safe) ---

async function acquireMergeLock(): Promise<void> {
  while (true) {
    try {
      mkdirSync(MERGE_LOCK_DIR, { recursive: false });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

function releaseMergeLock(): void {
  try {
    execSync(`rm -rf "${MERGE_LOCK_DIR}"`);
  } catch {}
}

// --- Main ---

async function main() {
  saveStatus();

  const branchName = taskToBranchName(taskText);
  statusData.branchName = branchName;
  saveStatus();

  let worktreePath = "";
  try {
    const wt = getOrCreateWorktree(branchName);
    worktreePath = wt.path;
    statusData.worktreePath = worktreePath;
    appendLog(wt.resumed ? `🔄 Resuming: ${branchName}` : `🌳 Worktree: ${branchName}`);
  } catch (e) {
    statusData.status = "error";
    statusData.error = `Worktree failed: ${e}`;
    saveStatus();
    process.exit(1);
  }

  // Run the Claude agent for this task
  try {
    for await (const message of query({
      prompt: `You are a Worker Agent. You are working in a git worktree at: ${worktreePath}
The main repository is at: ${mainRepoPath}

Your assigned task is: "${taskText}"

Instructions:
1. All file operations MUST use absolute paths under ${worktreePath}/
2. Read tasks at ${worktreePath}/TASKS.md
3. Work on ONLY the single task: "${taskText}"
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
            appendLog(`🔧 ${block.name}${trimmed ? ": " + trimmed : ""}`);
          }
        }
      } else if (message.type === "result") {
        const usages = Object.values(message.modelUsage) as ModelUsage[];
        statusData.stats = {
          input: usages.reduce((s, m) => s + m.inputTokens, 0),
          output: usages.reduce((s, m) => s + m.outputTokens, 0),
          costUSD: message.total_cost_usd,
        };
        saveStatus();
      }
    }
  } catch (e) {
    appendLog(`❌ Agent error: ${e}`);
  }

  // Commit changes in the worktree
  appendLog(`💾 Committing changes...`);
  commitInWorktree(worktreePath, `Complete: ${taskText}`);

  // Acquire merge lock (serializes merges across all worker processes)
  appendLog(`🔒 Acquiring merge lock...`);
  await acquireMergeLock();
  try {
    appendLog(`🔀 Merging ${branchName} -> main...`);
    const merged = mergeToMain(branchName, taskText);

    if (!merged) {
      const conflictFiles = getConflictFiles();
      appendLog(`⚠️ Conflicts: ${conflictFiles.join(", ") || "see git status"}`);
      appendLog(`🤖 Running conflict-resolution agent...`);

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
        },
      })) {
        if (message.type === "assistant") {
          for (const block of message.message.content) {
            if (block.type === "tool_use") {
              const input = block.input as Record<string, unknown>;
              const hint = typeof input.command === "string" ? `$ ${input.command}` : "";
              appendLog(`🔧 ${block.name}${hint ? ": " + hint.slice(0, 50) : ""}`);
            }
          }
        }
      }
    }

    appendLog(`✅ Merged & cleaned up`);
  } finally {
    releaseMergeLock();
  }

  removeWorktree(worktreePath, branchName);

  statusData.status = "complete";
  statusData.endTime = Date.now();
  saveStatus();
  process.exit(0);
}

main().catch((e) => {
  appendLog(`❌ Fatal error: ${e}`);
  statusData.status = "error";
  statusData.error = String(e);
  statusData.endTime = Date.now();
  saveStatus();
  process.exit(1);
});
