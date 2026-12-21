# Terminal input

Prefer an installed Button or Link over handling global key events. Put related controls in a FocusScope. Tab and Shift+Tab move between enabled stops; use roving focus for arrows inside a group. Give return targets stable unique IDs so history can restore them. For modals trap focus, dismiss according to the component contract and return focus to the trigger.

Enter and Space activate buttons, but Space toggles checkboxes and types into editors. Read-only editors remain reachable. Ignore releases and repeated activation; do not trigger clicks after dragging. Check clipping and scrolling in terminal cells, not browser pixels.
