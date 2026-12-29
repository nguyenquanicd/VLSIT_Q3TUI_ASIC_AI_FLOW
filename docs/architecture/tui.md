# Terminal interface architecture

Follow the [UI guidelines](../guidelines/ui.md) for visual and interaction design.

Use [TCN 0.4.0](../../tcn.json) under `src/tui` with alias `@tui` and preset
`b4P8FAFKC`. Use `tcn-router` for route generation, navigation and layout boundaries.
Keep workbench composition in `app/`. The root layout hosts the application frame.
Implement route screens directly in their page modules.

## Feature ownership

Assign components to the feature that owns their behavior, wherever they appear.
Create directories on demand. These are the ten product features.

| Feature | Owns |
| --- | --- |
| `shell` | Application frame, title bar, status bar, menus, navigation, command palette and About dialog. |
| `project` | Project initialization, opening and switching, session controls and client access state. |
| `workflow` | Flow selector, browsing, authoring, validation, previews and diagrams for flows, stages and steps. |
| `execution` | Execution controls, progress, step details, artifacts, revisions, review and approval. |
| `assistant` | Prompt input, conversation history, workbench context and streamed responses. |
| `cost` | Cost indicator, breakdown, estimate labels and budget display. |
| `problems` | Diagnostic counts, Problems panel and navigation to offending declarations. |
| `tickets` | Ticket lists, questions, discussion, replies and Group Chat. |
| `tools` | Process activity, call details, bounded log viewer, interrupt and retry actions. |
| `settings` | Layered settings, model assignments, connections and environment configuration. |

The title bar imports FlowSelector and CostIndicator directly. Its layout belongs to
shell. The selector and indicator retain their own behavior. The execution screen
and Task Manager share the log viewer owned by tools. About belongs to shell.

Use a deliberate named export from the owning module for cross-feature imports.
Avoid cycles, mandatory barrel files and passing components through intermediate
props solely to assemble a fixed layout. A selector reads project state without
importing the title bar. Features do not import routes.

## Panel layout

