import { useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@tui/components/ui/select'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { BranchReturnPolicy } from '../../../../api/settings'
import type { Settings } from '../hooks/use-settings'
import { branchPolicyFocus } from '../lib/focus-info'
import { branchPolicyPath, display, layers } from '../utils/fields'

const label = 'Branch return policy'
const options = {
  stop: 'Stop affected runs',
  keep_running: 'Keep running',
  wait: 'Wait for affected runs',
  ask: 'Ask before returning',
} satisfies Record<BranchReturnPolicy, string>

function policyLabel(value: unknown) {
  return typeof value === 'string' && Object.hasOwn(options, value)
    ? options[value as BranchReturnPolicy]
    : display(value)
}

export function BranchPolicy({ state: s }: { state: Settings }) {
  const theme = useTheme()
  const [open, setOpen] = useState(false)
  const showPicker = open && !s.disabled
  useOverlayFocus(showPicker ? branchPolicyFocus : null)
  const { draft, value, inherited, higher, error } = s.field(branchPolicyPath)
  return (
    <box flexShrink={0}>
      <box flexDirection="row" justifyContent="space-between" flexWrap="wrap">
        <text fg={draft ? theme.primary : theme.foreground}>
          {draft ? `${label} *` : label}
        </text>
        {value !== undefined && !s.observer && (
          <Button
            focusRing={false}
            variant="ghost"
            disabled={s.disabled}
            onPress={() => s.edit(branchPolicyPath, undefined)}
          >
            Use inherited value
          </Button>
        )}
      </box>
      <text fg={theme.mutedForeground}>
        What to do with affected active runs when a branch returns.
      </text>
      <Select
        value={typeof value === 'string' ? value : ''}
        onValueChange={(next) => s.edit(branchPolicyPath, next)}
        open={showPicker}
        onOpenChange={setOpen}
        disabled={s.disabled}
      >
        <SelectTrigger label={label} focusRing={false}>{`${
          policyLabel(value ?? inherited?.value) || 'Unset'
        } ${cod.chevron_down}`}</SelectTrigger>
        <SelectContent width={32} height={9}>
          {Object.entries(options).map(([value, label]) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {value === undefined && inherited && (
        <text fg={theme.mutedForeground}>
          Inherited from {layers[inherited.source]}
        </text>
      )}
      {higher && (
        <text
          fg={theme.mutedForeground}
        >{`Overridden by ${layers[higher.source]} · ${policyLabel(higher.value)}`}</text>
      )}
      {error && <text fg={theme.destructive}>{error}</text>}
    </box>
  )
}
