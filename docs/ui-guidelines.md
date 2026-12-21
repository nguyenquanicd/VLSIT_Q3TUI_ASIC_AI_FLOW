# Q3 Studio UI guidelines

Users should be able to predict where to look and what a control will do
when they move between screens. Keep the same visual treatment for the same
meaning. Let the task and available space determine what needs to change.

Before designing a view, find the closest existing interaction. Compare the
information hierarchy, alignment, spacing and actions. For a new interaction,
start with the principles below. Explain intentional departures in the plan.
Examples illustrate the visible result. Matching a layout does not require
sharing a component, copying its structure or introducing a wrapper.

## Spacing and alignment

- Measure the rendered terminal in cells. Count padding already supplied by
  controls, borders and scrollbars. Give each inset a single owner.
- Keep nearby labels, descriptions and validation messages readable while
  editing. In compact Settings fields, omit external rings and show errors
  inline. Check the field both during editing and after focus leaves it.
- Start with one cell between neighboring controls and one empty row between
  distinct groups. Keep a label close to its value. A separator already marks
  a boundary, so avoid adding a blank row for the same purpose.
- Line up headings, summaries and actions with the content they describe.
  Keep the main label on the left and push trailing actions to the right.
  Leave a visible gap even when the label is long.
- Keep anchors stable across related views. A change of selection or a short
  result should not move controls the user is about to use again.

## Information and emphasis

- Lead with the object and its state. Put supporting details below or beside
  it. Use emphasis for the decision or result and muted text for secondary
  information. Keep essential instructions visible without hover.
- Use theme colors consistently for status, selection and focus. Pair a
  meaningful color with text or a recognizable symbol. Preserve contrast on
  selected rows and in both themes.
- Use the same Nerd Font glyph for the same action. Leave one cell between
  an icon and its label. Give icon-only controls a short action tooltip.
  Display shortcuts with the established key glyphs and spacing.
- Reserve primary emphasis for the main action. Keep navigation and secondary
  actions quieter. Name actions by their effect. Distinguish opening a preview
  from confirming a change.

## Surfaces and controls

| Surface | Design intent |
| --- | --- |
| Panels | Inset the header and body together by one cell on each side. Keep dividers clear. Place the close action at the right end of the tab row. |
| Dialogs | Order title, context, content and footer vertically. Align footer actions to the right, secondary action first. Size to the task and keep the footer reachable. Inside a dedicated scroll area, inset content by one cell on each side inside the viewport, including at the ends of horizontal scrolling. |
| Tables | Use the available width. Align headers with values. Highlight data without coloring separators. |
| Lists and trees | Align icons and labels across siblings. Indent by hierarchy. Keep hover, keyboard focus and persistent selection distinguishable when the pointer leaves. |
| Forms | Label controls by purpose. Show the current value separately. Keep validation near the affected field and preserve input after errors. |
| Feedback | Distinguish loading, empty, unavailable and failed states. Explain why an action is unavailable and give a recovery action when possible. |

For example, [Definition Update](../src/tui/features/execution/components/definition-update-dialog.tsx)
and [Execute](../src/tui/features/execution/components/execute-dialog.tsx)
form a sequence. With the same terminal size and no extra warnings, the title,
summary, table header and footer stay in place while the columns and actions
change. Let a short confirmation fit its title, message and actions. Render
the message directly so it wraps naturally. Reserve a dedicated scroll area
for content that needs independent scrolling, such as a diff or a long table.

## Destructive confirmations

When a destructive action needs confirmation, open a modal dialog. Keep
the trigger in place. Identify the target and explain what will change.
Place Cancel first and focus it by default. Give the final action a specific
verb and destructive styling. Cancel, Esc and the close button dismiss the
dialog and restore focus to the trigger. Only explicit confirmation may
start the operation.

## Interaction and review

- Give keyboard and mouse users the same actions. Keep the focused item
  visible, restore focus on close and show hints for the current context.
- On resize, preserve identity, state and actions first. Scroll long content
  inside its region. Reserve room for a scrollbar when needed. Keep titles
  and confirmation controls outside the scrolling region.
- Compare related screens at the same terminal size, then repeat at a narrow
  size. Check short and overflowing content, long labels, hover, selection,
  focus and errors. Look for doubled insets, clipped controls and shifting
  columns. Capture color SVGs for visual review. For important alignment
  rules, compare rendered cell positions in a headless test.

See [TUI architecture](implementation/tui.md) for implementation boundaries
and [testing](implementation/testing.md) for the interaction checklist.
