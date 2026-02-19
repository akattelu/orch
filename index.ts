import { query } from "@anthropic-ai/claude-agent-sdk";

for await (const message of query({
  prompt:
    "Read the TASKS.md file in the repository root. Find the first task that is incomplete (marked with [ ]) and start working on it. Once each task is complete, mark it as complete in TASKS.md by changing [ ] to [x]. Continue until all tasks are done.",
  options: {
    model: "claude-haiku-4-5",
    allowedTools: ["Read", "Write", "Edit", "Bash", "Glob", "Grep"],
    permissionMode: "bypassPermissions",
  },
})) {
  if ("result" in message) {
    console.log(message.result);
  }
}
