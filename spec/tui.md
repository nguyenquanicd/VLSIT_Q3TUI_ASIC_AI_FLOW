# Terminal Interface

## Shared application frame

The TUI has a shared application frame with a title bar, a central content area, and a
status bar. The content area displays Home or the selected workbench. The title bar
shows the Q3 Studio name and menubar on the left and Mode, Flow and Cost on the
right. The status bar shows current status and the active workbench or focus.

The title bar has no padding of its own. Give the Q3 Studio name one cell of padding
on each horizontal side and leave one cell between row items. Center the current
project directory (CWD) in the space between the menubar and Mode using muted text.
Leave this space empty when no project is open. Prefer the full path, then a leading
ellipsis with trailing path segments, then the directory name alone. Hide the CWD
if the name cannot fit without shrinking other controls. Show the full path in a tooltip.

When a project opens [read-only](application.md#local-clients-and-execution-ownership),
show a popup explaining that another client manages the project. Allow navigation
and inspection, disable actions that change data or execution, and suppress draft writes.

### Execution mode

Mode on the title bar selects the gate policy for the next Execute. Start with
**Default**, which keeps the workflow's resolved gates. **Manual**, **Auto** and
**Unattended** override every gate in the requested scope, including explicit
manual gates. Keep this choice while navigating within the client. Changing Mode
does not edit workflow files or change a running or paused execution.

Show the selected mode and each effective gate in the Execute preview. Step
Inspect shows the recorded gate for an execution step, even if Mode has changed.
Resume keeps the delegation confirmed when that execution started.

### Flow selector

Place the Flow selector on the right of the title bar and show the current selection.
List the discovered flows and apply the [flow selection rules](workspace.md#listing-and-selecting-flows)
on selection. If another flow is running, show **Pause and switch** and **Cancel** and
follow the [execution coordination rules](workspace.md#execution-coordination).

Place **Check tools** after the flow entries and expose it in the Command Palette.
Only the manager can run it. Check the current selection on invocation and show
the [tool check results](tools.md#tool-checks-and-environment-setup) in a dialog.
Group affected step IDs by tool and explain blockers, required trust and checks
pending worktree assignment. Opening the selector or palette performs no check.
The dialog does not grant trust, change the selection or start execution.

Keep **Manage Flows…** last. It opens the Flow Manager workbench
and preserves the current flow selection and execution.

### Cost

Show two [cost summaries](llm.md#usage-and-cost) in the title bar. **Session** covers model
calls in the current project session, from both the Assistant and flow steps. Clients
attached to the same session share this total. **Project** covers recorded model calls
across the project's sessions.

Activating the Cost control or pressing `F8` opens the same dialog. Load its details on
demand. Show the session and project totals, a chart breaking down cost by step and
Assistant usage, and model-level details. Keep amounts in their recorded currencies and
indicate estimated or incomplete amounts under the usage and cost rules. Identify subscription
estimates as calculated at API rates.

### File menu

| Action | Behavior |
| --- | --- |
| New Project… | Enter an absolute directory path or one relative to the current project root. [Initialize](workspace.md#discovery-and-initialization) that exact directory, even within another project, and open Home. If it already contains a project or lies in a managed worktree, block creation with a clear error and leave it unchanged. |
| Open Project… | Enter an absolute directory path or one relative to the current project root. Use [project discovery](workspace.md#discovery-and-initialization) and open the default view for the recorded execution state. Opening the current project keeps its existing view and connection. |
| Quit | Close the TUI with the same behavior as `Ctrl+C`. |

Before creating or switching projects, finish saving the current Assistant prompt without
sending it. If saving fails or there are unsaved workflow definitions, unapplied settings
or unsent Group Chat drafts, block the switch and explain what needs attention. Do not
discard drafts or apply changes automatically. Keep the current project on cancellation
or failure. If creation succeeded but opening failed, say so. Detach the previous client
only after the new project is ready. Switching does not end the previous session.

### Edit menu

Always show Undo, Redo, Cut, Copy, and Paste. Apply them to the control that held focus
when Edit opened. Disable each action that is unavailable for that control. The active
workbench can add its own edit actions. Settings remains available in Edit and opens the
Settings workbench.

### View menu

Group Flow execution, Flow Manager, Group Chat, and Task Manager as radio items.
Selecting an item opens its workbench. Check the item that corresponds to the active
workbench when it belongs to this group.

Use a separate Assistant checkbox to show or hide the Assistant in the current workbench.
The checkbox reflects Assistant visibility independently of the active radio item.
On Home, use Focus Assistant instead to focus the existing prompt.
In Flow execution, View offers Flow Tree, Assistant, Activities and Problems.
Check the visible tab of each open panel. Selecting a different tab opens its
panel or switches the visible tab. Unchecking the visible tab closes its panel.

### Help menu

- Command Palette opens the same palette as `Ctrl+P`.
- About opens the same application information dialog as `F1`.

### Status bar

Across all workbenches, show the latest execution of the selected flow by ID
and source. Show its status icon, state and completed step count over the total
in its scope. Keep completed and failed results visible across navigation and
reopening. Never reset them on a timer. Show Loading… until the first status for the
current selection is known. Show Ready for no selection or no execution, and Unavailable on read failure.
On hover or focus show the flow name, recorded mode, scope, state, any reason,
nonzero counts by step status and the total. Count skipped steps separately.

Show status first, followed by error and warning counts, the focus breadcrumb, and
applicable key hints. Use no padding on the bar itself and leave one cell between
items. Give status one cell of left padding. Give interactive items one cell of
padding on each horizontal side. Give the focus breadcrumb and individual key hints
no horizontal padding. Put all key hints in one group with one cell of left padding
that fills all remaining space after the breadcrumb.

Leave one cell between the error and warning counters. The counts toggle the Problems panel.

The focus breadcrumb follows the focused control. The key hints show actions available
at that focus and update when it changes.

## Global keyboard shortcuts

| Key | Action |
| --- | --- |
| `Tab`, `Shift+Tab` | Move focus forward or backward in the current focus scope. An editable definition handles plain Tab locally. |
| `F1` | Open Help's About dialog. |
| `F10` | Move focus to the menubar. |
| `Ctrl+P` | Open the Command Palette to find a workbench or action by name. |
| `F6` | Open the Flow selector. |
| `F7` | Focus the existing prompt on Home. Elsewhere open or focus the Assistant. |
| `F8` | Open the Cost dialog. |
| `Esc` | Close the topmost open menu, dropdown, or dialog and restore its previous focus. |
| `Ctrl+C` | Close the TUI under the [client detach rules](application.md#local-clients-and-execution-ownership). |

Shortcuts use the same action and availability rules as their on-screen controls.
The Command Palette shows assigned shortcuts in a right-aligned column with a muted
foreground. It includes Execute, Pause, Resume, and
[End Session](application.md#project-session) when those actions are available.

### End Session

Only the managing client can invoke End Session. When execution must pause,
identify the execution and offer **Cancel** and **Pause and Exit**. Cancel leaves
the session and work untouched. On rejection, keep the TUI open and show the reason.
When the session ends, notify the user and exit all TUIs attached to that session,
including read-only views. Do not automatically reopen the project. Quit and
`Ctrl+C` continue to detach only the current client.

## Home

Home is a separate starting screen and the default when opening a project that has
yet to start a flow execution. All workbenches are available from the application frame
before the first execution. A workbench shows the project data that exists and uses an
empty state for content that is not yet available.

If Home is open when the project starts its first flow execution and saves its
execution state, switch to Flow execution. Reopening a project with recorded execution
state opens Flow execution, including when the previous execution has finished.
Selecting a flow, checking tools, and talking to the Assistant can all take place before
the first execution starts.

Home uses MainPanel and an optional BottomPanel for Problems, with no SidePanel.
Center the branding and prompt together in the available MainPanel. Focus the prompt
on entry. After the Assistant accepts a message, open Flow execution with the
Assistant tab selected in SidePanel and the same conversation visible. This navigation
does not start an execution. On failure stay on Home and keep the draft.

Show the Q3 Studio wordmark with Q3 and VLSIT in the primary theme color and an
Assistant prompt. Use compact branding when the full wordmark does not fit.
Separate the wordmark and prompt by three rows. Give the prompt one row of padding
above and below its text area. Use the shared Assistant prompt controls described below.
File creation, editing, and execution use the applicable project actions.
Save unsent prompt text as a [local project draft](workspace.md#local-state-layout) as
the user edits it, and save the latest text before closing normally. Restore the draft
when Home is reopened. Clear it when the user clears the prompt or the app accepts
the message. Keep the draft when submission fails or the user changes views.

### Problems panel

Keep the panel closed by default. Toggle it using the counts in the status bar and
display it above the status bar with a resizable divider. Keep the counts visible when
the panel is closed. Count only current project and environment diagnostics, including
invalid definitions, missing dependencies, configuration warnings, untrusted sources,
missing tools or models and unavailable connections. Show the affected item and reason.
A failed run, lint warning, quota wait, retry or pending approval never increases these
counts. Use the existing [flow validation](flow.md#validation-and-completion) and
[tool checks](tools.md#tool-checks-and-environment-setup) to populate it.

## Workbenches

Each workbench has its own layout, navigation, and controls for its purpose. The shared
application frame stays in place when navigating between workbenches.

MainPanel fills the available space. When present, SidePanel spans the entire left
side. BottomPanel sits below MainPanel only, initially taking 30% of the right
column. Remember resized proportions for the session, including after closing and
reopening a panel. Give both optional panels a tab strip even for one tab and a
top-right close button that closes the whole panel. Hide the divider with the panel.
Let users drag shared dividers
to resize the sidebar width and lower panel height. Put an arrow icon at the center of
each divider to show the resize direction. Indicate focus through the divider's color.
Resizing and switching sidebar views preserve the current selection and keep the main
area usable at smaller terminal sizes.

| Workbench | Purpose |
| --- | --- |
| Flow execution | Follow and control execution, browse stages and steps, and inspect results, reviews, artifacts, and logs. |
| Settings | Manage project and user configuration, tools, and LLM connections. |
| Flow Manager | Browse and manage workflow definitions and edit flows, stages, and steps. |
| Group Chat | Follow conversations and respond to [questions and tickets](interactions.md#group-chat). |
| Task Manager | Inspect the [tool process view](tools.md#tool-process-view) and open details for an individual tool call. |

Make the Assistant available from each workbench while preserving the user's place in it.
Supply the [Assistant context for the active workbench](assistant.md#workbench-context)
when submitting a message. Use the [application contract](application.md) for live state
and loading history, logs, and other details on request.

### Assistant conversation

Place the current model selector, History and New conversation actions above
the conversation in the SidePanel. Keep Home focused on the prompt. The
/model command opens the same searchable model picker from either location.
Group models by connection. Default follows the effective Settings model.

History lists conversations by most recent activity, grouped by local date.
Use the first user message as the searchable title and New conversation for
an empty session. Show the time, active selection and running, held or
confirmation status. Selecting an entry restores that conversation and its
draft. New conversation and /new start a fresh conversation.

Separate messages with one blank row and omit sender labels. Right-align each
user message on a muted background sized to its content, at most 85% of the
available width including one cell of padding on each side. Include one row
of the same muted background above and below the text inside each bubble.
Keep user text literal and left-aligned inside the bubble. Right-align
Queued immediately below it. Use the full width for left-aligned Assistant
replies without a background. Render Markdown in replies,
including code and tables. Show Mermaid and WaveDrom fences as code while a
reply streams and render the diagrams when it settles.

In Assistant replies, surround Markdown tables with muted Unicode borders,
rounded outer corners and aligned separators between columns and between
each pair of logical rows. Use bold headers without a background fill.
Respect column alignment, wrap styled cell contents without losing data
and reduce padding on narrow panels. Display each tab inside a table cell
as one space before measuring and wrapping. Keep the grid during streaming and
resize when it fits; use labeled fields if columns cannot fit even minimal
content. Keep incomplete input readable. Never render a fenced example
as a table.

Keep headings left-aligned within their container. Show the level as one
to six `#` marks before a bold title. Use one blank row between distinct
groups, keeping a heading close to its content. Align wrapped list lines
with the item text and continue quote bars on wrapped lines. Distinguish
inline code, emphasis, task states, nested lists and thematic breaks.
Underline resolved link labels without appending the destination; preserve
bare URLs and unresolved references. Resolve definitions across activities
without printing the definitions. Respect Markdown escapes and character
references; do not execute HTML or fetch linked resources.

Use a subtle background for code blocks, with a language label for fenced
code. Keep source readable during streaming. Highlight recognized code and
diff fences locally when the reply settles; distinguish added and removed
lines without dropping their signs. Keep unknown languages readable as
literal code. Reuse the existing diagram viewer for settled diagrams.

Show stopped, held, rejected and failed replies.
Include the reported reason when available. Follow new output at the bottom
of the conversation. When the user scrolls up, keep their place until they
scroll back to the bottom.

Show one row per [Assistant operation](assistant.md#operation-history-and-decisions).
Use a spinner for running work and distinct icons for completed, failed,
cancelled and waiting operations. Show an available failure reason below the row.
Replace the pending decision with the operation outcome after the user decides.

Group consecutive reads and searches into one expandable row. Expand a row to
see its command, target and output. Offer View diff for file and definition
changes. Open a scrollable dialog on demand and distinguish added and removed
lines by sign and color.

Show a [permission request](assistant.md#permissions) inline with the exact
command or target, the reason, and Reject, Always allow and Allow once. Show the
rule that Always allow saves. Reject accepts an optional message. Focus Reject
initially for a deletion. Closing a preview leaves the request pending. Hide
decision controls for read-only clients. While a request is pending, mark the Assistant
tab and show Permission needed in the status bar unless the request is visible.
Selecting it opens the request. Indicate in the SidePanel when `full`
permissions are active. Let the user review and remove saved rules in Settings.

### Assistant prompt

Home and the Assistant SidePanel share one prompt. Use one row of vertical padding
on each side of the Home text area and no vertical padding inside the SidePanel
text area. Keep the prompt editable during an active turn.

On Home and in the Assistant SidePanel, show the current connection, model
and [reasoning level](assistant.md#assistant-model-selection). Choosing a
connection narrows the model list; change the conversation only after the
user selects a model. Keep `/model` available across connections. Show
cached choices immediately and refresh connections independently. A slow
or unavailable connection must not block the others.

Offer Default and only the levels reported for the selected model. Show
Default without enabling an empty picker when no levels are supported.
Explain an automatic return to Default. Keep read-only views synchronized
with selection changes without allowing edits. Preserve the conversation
and draft when selecting or dismissing a picker.

- When idle, show Send on the right. Enter sends the message.
- While running, show Stop on the left and Queue and Steer on the right.
  Enter steers the current turn. Ctrl+Enter queues a separate message. Explain
  each delivery option in a tooltip. Stop ends only the current Assistant turn
  and preserves unsent text.
- Shift+Enter always inserts a line break. Show the applicable shortcuts in the
  status bar when the prompt has focus. Preserve the text if submission fails.

### Flow execution workbench

On first entry open Flow Tree and Activities. When arriving after sending a
Home message, select Assistant instead of Flow Tree. The status bar counts
switch Activities to Problems, open Problems when closed, or close the bottom
panel if Problems is already visible. Home retains its own Problems visibility.

| Region | Content |
| --- | --- |
| Left sidebar | Switch between sidebar views, including Flow Tree and Assistant. Flow Tree shows the stages and steps of the selected flow. |
| Step Inspect | Show the selected step's state, results, artifacts, and review details in the main area to the right. |
| Bottom panel | Use tabs for Activities and Problems. Activities is the combined log for the flow execution. Problems shows project and environment diagnostics. |

Opening Assistant from this workbench displays it in the sidebar and keeps the current
step selection in Step Inspect.

Before accepting Execute, show the effective gates and the
[decision scope delegated to the Assistant](engine.md#gate-delegation) for that execution.

Use a single Execute Flow dialog with a scrollable keyboard- and mouse-accessible
tree. Each stage has a tri-state checkbox that toggles its children. Expand or
collapse stages and step details independently. Show logical artifact names and
statuses, never filenames or paths. Expand problem details by default. Provide
Select All, Deselect All and From/To range shortcuts in displayed order, then
allow individual changes.

Initially check all active steps. Remember choices per project and exact flow,
including an empty selection. Restore surviving choices only; leave new steps
unchecked when restoring saved choices. Refresh the server preview on edits,
ignore outdated replies and keep blocked choices checked. Below the list show
Run, Reuse, Skipped and Blocked counts and actionable warnings naming affected
steps and artifacts. Execute directly with stale usable inputs and omit blocked
work, without a second dialog or consent control. Disable Execute without a
valid current preview or any runnable or reusable work. Display local tool
warnings without disabling eligible work. Request-wide errors prevent submission.

For a [stale execution](engine.md#stale-executions), show **Stale** and the reason.
Offer **Execute** under the usual availability rules and disable **Resume** for that execution.

#### Flow Tree

List the selected flow's stages and their steps in resolved flow order. Let users
expand and collapse stages. Each step row shows its name and a short status based on
the current execution state.

Selecting a step opens it in Step Inspect. Status updates preserve the selected step.
Flow Manager provides the detailed view of the flow definition.

Start with expanded stages in **By Flow**. When runs exist, the grouping selector
and `G` switch between **By Flow** and **By Worktree**. Group by the full worktree
path and show the latest run of each step in that worktree in resolved flow order.
The same step can appear in several worktrees. Keep the selected step when
possible. Step Inspect and Assistant use the displayed run and revision.

Use a status icon for each step and a separate marker for stale results or
missing results of completed steps. Hover a step for status, freshness, reason
and worktree when available. Up and Down move through visible rows. Home and End
jump to the first and last row. Left collapses a group or returns to the parent.
Right expands a group or enters its first step. Enter toggles a group or moves
focus to Step Inspect. Moving onto a step updates Step Inspect immediately.
Moving onto a group leaves the inspected step unchanged.

#### Step Inspect

For [step branches](engine.md#step-branch-execution), show the selected
target, condition and actual values, reason if supplied, return count and
limit, and feedback artifacts where applicable. Show the choice before
approval and preserve it when inspecting past runs. Distinguish selected
and unselected choices and explain branch skips in the execution tree.

Use a two-line header. On the first line, show the stage name followed by `/` and the
step name. Show the path to the resolved `STEP.md` in muted text in parentheses. On the
second line, show the step status and any applicable reason on the left. Identify the
displayed run and, when needed to distinguish results, its worktree and revision.

Place available operations on the right of the second line. Use the
[shared operation rules](application.md#shared-operations) for availability and targeting.
Show **Approve Step** in the header across all tabs when the displayed result requires
a user decision. Disable it while the [gate](interactions.md#result-approval) has
unmet prerequisites and show the reason on focus or hover.

If the Assistant [fails during a delegated approval](assistant.md#assistant-unavailable-during-approval),
show the reason in Step Inspect and open a dialog for the waiting result. **Review and approve**
opens that result and its evidence for the user to review and explicitly approve.
**Decide later** leaves the approval pending.

| Tab | Content |
| --- | --- |
| Overview | Show the step description, dependencies, inputs, outputs, and status details. For the built-in runner, show the tasks and their execution state. Clicking an output file or pressing Enter on it selects that file in Outputs and focuses its viewer. |
| Outputs | Keep a single Outputs tab. List files from the displayed result's artifact revisions by relative path. Group files by active artifact in declaration order. Label groups with the view title or artifact ID and omit the label for a single group. Select the first file by default, show its path on the trigger and show an empty state when no files are available. Present the data using the declared `document`, `files`, `sections`, or `table` view. Render Markdown documents and section bodies with formatting, preserving section IDs. In `files`, number text lines from 1, allow horizontal scrolling without wrapping, and highlight recognized source languages. In `table`, preserve declared column order, keep the header visible while scrolling vertically and scroll it horizontally with the rows. Default to `files` when no view is declared. |
| Log | Show this step's run history and the task invocations for the selected run. Open tool logs on request under the [tool log rules](application.md#tool-logs). |

In Overview for a STEP with LLM tasks, show its effective Connection, Model
and Reasoning for the displayed execution. Distinguish the captured workflow
model from an execution-only override. Choose a connection to narrow the model
list without saving; choosing a different model resets reasoning to Default.
Offer Default and only the reasoning levels reported for the exact model.
**Use workflow model** clears the override even if its catalog entry is unavailable.
Observers and historical views cannot edit. Changing these values does not
start, resume or retry work and does not change the Assistant.

For a displayed captured STEP that [declares Internet access](step.md#agent-web-access-declaration),
show its Internet permission in Overview, not its connectivity or tool availability.
When confirmation is required, explain that the agent has prior offline findings
without showing them. Explain that requests can share details with public sites
and search providers, including a fallback provider after a rate limit.
Only a manager with an editable decision can choose **Allow for this STEP**
(including future executions of the same STEP) or **Continue offline**
(this execution, including Resume). Browsing or leaving Overview makes no decision.
Observers and historical views are read-only. A decision does not dispatch or
resume work or activate web tools.

Use the built-in [output views](step.md#output-views) for both built-in and extension
runners. The initial TUI delivers these views. Custom renderers are deferred.

**Markdown viewer**

Use the same viewer for Markdown documents and sections. Build a collapsible
table of contents (TOC) from the [heading hierarchy](step.md#markdown-sections)
in file order. Show it in a resizable pane on the left. The right pane shows
only the selected heading and its direct body. Scroll each pane independently.
Make introductory content accessible before the first heading. Without
headings, hide the TOC and display the full document.

Select a heading to display its content. Up and Down move through visible
entries and Enter focuses the content. Highlight the selected TOC entry with
a background color. Keep the body unframed. Render fenced `mermaid` and
`wavedrom` blocks as diagrams in the selected content. If a diagram fails to
render, show its complete source and a diagnostic without hiding the rest of
the section. Never present a partial diagram. For renderer limitations, explain
that the renderer is under development and offer a Contribute example button.
Keep the button disabled until sharing is implemented. Never submit content
automatically. Allow review and editing before any external sharing.

For reviewed sections, show the review icon and related ticket count on each
applicable TOC entry. Keep grouping nodes unmarked. **Pending only** retains
the ancestors needed to reach pending items. Previous, Next and automatic
advance after approval expand the target's ancestors, reveal the selected
entry and update the body. Use the selected section as the context for
approval and feedback.

**Review in Outputs**

Review sections and rows in place. Show the total pending count on the Outputs tab
and each artifact's pending count in the dropdown. Count each item once, even when
an artifact has several files. Hide zero-count badges.

Mark pending items with a yellow open circle and confirmed items with a green check.
Leave other items unmarked. Highlight the selected TOC entry or table row. On the file selector row,
place the **Pending only** switch followed by Previous and Next icon buttons with
a position/total badge between them. Count from one across all pages and artifacts
of the result, using only pending items when filtered. Show a dash for the position
until an item is selected. Both buttons navigate the counted set. Reveal
the target in its viewer and update the file selector. Show related tickets on the
item and open their threads in Group Chat.

**Step Inspect footer**

Keep the footer fixed below the content. Moving focus to an action preserves the
selected context. Place **Discuss** and **Request Changes** on the left across
Overview, Outputs and Log, including content without review items. On the right,
show **Approve** for a selected pending item and **Approve All** in Outputs when
the result has pending items. Follow the [item review rules](interactions.md#item-review).
After individual approval, advance to the next pending item when one exists.

Both feedback actions open the same dialog. Show the target and revision, the
selected text or line range when present, a message field and an editable **Blocking**
option. Allow selection of document text and source line ranges. With no finer
selection, target the displayed item, file, log or step context. Apply the
[intent defaults](tickets.md#user-feedback) and link to the new Group Chat thread
after submission.

When an agreed repair may affect running downstream steps, name them and explain
the risk of a rerun. Offer **Stop affected steps** and **Keep them running** at
[repair confirmation](engine.md#request-changes).

#### Activities and Problems

Activities shows a chronological log of the displayed flow execution across its steps.
Show the time, the affected step when applicable, and a short event summary. Include
events such as a step starting, a tool call failing, and a result being approved. Open
related step run details or the exact [tool log](application.md#tool-logs) from an event
when that detail is available.

Problems uses the same [project diagnostics](#problems-panel) as Home. Update the list
and counters when diagnostics are reported or cleared. Open details on selection.
For example, a missing lint executable belongs here. Findings from running lint belong
in Activities and the corresponding Step Inspect log.

Show [request blockers](llm.md#connection-blockers-and-diagnostics) in Step Inspect or
Assistant with the affected work, connection, model, reason and available action.
Show any reported quota reset separately from the scheduled retry. Keep execution
history in Activities even after the underlying issue clears.

When selecting a flow reports a [source trust blocker](configuration.md#extension-code),
show it in Problems. Opening the blocker shows the source file, code revision, and
affected steps, with **Trust** and **Deny** for that revision. Refresh Problems and the
affected work after the user's decision.

### Flow Manager workbench

In Dependencies, Sequence and Task Flow, keep the diagram to named nodes,
stage frames and directional connectors. Leave space between rows, parallel
branches and the inside of stage frames. Leave horizontal room for separate
connectors. Where space permits, route returns and feedback around the
outside of parallel branches, clear of unrelated node borders and forward
paths. Allow scrolling and expansion rather than squeezing the diagram to
fit. Use dashed lines for feedback
and solid lines for all other links, including loop returns. Use neutral
colors except for the selected item, which uses the theme's primary color.
Hover and selection do not recolor neighboring items or dim the diagram.

Click a node or connector to show Details. Keep keyboard navigation and
edge cycling available. Do not append a route list or print conditions
and reasons on the canvas. Preserve access to distinct choices even when
they share endpoints. In Details, distinguish conditional routes, returns
and `$end`/`$fail` from ordinary prerequisites. Show targets, conditions,
reasons and feedback relationships without traversing loops indefinitely.
Offer `next` targets in the definition editor.

Explorer selects a Flow, Stage or Step by source without changing the project's
execution flow. Split MainPanel evenly between Diagram and Editor by default.
Allow resizing. Selecting a node or edge updates BottomPanel Details and keeps
the same file open. Details starts with Type and Name for the selected definition
or diagram item. Show Flow, Stage, Step or Task for nodes, Dependency for step
links and Transition for task links. Name an edge by its source and destination.
For a Task, Name shows the invocation ID or, for an extension runner, the
task ID. Show Task only when its ID differs from Name. Do not repeat these
IDs in Invocation or Declaration. Keep other declaration fields, arguments,
runner and transition information even when their values match an ID.
Without a diagram selection, show the definition open in Explorer.
BottomPanel also provides Problems.

| Definition | Diagram | Editor |
| --- | --- | --- |
| Flow | Dependencies between [resolved](flow.md#validation-and-completion) step instances, grouped by stage after overrides and drops. Show all reasons for each edge in Details, including stage order, artifacts and run_after. | FLOW.md |
| Stage | Sequence in declaration order before flow overrides. Show conditional entries and their declared settings. | STAGE.md |
| Step | Task Flow with default invocations, [choices](step.md#runtime-branching) and loops. For an extension runner, show tasks without edges and indicate that the addon determines execution order. | STEP.md |

Offer Create, Duplicate, Save, and Delete for flows, stages, and steps under the
[definition authoring rules](workspace.md#definition-authoring). For Create and Duplicate,
let the user choose User or Project and enter an ID. Save edits explicitly without
autosaving. If deletion is blocked, show which definitions depend on the selected one.

Open `FLOW.md`, `STAGE.md`, and `STEP.md` in the Markdown editor. [Refresh on workflow changes](#flow-manager-refresh-and-conflicts). Open
[site definitions](workspace.md#sites-and-symbolic-links) read-only and support
[copying a shared flow into an editable definition](flow.md#local-customization).

Open **Files** from the editor toolbar of a saved definition to browse
[companion text files](workspace.md#companion-text-files) by relative path.
Keep the main definition and its unsaved edits in place. Managers can create
a file by entering a relative path, edit text and save explicitly with Save
or Ctrl+S. Confirm deletion with the file path and Cancel focused first.
Protect unsaved text when leaving the editor. Keep the draft and explain
errors on failed saves, including conflicts. Observers and users inspecting
site files can read but cannot write. Support mouse and keyboard access and
restore focus on dismissal.

Provide a **Wrap** toggle in the definition and companion text editors,
including read-only views. Show its state and support keyboard and mouse
activation, including Alt+W in the editor. Start with wrapping off and
remember the user's choice across files, projects and sessions. Report
failures to load or save the preference and offer a retry.

With Wrap on, display long lines on additional rows as the editor resizes.
Do not insert line breaks, change the draft or mark it dirty. Keep the
cursor at the same text position when switching modes. Line numbers,
diagnostics and completion continue to refer to the source lines.

Open Sites beside New in Flow Manager. Switch between Project and User to see names,
versions, commit pins and installation status. Install suggests an editable site ID from
the Git source. Update accepts a revision. Confirm Uninstall in a dialog. Report missing
project sites in Explorer and offer Restore and Restore All in Sites. Restore All applies
only to missing entries in the displayed scope. Observers can inspect the list.

Highlight YAML and Markdown syntax. Suggest frontmatter keys and values from
the corresponding definition schema while typing or on Ctrl+Space. Use the
current project's drafts in preference to saved definitions for suggestions.
Consider declarations before and after the cursor.

- Suggest stage and step definitions in their respective lists. Offer local
  step IDs for `drop` and active, unassigned IDs for `overrides`. For
  `run_after`, offer qualified active step IDs other than the current step.
- Suggest declared parameters and available enum or boolean values in
  stage and step argument mappings.
- Suggest task IDs for `run`, invocation IDs for `next`, readable or writable
  artifacts for `read` and `write`, declared assets and skills for tasks,
  and configured tool and model IDs in their respective fields.

Up and Down move through suggestions. Escape closes the popup. In an
editable definition, Enter always inserts a newline. Preserve indentation,
indent nested YAML mappings by two spaces and continue YAML lists. Open
suggestions at the new position when applicable. Tab accepts the highlighted
suggestion when the popup is open and inserts two spaces otherwise.
Both keys keep focus in the editor.

Check the edited definition for frontmatter syntax, schema, and resolution errors.
Show its diagnostics in the bottom Problems panel. Selecting a diagnostic opens the
associated definition in the editor and moves to the reported location when available.

### Group Chat workbench

Open the shared conversation feed for the selected flow when entering Group Chat from
the View menu. The sidebar lists ticket threads and offers a **Needs your reply** filter
for tickets with a question awaiting the user. Selecting a ticket or following its link
from the feed or Step Inspect opens that ticket's thread in the main area.

Provide **New ticket** in Group Chat. Let the user select the step and relevant
worktree, review the target revision, choose [the intent and blocking
state](tickets.md#user-feedback), and enter the opening message. Open the
created thread on success. Keep the draft and show the reason on failure.

Keep the private Assistant accessible from the SidePanel while the ticket stays
visible. Opening it with F7 preserves the selected thread and its unsent reply.
Clearly distinguish the private prompt from the ticket composer.

Show message senders and recipients. In a ticket thread, show the
[ticket status](tickets.md#lifecycle) and relevant worktree or revision. Display replies
with their referenced messages and show repair updates in the same thread.

Keep the shared feed read-only. Open the related ticket thread to reply.
Only a ticket thread provides a composer with **Reply** and `@mention` under the
[group chat rules](interactions.md#group-chat). Show the questions addressed by an answer
before submission. The user can add another question to the same answer and see both
references in the composer. If a mention has several possible worktrees, let the user
select the intended one.

Offer eligible participants in mention suggestions. Show who is preparing a
reply, when a response is held and why, and when the discussion needs user
direction. Distinguish a mention of User from an open question and show whether
the question blocks work. For a [limit escalation](tickets.md#limits-and-escalation),
show the reason and the decision needed in the thread.

### Task Manager workbench

Show the project's tool calls in a table with one row per call. Use the
[tool process view](tools.md#tool-process-view) fields, including step and tool,
worktree, CPU, RAM, I/O, the latest status and its time, and the latest log time.
Open on active calls and calls that require user action. Offer **History** for
ended calls and load it on request.

Selecting a row opens the details and log for that exact call. Show **Interrupt**
and **Retry** when available under the
[tool call operation rules](tools.md#interrupt-and-retry-a-tool-call). A retry creates
a new row linked to the previous call. Keep the previous call and its log available.

### Settings workbench

Execution includes the per-edge flow loop limit and a choice of
[branch return policy](configuration.md#execution-settings) alongside
the existing step loop limit. Support layer inheritance and reset.

Open Settings from Edit. Keep SidePanel visible with **Settings** and **Assistant**
tabs. The Settings tree groups Execution, Tickets, Models and Tools under **User**,
the current **Project**, and **This session**. Only User includes Connections.
Select a tool or connection in the tree or choose New under its group. MainPanel
keeps the selected page and pending edits when opening Assistant from the tab,
View or F7. Apply and Discard act on the selected layer for ordinary settings. Connections
are saved separately. Connect or Sign in saves only the selected connection
before authentication. Failed or cancelled authentication leaves it available
for retry. Confirm deletion before removing a connection. These actions preserve
unapplied edits in every layer.
Create [provider and gateway connections](llm.md#connections-and-credentials) and assign their IDs
in User. Let the user configure API key authentication or sign in to a supported subscription.
Show each connection's authentication status and let the user reconnect when needed. Model
settings in other scopes can reference those connection IDs.

For subscriptions, **Sign in** and **Reconnect** open a method picker before
starting authentication. Cancel or Escape closes the picker without saving or
starting a request. Restore focus to the invoking control. Do not change the
selected method silently. API keys do not use this picker.

- ChatGPT offers **Sign in with ChatGPT** by default, **Codex browser (legacy)**
  and **Codex device code (legacy)**. Display the private authorization link
  and any device code to the initiating manager only. The user enters the
  code on the provider's site, not in Q3 Studio.
- Claude defaults to **Sign in separately** for a new connection. Hand the
  terminal to Claude Code for isolated login and return to Settings when
  it finishes. **Use existing Claude Code login** requires an explicit choice.
  Warn that it shares the local Claude Code profile and that Claude Code may
  store session history there. Reconnect reflects the saved profile.

While waiting, check only the selected attempt. Cancel must not start another
login. Clear private instructions on completion, cancellation or loss of the
relevant view. Show an actionable failure if the method is unavailable.

In each tab, show the value set at that [configuration layer](configuration.md#configuration-layers).
When a higher-priority layer wins, keep the local value visible and label the field
with the overriding layer and the effective value. If the current layer has no value,
show the inherited value and its source. When an override exists, **Use inherited value**
removes the value from the current layer.

Use **Apply** to commit edits. Validate the edited layer and show invalid values beside
the affected fields before saving. Save User and Project configuration to their respective
files and keep This session overrides in the current session. New executions use the
updated configuration. If an edit [makes a paused execution stale](engine.md#stale-executions),
update its status and show the effective setting that changed.

## Acceptance

- Canceling Pause and Exit leaves the running flow untouched. A failed Pause keeps
  the TUI open. Successful End Session exits both the manager and observer TUIs.
- Opening a second TUI for the same project displays the read-only popup. Dismissing
  it allows inspection while editing and execution controls remain disabled.
- An invalid definition stays in the editor after Save and shows diagnostics in Problems.
  Correcting it changes the file only when the user selects Save again.
- `Ctrl+P` opens the Command Palette from each workbench. The user can select Task Manager
  from it. `F1` opens About, and `Esc` closes the dialog and restores focus.
- **Manage Flows…** is the last item in the Flow selector. Opening it while a flow is
  running opens the Flow Manager workbench and preserves the current selection and run.
- An Assistant call in Home and model calls from flow steps in the same project session
  contribute to that session's total. Reopening the TUI in that session displays the total
  and its breakdown in the Cost dialog.
- Opening Group Chat from View checks only Group Chat in the radio group. Toggling the
  Assistant checkbox leaves Group Chat selected.
- When the title bar shortens the CWD, its tooltip shows the full project path.
  The status bar starts with status and uses the remaining space for hints.
- Error and warning counts immediately follow status and match the Problems panel.
  Activating the counts opens or closes the panel. The divider resizes the open panel.
- A project with no started flow execution opens in Home by default. Selecting a flow
  keeps Home open. An accepted Home message opens Flow execution with Assistant
  selected without starting a flow. Starting the first flow and saving its
  execution state opens Flow execution. Reopening after the execution finishes also opens
  Flow execution.
- Before any execution, the user can open Flow Manager and Settings from Home. Task
  Manager opens with an empty process list when the project has no tool calls.
- While inspecting a step, the user can switch the sidebar from Flow Tree to Assistant
  and switch the bottom panel from Activities to Problems. Step Inspect keeps that step.
- Selecting a source range and moving focus to Discuss preserves the range in the
  dialog. Request Changes on the same range defaults to blocking instead.
- Next with Pending only enabled crosses an artifact boundary and reveals the selected row. Approving
  the last item clears the badge and leaves the manual gate pending.
- While the user inspects Lint, DV can start running. The DV row updates its status
  and Step Inspect stays on Lint.
- A step with a table view and an output without a view lists both in Overview
  and Outputs. Opening either file from Overview selects its corresponding viewer. If the step has results in two worktrees, approving the
  displayed result applies to that result and its revision.
- A failed tool call in Activities opens the log for that call. If a later check clears
  a tool blocker, it disappears from Problems and earlier execution events stay in Activities.
- Selecting a flow with an untrusted required `addons.ts` shows its trust blocker
  in Problems. If the file changes after the user trusts it, the new revision requires trust
  before it can run.
- In Flow Manager, selecting a step in Dependencies updates Details and keeps
  FLOW.md open. An edge declared with `run_after` identifies the prerequisite. Task Flow for a
  step with a declared return to an earlier task shows that return edge.
- A frontmatter syntax error in an edited `STEP.md` appears in Problems. Selecting the
  error opens that `STEP.md` at the reported location when available.
- Creating a ticket from Group Chat opens the selected step's thread with the
  chosen worktree and revision. A plain mention of User does not put the ticket
  under **Needs your reply**.
- A ticket awaiting the user's answer appears under **Needs your reply**. Opening the
  ticket brings up its original thread. When the user replies to one question and adds
  a second, the composer shows both question references before submission.
- Two calls to the same tool in different worktrees occupy distinct Task Manager rows.
  Selecting one opens its own log. After an eligible retry, the new call has a separate
  row and the previous log remains available from History.
- If User sets the parallel worktree limit to `2`, Project to `1`, and This session to `4`,
  User and Project retain their values and show that This session overrides them. Removing
  the session override restores the Project value of `1` and updates the User annotation.
  Applying a value that fails validation leaves the saved configuration in place.
- Text typed into the Home prompt is restored after closing and reopening the project.
  A failed submission retains it. An accepted submission reaches the Assistant and clears
  the draft. Artifact changes use project actions.
- Switching from Flow execution to Group Chat or Task Manager opens that workbench in the
  central content area and keeps the shared title and status bars. Calling the Assistant
  keeps the active workbench available.

### Flow Manager refresh and conflicts

Refresh the open Flow Manager on workflow changes independently of Sites.
Refresh Explorer and the saved definition for every kind and source. Keep the
same file open and preserve valid selection, expansion, scroll and focus.
Refresh diagrams, Details and diagnostics when the selected definition or a
dependency changes. Preview with the current project's drafts as overlays;
the saved definition remains distinct from the local editor buffer.

When the saved contents of the open file change, a clean editor follows the
new revision. Keep a dirty buffer and show **Changed on disk**. Save or
Ctrl+S then offers **Overwrite**, **Reload**, or **Cancel**. Overwrite still
validates and saves against the on-disk revision shown by the dialog, not
against a later unseen revision; if it changes again, keep the draft and
report the conflict. Reload discards the draft only after successfully
reading the latest saved definition. Cancel or Escape keeps both the
draft and the saved contents unchanged. Keep read-only and observer
restrictions; refreshing never grants permission to write.

If another Q3 operation deletes a saved definition with unsaved edits, keep
the buffer editable and its Explorer entry accessible, even when another
definition is selected. Mark the entry **Deleted on disk**. Do not recreate
the file until Save or Ctrl+S. Validate and create it at the original key
only if still absent, without an extra confirmation. Discard removes the
draft and its missing entry. If another operation creates a file at a draft's
key, show one entry, retain the draft and use the same conflict choices as
for a changed file. Never overwrite a file that appeared during a save.
