# Source-owned UI

Check the installed source and its props before using an example. A catalog entry does not imply the file is installed. Family IDs for `tcn add`:

| Need | Families |
| --- | --- |
| Actions and forms | button, button-group, checkbox, switch, toggle, toggle-group, radio-group, slider, field, label, input, input-group, textarea, questionnaire |
| Choices and overlays | command, combobox, select, context-menu, dropdown-menu, menubar, popover, dialog, alert-dialog, sheet, tooltip |
| Structure and navigation | accordion, collapsible, tabs, breadcrumb, pagination, sidebar, resizable, scroll-area, separator, card, item |
| Status and data | alert, badge, chart, code-block, empty, kbd, marker, message, message-scroller, progress, skeleton, spinner, table, toast, trace |

```tsx
import { Button } from '@/components/ui/button'

export function Retry({ reload }: { reload: () => void }) {
  return <Button variant="secondary" onPress={reload}>Retry</Button>
}
```

Use `onPress`, not browser `onClick`. Avoid copying Gallery implementations into business screens or importing private helpers of another family.

Run `tcn list` or `tcn list --icons`. Preview `tcn add button --dry-run`, then add only the families you need. Import from the configured UI alias. Inspect `tcn diff button` before updates. Preserve local changes and `.tcn/manifest.json`; remove application references before `tcn remove`.

Use native OpenTUI boxes and text. Compose existing controls and focus scopes. Keep component defaults in `lib/ui/styles.ts`; `tcn theme apply --preset b27GcrRo` regenerates the light/dark palette in `lib/ui/theme/colors.ts`. Review local edits before replacing colors.