Compose the layout directly in the route's `page.tsx`. Use MainPanel, optional
full-height left SidePanel and optional BottomPanel below MainPanel. Use these
roles as IDs on direct TCN ResizablePanel children, alternating with ResizableHandle.
Apply `paddingX={1}` once inside each named panel, including its header. Leave
split containers and dividers unpadded. Keep proportions in session UI state.
Place the TCN TabsList and matching TabsContent under the same Tabs in the page.
Put the panel close button to the right of TabsList. Avoid wrappers that only
forward layout or tab markup. Reuse feature content such as ProblemList and
AssistantPrompt. Keep panel placement out of AppShell. Follow the
[layout rules](../../spec/tui.md#workbenches).

## State and interaction

- Keep transient editor text, focus and local selections near their consumers.
  Use Context for scoped concerns and Zustand selectors for shared UI state.
- Read server summaries and details through the [client boundary](client-server.md).
  Keep one authoritative client view of server data. Fixtures use that same boundary.
- Preserve the [distinction between browsing and selecting a flow](../../spec/tui.md#flow-manager-workbench).
  Start with raw Markdown editing and explicit Save. The Home prompt has its own
  draft persistence rules. Disable writes in read-only mode.
- Use TCN controls, theme, focus scopes and overlays. Keep application shortcuts in
  shell and local interactions in the owning control. Verify focus restoration,
  keyboard navigation, resizing and diagnostics in a terminal.

Keep shared domain-independent controls in `components/`. Reserve `components/ui/`
and `lib/ui/` for TCN-managed source. Compose product behavior outside those paths.

## Assistant conversation

`assistant/lib/activity.ts` interleaves a reply with its operations by
`textOffset`, moving a position inside a code fence past the fence, and groups
consecutive reads and searches. Key rows by their first operation so a growing
group keeps its expansion and focus. Rows read output only while expanded and
read diffs only when the user opens them. Missing content is an empty state.

The inline permission request is the only decision control. It takes focus on
Reject when a destructive request appears, unless another editor or typed
prompt text holds the cursor. Enter in its message field rejects. A replaced
request mounts fresh, so no message or decision carries over.

The shell's panel state tracks the pending request, so the Assistant tab and
status bar can announce it while the panel is unmounted; both read that one
state, and every SidePanel composes the same marked Assistant tab. A request in
a narrow panel drops its indentation and stacks the decisions so their labels
stay whole. The mounted request
reports whether its controls are inside the conversation viewport, and selecting
the announcement makes it scroll into view and focus Reject.

The SidePanel reads `full` permissions from the effective Session settings. The permission mode and saved rules live in the settings
feature, in the Assistant group of the User and This session layers.

## Keymaps and focus info

Apply these rules when adding or changing keyboard actions, focusable controls,
menus, dialogs or status bar hints. Create files only when needed.

### Bindings and display

- Define each application shortcut once as `{ key, label }` in the owning
  feature's `lib/keymap.ts`. Use readable keys such as `Ctrl+P` and a short
  action label. Reuse the same entry for the handler, menu, command palette
  and status bar wherever the action appears. A menu may use a longer title.
- Bind global actions in `shell/hooks/use-shell-shortcuts.ts` and local actions
  in the owning feature. Use the shared `useShortcut` from `src/tui/hooks/`.
  Apply the same availability checks and action callback to keyboard and pointer
  activation. Respect the active scope and events already handled by a control.
- Keep shared navigation hints in a domain-independent `commonKeymap`. For keys
  handled by TCN or the terminal runtime, reuse the existing handler and declare
  only the hint. For example, `↑↓` describes two navigation keys for display.
- Convert keys to Nerd Font glyphs only in `src/tui/utils/format-shortcut.ts`.
  Join modifier and key glyphs without spaces or plus signs. Use `Kbd` for
  status bar keys. Never match keyboard events against formatted text.

### Focus and breadcrumbs

- TCN owns focus movement, trapping and restoration. Use its focus callbacks
  and the owning feature's state to identify the active context. Never infer
  control identity from glyphs, visible labels or component names.
- Define each context in the feature's `lib/focus-info.ts`. Return one
  `FocusInfo` containing `path: readonly string[]` and
  `hints: readonly Shortcut[]`. Order the path from parent to active control.
  Reference available keymap entries in display priority order.
- Publish the active path and hints together through the shared `useFocusInfo`
  context. Update both when focus, selection or action availability changes.
  The topmost interactive overlay supplies its own context. On close or unmount,
  show the context of the restored focus, including any underlying overlay.
- Shell renders the path with TCN breadcrumb controls and fits complete hints
  into the remaining width in priority order. Keep feature-specific decisions
  out of StatusBar. Adding a local action or focus context must not require
  editing StatusBar or MenuBar.

See the [global shortcuts](../../spec/tui.md#global-keyboard-shortcuts) and
[review checklist](../guidelines/testing.md#keyboard-and-focus-review).

## STEP model picker

Step Inspect owns the execution-only picker. Reuse the Assistant's catalog
discovery without coupling to its session or shortcuts. The rendered command
choices and focus hints use the same filtered options.
Use the [STEP model client operations](client-server.md#client-boundary) for
the captured and saved values, editability and exact-model reasoning levels.
Bind reads and pending choices to the displayed execution and qualified STEP.
Refresh on invalidations and submit the displayed prior selection with each
write. Clearing an override does not require a catalog read.

## STEP Internet permission

Step Inspect Overview uses the [client consent operations](client-server.md#client-boundary)
for the displayed execution and qualified STEP. Only a captured declaration of
`true` enables the section; reused results use their own execution's capture.
The server supplies permission status and editability. Inline TCN buttons
require explicit activation and never take focus on arrival. Invalidate write
authority before reloading on execution or scope changes, ignore outdated reads
and write completions, and reread after a rejected decision before offering it
again. Routine execution refresh keeps the existing tab stops, but neither Enter
nor a click can decide until the fresh state arrives. The section neither reads
findings nor controls execution.

## Settings

Keep the Settings SidePanel visible and resizable. Its Settings tab uses the shared
tree navigation hook. Only User exposes Connections. The tree selects the layer,
category and optional tool or connection. Switching to Assistant preserves the form.
Pass the layer and selected setting path to Assistant without field values.
Keep drafts by layer while the workbench is open. Apply validates and saves the
active layer together. Discard clears only that layer. If another project changes shared settings during
editing, block writes and explicitly offer to reload all drafts from saved data.

Use inherited value removes a local override. Clear writes an explicit null
for nullable tool fields. Display the winning layer when it overrides the local
setting. Keep API keys in a masked, transient input and submit them only to
the authentication method for an already saved connection.

## Flow Manager editor

One OpenTUI textarea holds the active definition. Wrap changes the native
viewport without replacing the buffer. Map visible rows to source lines for
the gutter and highlighting. The definition and companion editors share
the [launcher preference](client-server.md#client-boundary) across project
switches. Site definitions and observer sessions allow navigation and
selection while blocking typing and paste. The asterisk marks unsaved changes.
Switching definitions keeps edited text, cursor offset and original revision in
memory for the current project client. There is no automatic write to disk.
After an idle edit the diagram previews the current definition with local
draft overlays. Invalid previews keep the source available. Problems lists
diagnostics for the current file and can focus the indicated row and column.
Save or Ctrl+S validates the active buffer and submits its original revision.
Keep later edits dirty if the response arrives after another edit. Rejected
saves retain the buffer. The demo stores accepted writes in memory only.

Editable YAML frontmatter suggests keys, values, tasks, artifacts and stage
or step IDs as you type. Ctrl+Space requests suggestions explicitly. The
popup keeps focus in the editor. Up and Down move through fuzzy matches,
Tab accepts a visible suggestion, and Escape dismisses it. Without a
suggestion, Tab inserts two spaces. Enter keeps the current indentation and
uses the YAML schema to start lists or indent nested mappings. The editor
caches referenced definitions and configuration for the open document and
invalidates them on workflow, settings and connection events. It filters
the current context locally while the prefix changes. Large YAML fragments
use the highlighting worker once it is running. Completion discards stale
responses when the cursor moves, the popup closes or the editor loses focus.
The editor and server validation use the same Flow, Stage and Step JSON schemas.
The editor resolves references and suggestions locally. Preview and Save
validate the complete frontmatter before resolving workflow references.

New opens a template as a local draft for Project or User. The first Save
creates the definition. Discard draft removes an unsaved definition. The
editor actions menu duplicates the saved version, including from a site.
Delete shows dependents or requests confirmation before the server checks
references again. Observers have no authoring actions.

After 180 ms of idle time the UI sends text to a Bun worker. The worker updates
Tree-sitter trees for YAML frontmatter and Markdown blocks, queries the viewport
and caches short inline fragments. Inline parsing skips lines over 1024 UTF-16
units. A revision check rejects superseded replies. A missing highlight result
must leave the native editor usable.

The YAML WASM and query under `features/workflow/assets/yaml` are from
`@tree-sitter-grammars/tree-sitter-yaml` 0.7.1 with its MIT license. Markdown
assets come from the installed OpenTUI package. Keep generated worker and asset
files alongside the built entry point and retain runtime dependencies.
