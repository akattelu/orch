Features 
[x] Read the TASKS.md file in the repository root. Find the first task that is incomplete in the markdown and start working on it. Continue until all tasks are done.
[x] Once the task is complete, mark it as complete in the markdown file for TASKS.md
[x] Switch to haiku 4.5 for model
[x] Add a package.json script for bun build --compile to create an output binary for the agent


[ ] Only work on one task at a time, and the following agent invoked from index.ts can read the tasks file again and work on the next incomplete task
[ ] Make a subcommand for the CLI application. Starting with no arguments should start the agent. And running `bun run index.ts -- add "new task"` should add a new task to the TASKS.md queue.
[ ] Make a subcommand for listing all the tasks marked with incomplete/complete
