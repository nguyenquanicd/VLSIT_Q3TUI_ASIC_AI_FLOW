import { ScrollArea } from '@tui/components/ui/scroll-area'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { ToolCallDetails as Call } from '../../../../api/tools'
import { cell } from '../utils/tool-call'

export function ToolCallDetails({ call }: { call: Call }) {
  const theme = useTheme()
  const fields = {
    Call: call.id,
    'Retry of': call.retryOf,
    Step: call.stepId,
    Tool: call.tool,
    Worktree: call.worktree,
    Status: call.status,
    'Wait reason': call.waitReason,
    'Parser error': call.parseError,
    Diagnostics: call.diagnostics?.length
      ? call.diagnostics
          .map((d) =>
            [d.severity, d.file, d.line, d.message]
              .filter((v) => v != null)
              .join(': '),
          )
          .join('\n')
      : undefined,
    Progress: call.progress ?? 'Unknown',
    'Status at': call.statusAt,
    'Last log': call.lastLogAt ?? 'N/A',
    'CPU (cores)': cell(call, 'cpuCores'),
    RAM: cell(call, 'ramBytes'),
    Read: cell(call, 'readBytesPerSecond'),
    Write: cell(call, 'writeBytesPerSecond'),
    Started: call.startedAt,
    Ended: call.endedAt,
    'Exit code': call.exitCode,
    Errors: call.errors ?? 'N/A',
    Warnings: call.warnings ?? 'N/A',
    Invocation: call.taskInvocationId,
    Execution: call.executionId,
  }
  return (
    <ScrollArea label="Call details" focusRing={false}>
      <box flexShrink={0}>
        {Object.entries(fields).map(
          ([label, value]) =>
            value != null && (
              <box key={label} flexDirection="row" flexShrink={0}>
                <text width={15} fg={theme.mutedForeground}>
                  {label}
                </text>
                <text selectable flexShrink={1}>
                  {String(value)}
                </text>
              </box>
            ),
        )}
      </box>
    </ScrollArea>
  )
}
