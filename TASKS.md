Features 
[x] Read the TASKS.md file in the repository root. Find the first task that is incomplete in the markdown and start working on it. Continue until all tasks are done.
[x] Once the task is complete, mark it as complete in the markdown file for TASKS.md
[x] Switch to haiku 4.5 for model
[x] Add a package.json script for bun build --compile to create an output binary for the agent


[x] Only work on one task at a time, and the following agent invoked from index.ts can read the tasks file again and work on the next incomplete task
[x] Make a subcommand for the CLI application. Starting with no arguments should start the agent. And running `bun run index.ts -- add "new task"` should add a new task to the TASKS.md queue.
[x] Make a subcommand for listing all the tasks marked with incomplete/complete
[x] Add a loop into the agent where each agent will only work on one task at a time, and then the loop keeps running until all tasks are complete
[x] Switch the model to sonnet 4.6
[x] Print out some output so we can see what the model is currently doing like its train of thought
[x] after each task is complete, the agent should stage and commit the changes with git
[x] make a 'splash screen' that shows a small introductory text when the agent starts
[x] print a message whenever the agent does a tool call with a tiny amount of information on what the tool call is
[x] At the end of each agent task iteration print out the number of tokens used (and approx cost)
[x] Add some color to the splash art
[x] Enable access to the WebSearch tool for the agents
[x] Enable access to the WebFetch tool for the agents
[x] Lets add support for making this interactive with OpenTUI and react. here are some docs: https://raw.githubusercontent.com/anomalyco/opentui/refs/heads/main/packages/react/README.md https://raw.githubusercontent.com/anomalyco/opentui/refs/heads/main/README.md
[x] Format the task list in a nicer way in the TUI
[x] Add a prompt bar at the bottom where a user watching the agents can add a task with /add
[x] Make it so that each agent loop will start its own worktree to keep the changes isolated. Then have the agent merge the change to main once its done with its own task. The agent might run into merge conflicts when doing this, so it should fix those conflicts because it has the most context on the changes.
[x] Make it so that there are 2 concurrent agents working on the task queue at a given time. Each of these will work on their own worktree and merge changes to local main. This should still continue until there are no tasks left. in The TUI the user can use left/right arrows to switch between the output for each agent and view them
[x] there are a bunch of characters in the TUI like \u2502, can you remove them because i dont think theyre rendering or coloring correctly
[x] generate a unique name for each worktree branch, and if the agent is resuming a task make sure it uses the exsiting worktree for that
[x] Fix these extraneous characters showing in "🤖 ORCH" or "⌨️  Prompt"
[x] Add MCP support to the agents and make it so that they can use this tool specifically for ht mcp { "mcpServers": { "ht-mcp": { "command": "ht-mcp", "args": ["--debug"] } } }
[ ] Right now if i have 0 incomplete tasks then add 2 tasks in the TUI, the 2nd agent doesn't do anything. fix this bug, so that the agent can pick up the second task.
[x] use the ht-mcp tools to run `bun run index.tsx` and then look at the TUI and tell me what you think of it. Output your opinion into UI_REVIEW.md
[ ] rearchitect the system so that instead of running in a "dumb loop" it uses one "lead" agent. this agent should be managed by the claude code agent sdk and it should have tools for managing some of the operations that we already do, such as adding tasks, spawning new agents (and assigning them a task) and then continuing with spawning, assigning until all the tasks are complete and then it should wait for more tasks. i should be able to talk to the lead agent while it is waiting for other tasks to complete
