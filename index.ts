import { query, type ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { execSync } from "child_process";

const args = process.argv.slice(2);
const tasksPath = join(process.cwd(), "TASKS.md");

// Helper function to get the first incomplete task description
function getFirstIncompleteTask(): string | null {
  try {
    const tasksContent = readFileSync(tasksPath, "utf-8");
    const lines = tasksContent.split("\n");
    for (const line of lines) {
      const match = line.match(/^\[ \]\s(.+)$/);
      if (match) {
        return match[1];
      }
    }
    return null;
  } catch {
    return null;
  }
}

// Helper function to stage and commit changes after a task is complete
function gitCommitTask(taskDescription: string): void {
  try {
    execSync("git add -A", { stdio: "inherit" });
    const commitMessage = `Complete task: ${taskDescription}`;
    execSync(`git commit -m ${JSON.stringify(commitMessage)}`, { stdio: "inherit" });
    console.log(`\n✓ Changes committed: "${commitMessage}"\n`);
  } catch (err) {
    console.warn("\nWarning: git commit failed (possibly no changes to commit).\n");
  }
}

// Helper function to count incomplete tasks
function getIncompleteTaskCount(): number {
  try {
    const tasksContent = readFileSync(tasksPath, "utf-8");
    const lines = tasksContent.split("\n");
    let incompleteCount = 0;
    for (const line of lines) {
      const match = line.match(/^\[(.)\]\s(.+)$/);
      if (match && match[1] === " ") {
        incompleteCount++;
      }
    }
    return incompleteCount;
  } catch {
    return 0;
  }
}

// Handle 'add' subcommand
if (args[0] === "add" && args[1]) {
  const newTask = args.slice(1).join(" ");
  const tasksContent = readFileSync(tasksPath, "utf-8");
  const updatedContent = tasksContent.trim() + "\n[ ] " + newTask + "\n";
  writeFileSync(tasksPath, updatedContent);
  console.log(`Added task: ${newTask}`);
  process.exit(0);
}

// Handle 'list' subcommand
if (args[0] === "list") {
  const tasksContent = readFileSync(tasksPath, "utf-8");
  const lines = tasksContent.split("\n");

  let completed = 0;
  let incomplete = 0;
  const tasks: { status: string; text: string }[] = [];

  for (const line of lines) {
    const match = line.match(/^\[(.)\]\s(.+)$/);
    if (match) {
      const [, status, text] = match;
      const isComplete = status === "x";
      if (isComplete) {
        completed++;
      } else {
        incomplete++;
      }
      tasks.push({ status: isComplete ? "✓" : " ", text });
    }
  }

  console.log("Tasks:\n");
  tasks.forEach((task, index) => {
    console.log(`  [${task.status}] ${task.text}`);
  });
  console.log(`\nTotal: ${completed} completed, ${incomplete} incomplete`);
  process.exit(0);
}

// Print a splash screen with introductory text
function printSplashScreen(): void {
  const RESET = "\x1b[0m";
  const BOLD = "\x1b[1m";
  const BRIGHT_CYAN = "\x1b[96m";
  const BRIGHT_YELLOW = "\x1b[93m";
  const BRIGHT_WHITE = "\x1b[97m";
  const CYAN = "\x1b[36m";

  const W = 60;
  const line = "═".repeat(W);

  function stripAnsi(str: string): string {
    return str.replace(/\x1b\[[0-9;]*m/g, "");
  }

  function padRow(coloredContent: string): string {
    const visibleLen = stripAnsi(coloredContent).length;
    const padding = " ".repeat(Math.max(0, W - visibleLen));
    return `${BRIGHT_CYAN}║${RESET}${coloredContent}${padding}${BRIGHT_CYAN}║${RESET}`;
  }

  const L = BRIGHT_YELLOW + BOLD;

  console.log(`
${BRIGHT_CYAN}╔${line}╗${RESET}
${padRow(`${L}  ██████╗ ██████╗  ██████╗██╗  ██╗${RESET}`)}
${padRow(`${L}  ██╔═══██╗██╔══██╗██╔════╝██║  ██║${RESET}`)}
${padRow(`${L}  ██║   ██║██████╔╝██║     ███████║${RESET}`)}
${padRow(`${L}  ██║   ██║██╔══██╗██║     ██╔══██║${RESET}`)}
${padRow(`${L}  ╚██████╔╝██║  ██║╚██████╗██║  ██║${RESET}`)}
${padRow(`${L}   ╚═════╝ ╚═╝  ╚═╝ ╚═════╝╚═╝  ╚═╝${RESET}`)}
${padRow("")}
${padRow(`${BRIGHT_WHITE}  Autonomous Task Agent — powered by Claude${RESET}`)}
${padRow("")}
${padRow(`${CYAN}  Reads TASKS.md, completes each task in order,${RESET}`)}
${padRow(`${CYAN}  commits changes, and loops until all done.${RESET}`)}
${padRow("")}
${padRow(`${BRIGHT_WHITE}  Usage:${RESET}`)}
${padRow(`${CYAN}    bun run index.ts              Run the agent${RESET}`)}
${padRow(`${CYAN}    bun run index.ts add <task>   Add a new task${RESET}`)}
${padRow(`${CYAN}    bun run index.ts list         List all tasks${RESET}`)}
${padRow("")}
${BRIGHT_CYAN}╚${line}╝${RESET}
`);
}

// Default: run the agent with a loop until all tasks are complete
async function runAgentLoop() {
  printSplashScreen();
  let iteration = 0;

  while (getIncompleteTaskCount() > 0) {
    iteration++;
    const incompleteCount = getIncompleteTaskCount();
    
    console.log(`\n${"=".repeat(60)}`);
    console.log(`Agent Iteration #${iteration}`);
    console.log(`Incomplete tasks remaining: ${incompleteCount}`);
    console.log(`${"=".repeat(60)}\n`);

    // Capture the current first incomplete task before running the agent
    const currentTask = getFirstIncompleteTask();

    // Track usage from result message
    let iterationTokens = { input: 0, output: 0, costUSD: 0 };

    // Run the agent for one task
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
        // Print a brief message for each tool call
        for (const block of message.message.content) {
          if (block.type === "tool_use") {
            const input = block.input as Record<string, unknown>;
            let hint = "";
            if (typeof input.command === "string") {
              hint = `$ ${input.command}`;
            } else if (typeof input.file_path === "string") {
              hint = input.file_path.replace(process.cwd() + "/", "");
            } else if (typeof input.pattern === "string") {
              hint = input.pattern;
            } else if (typeof input.path === "string") {
              hint = input.path.replace(process.cwd() + "/", "");
            }
            const trimmed = hint.length > 60 ? hint.slice(0, 57) + "..." : hint;
            console.log(`  🔧 ${block.name}${trimmed ? ": " + trimmed : ""}`);
          }
        }
      } else if (message.type === "result") {
        // Capture token usage and cost from the result message
        const modelUsageEntries = Object.values(message.modelUsage) as ModelUsage[];
        iterationTokens.input = modelUsageEntries.reduce((sum, m) => sum + m.inputTokens, 0);
        iterationTokens.output = modelUsageEntries.reduce((sum, m) => sum + m.outputTokens, 0);
        iterationTokens.costUSD = message.total_cost_usd;

        if (message.subtype === "success") {
          console.log(message.result);
        }
      }
    }

    // Print token usage summary for this iteration
    const totalTokens = iterationTokens.input + iterationTokens.output;
    console.log(`\n📊 Tokens used: ${iterationTokens.input.toLocaleString()} input + ${iterationTokens.output.toLocaleString()} output = ${totalTokens.toLocaleString()} total`);
    console.log(`💰 Approx cost: $${iterationTokens.costUSD.toFixed(4)} USD`);
    
    // Stage and commit changes for the completed task
    if (currentTask) {
      gitCommitTask(currentTask);
    }

    console.log(`\nIteration #${iteration} completed.\n`);
  }
  
  console.log(`\n${"=".repeat(60)}`);
  console.log("✓ All tasks completed!");
  console.log(`${"=".repeat(60)}\n`);
}

runAgentLoop().catch(console.error);
