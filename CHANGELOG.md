# Q3 Studio changelog

## Unreleased

- ChatGPT STEP requests now tolerate informational `response.metadata`
  events. A rejected response stream prompts a manual retry rather than
  incorrectly reporting that the connection is unavailable.

- STEP offers authorized tools to OpenAI-compatible models without extra
  configuration. If the gateway rejects tool calling, the request fails
  instead of being sent again without tools.
- STEP can request artifact reads and web tools with Claude Sonnet 4.6
  (`claude-sonnet-4-6`) through the direct Anthropic API. This does not
  enable STEP tools for Claude subscriptions or custom Anthropic endpoints.
- STEP can now request artifact reads and web tools through supported
  ChatGPT subscription models without a separate OpenAI API key. This
  covers token sharing and legacy browser or device sign-in with a linked
  account. The same STEP permissions apply. Assistant behavior is unchanged.
- On Linux, set `internet_access: true` in `STEP.md` to let eligible STEP
  models search the web and fetch public HTTPS pages during tasks, ticket
  discussions and repairs. Access defaults to `false`. Search sends the
  query to Tavily or TinyFish without an API key. Only an HTTP 429 response
  allows one retry with the other service. Keep private data out of queries
  and URLs: there is no confirmation before each request.
- **Step Inspect → Overview** shows Internet permission for STEPs that request
  web access. When a STEP has prior offline findings, the manager can approve
  access for that STEP across executions or keep it offline for this execution,
  including Resume. Recording a decision does not start or resume work.
- In **Step Inspect → Overview**, the manager can change a STEP's connection,
  model and reasoning level for the current execution or restore the workflow
  default. Changes apply to the next eligible request without interrupting a
  running request or resuming a paused execution. Observers can view the
  selection without changing it.
- A STEP can use its earlier task findings when answering an assigned
  ticket or carrying out an authorized repair. Those findings do not grant
  file access or establish the current state of a worktree.
- Ordinary built-in LLM tasks can recall up to eight recent final responses
  from the same STEP across tasks and executions. New requests keep only
  the newest copy of an identical response from the same task. Each response
  must fit within 4 KiB. Tasks still need their own permission to open files. Use
  separate STEP instances when tasks must not share knowledge.
- Ordinary STEP tasks with read grants can request artifact contents on
  supported OpenAI, ChatGPT subscription and Anthropic API models.
  Q3 Studio checks the task's permissions before reading the file and
  accounts for each follow-up request separately.
- STEP model tasks now wait for your decision after 32 turns that need
  follow-up or three consecutive invalid branch choices. Choose Retry to
  continue the same task from its checkpoint, or stop the execution.
- Ordinary STEP model tasks now receive a list of readable files and can
  request their contents as needed. For OpenAI-compatible Chat Completions
  gateways, stage instructions are sent separately as a system message.

- Widened the gaps between parallel branches in Flow Manager diagrams
  and separated return and feedback lines from forward paths where possible.
  Moved route information into Details.
  Select a connector to inspect it. Feedback uses dashed lines and only
  the selected item changes color.
- Added Wrap to Flow Manager's definition and companion editors. It starts
  off and remembers your choice without changing the file.
- Removed repeated IDs from Task Details in Flow Manager. Invocations
  with a different task ID still show both names.
- Added Files in Flow Manager to create, edit and delete supporting text
  files beside a saved flow, stage or step, including in subdirectories.
- Added conditional step routes in stages and flow overrides. Inspect
  decisions before approval, follow returns across stages and configure
  loop limits and parallel work in Execution settings.
- Fixed STEP asset lookup for relative paths such as `templates/report.md`
  outside `assets/`. Skill paths must use `skills/<name>/SKILL.md`.

- Added the product specification, workflow schemas and implementation guide.
- Added a terminal preview that displays the Q3 Studio Home screen and exit shortcut.
- Preserved unsaved Flow Manager edits when files change on disk and added
  recovery choices for conflicting edits.
- Improved Assistant Markdown tables, links and offline code highlighting.
- Made Assistant replies easier to scan with visible heading markers,
  bordered tables, aligned list and quote continuations, and labeled code
  blocks. Named links now show the label without repeating the destination.
- Added one row of space above and below the text inside each Assistant
  user message, without changing the input area.
- Added connection, model and reasoning controls on Home and in the
  Assistant SidePanel. Previously discovered models are available while
  connections refresh. Each project remembers the last reasoning choice
  per connection and model without changing other conversations.
- Added scoped development checks and Linux integration builds with checksums.
- Added release drafts from verified version tags and matching changelog notes.
- Added ChatGPT browser and device sign-in choices, and a choice between
  separate and shared Claude Code profiles. STEP Reconnect now opens the
  affected connection in Settings.
