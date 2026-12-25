import { useTerminalDimensions } from '@opentui/react'
import { useEffect } from 'react'
import { usePathname } from 'tcn-router/navigation'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@tui/components/ui/tooltip'
import { useExecutionContext } from '@tui/features/execution/hooks/use-execution-controls'
import {
  executionDetails,
  executionStatus,
  stepStatus,
} from '@tui/features/execution/lib/step-status'
import { ProblemCounts } from '@tui/features/problems/components/problem-counts'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import type { Shortcut } from '@tui/lib/keymap'
import { Pressable } from '@tui/lib/ui/pressable'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { formatShortcut } from '@tui/utils/format-shortcut'
import { usePanels } from '../hooks/use-panels'
import { FocusBreadcrumb } from './focus-breadcrumb'
import { KeyHints } from './key-hints'

function suffix(value: string, width: number) {
  if (Bun.stringWidth(value) <= width) return value
  let result = ''
  for (const char of Array.from(value).reverse()) {
    if (Bun.stringWidth(char + result) >= width) break
    result = char + result
  }
  return `…${result}`
}

function hintWidth({ key, label }: Shortcut) {
  // Two key caps and the gap before the action.
  return Bun.stringWidth(formatShortcut(key)) + 3 + Bun.stringWidth(label)
}

function fitPath(path: readonly string[], width: number) {
  if (width < 1) return []
  if (Bun.stringWidth(path.join(' › ')) <= width) return path
  const last = path.at(-1) ?? ''
  if (path.length > 1 && width >= 5) return ['…', suffix(last, width - 4)]
  return [suffix(last, width)]
}

const permissionLabel = 'Permission needed'

export function StatusBar({ openRequest }: { openRequest: () => void }) {
  const {
    permission,
    setStatusTipOpen,
    managerBottom,
    setManagerBottom,
    bottomOpen,
    setBottomOpen,
    problems,
    bottomTab,
    setBottomTab,
  } = usePanels()
  const pathname = usePathname()
  const execution = pathname === '/execution'
  const manager = pathname === '/flow-manager'
  const problemsOpen = manager
    ? managerBottom === 'Problems'
    : execution
      ? bottomTab === 'Problems'
      : bottomOpen
  function toggleProblems() {
    if (manager) setManagerBottom(problemsOpen ? null : 'Problems')
    else if (execution) setBottomTab(problemsOpen ? null : 'Problems')
    else setBottomOpen(!bottomOpen)
  }
  const theme = useTheme()
  const { width } = useTerminalDimensions()
  const { path, hints } = useFocusInfo()
  const { status } = useExecutionContext()
  const flow = typeof status === 'object' ? status : null
  const id = flow?.summary.id
  useEffect(() => {
    if (!id) setStatusTipOpen(false)
  }, [id, setStatusTipOpen])
  const mark = flow ? executionStatus[flow.summary.status] : null
  const progress = flow?.summary.progress
  const label =
    mark && progress
      ? `${mark.label} ${progress.completed}/${progress.total}`
      : status === 'unavailable'
        ? 'Unavailable'
        : status === 'loading'
          ? 'Loading…'
          : 'Ready'
  const icon = mark?.icon ?? (status === 'unavailable' ? '!' : '●')
  const statusWidth = 1 + Bun.stringWidth(`${icon} ${label}`) + (flow ? 1 : 0)
  // TooltipTrigger already supplies the trailing cell before Problems.
  const errors = problems.items.filter((p) => p.severity === 'error').length
  const warnings = problems.items.filter((p) => p.severity === 'warning').length
  const counterWidth =
    7 + String(errors).length + String(warnings).length + (flow ? 0 : 1)
  // Icon, space and padding around the label, plus the gap after it. A waiting
  // request takes priority over the problem counters.
  const permissionWidth = permission.needed
    ? Bun.stringWidth(permissionLabel) + 5
    : 0
  const showCounts = width >= statusWidth + permissionWidth + counterWidth + 3
  // Status, padded counters, and the gaps before the path and hints.
  const fixed =
    statusWidth + (showCounts ? counterWidth : 0) + permissionWidth + 2 + 1
  const first = hints[0] ? hintWidth(hints[0]) : 0
  const available = width - fixed
  const items = fitPath(
    path,
    available >= first + 5 ? available - first : available,
  )
  let remaining = available - Bun.stringWidth(items.join(' › '))
  const visible: Shortcut[] = []
  for (const hint of hints) {
    const size = hintWidth(hint) + (visible.length ? 1 : 0)
    if (size > remaining) break
    visible.push(hint)
    remaining -= size
  }
  return (
    <box
      id="statusbar"
      height={1}
      flexShrink={0}
      flexDirection="row"
      gap={1}
      overflow="hidden"
      backgroundColor={theme.card}
    >
      <box flexDirection="row" flexShrink={0} gap={flow ? 0 : 1}>
        {flow && mark ? (
          <Tooltip onOpenChange={setStatusTipOpen}>
            <TooltipTrigger label="Execution status" focusRing={false}>
              <text selectable={false} fg={theme.foreground}>
                <span fg={mark.color}>{icon}</span> {label}
              </text>
            </TooltipTrigger>
            <TooltipContent width="auto">
              {executionDetails(flow.name, flow.summary)}
            </TooltipContent>
          </Tooltip>
        ) : (
          <box paddingLeft={1} flexDirection="row" gap={1} flexShrink={0}>
            <text fg={status === 'unavailable' ? theme.destructive : '#74C991'}>
              {icon}
            </text>
            <text fg={theme.foreground}>{label}</text>
          </box>
        )}
        {showCounts && (
          <ProblemCounts
            items={problems.items}
            open={problemsOpen}
            onToggle={toggleProblems}
          />
        )}
      </box>
      {permission.needed && (
        <box flexShrink={0}>
          <Pressable
            id="permission-needed"
            label={permissionLabel}
            focusRing={false}
            onPress={openRequest}
          >
            <text wrapMode="none" selectable={false} fg={theme.foreground}>
              <span fg={stepStatus.waiting.color}>
                {stepStatus.waiting.icon}
              </span>{' '}
              {permissionLabel}
            </text>
          </Pressable>
        </box>
      )}
      {items.length > 0 && <FocusBreadcrumb items={items} />}
      <KeyHints items={visible} />
    </box>
  )
}
