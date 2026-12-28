import type { BoxRenderable } from '@opentui/core'
import { useRenderer, useTerminalDimensions } from '@opentui/react'
import { useCallback, useLayoutEffect, useRef } from 'react'
import {
  Command,
  CommandInput,
  CommandItem,
  CommandList,
} from '@tui/components/ui/command'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@tui/components/ui/dialog'
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import type { useReasoning } from '../hooks/use-reasoning'
import { assistantFocus } from '../lib/focus-info'

export function ReasoningSelector({
  value,
  open,
  available,
  onOpenChange,
  select,
  disabled,
  compact = false,
}: ReturnType<typeof useReasoning> & { disabled: boolean; compact?: boolean }) {
  const renderer = useRenderer()
  const { prompt } = usePanels()
  const trigger = useRef<BoxRenderable>(null)
  useOverlayFocus(open ? assistantFocus.reasoning : null)
  const level = value?.variant ?? 'Default'
  const restorePrompt = useCallback(() => {
    for (let node = renderer.currentFocusedRenderable; node; node = node.parent)
      if (node === trigger.current) {
        prompt.current?.focus()
        break
      }
  }, [prompt, renderer])
  useLayoutEffect(() => {
    if (available) return
    // A confirmed reset can leave no available choices. Move focus only if
    // this now-disabled trigger owned it.
    restorePrompt()
  }, [available, restorePrompt])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <box ref={trigger} minWidth={0} overflow="hidden">
        <DialogTrigger
          label="Assistant reasoning"
          focusRing={false}
          disabled={disabled || !available}
        >
          {`${compact ? '' : 'Reasoning: '}${level} ${cod.chevron_down}`}
        </DialogTrigger>
      </box>
      {open && value && (
        <ReasoningOptions
          value={value}
          disabled={disabled}
          select={(variant) => void select(variant, restorePrompt)}
        />
      )}
    </Dialog>
  )
}

function ReasoningOptions({
  value,
  disabled,
  select,
}: {
  value: NonNullable<ReturnType<typeof useReasoning>['value']>
  disabled: boolean
  select: (variant: string | null) => void
}) {
  const { width, height } = useTerminalDimensions()
  const options = [null, ...value.variants]
  const stale =
    value.variant !== null && !value.variants.includes(value.variant)
  const rows = Math.max(1, Math.min(2 * options.length - 1, 11, height - 12))
  return (
    <DialogContent
      width={Math.max(1, Math.min(width - 4, 42))}
      height="auto"
      paddingY={1}
      gap={1}
    >
      <DialogTitle>Assistant reasoning</DialogTitle>
      <DialogDescription>
        {stale
          ? 'Saved level unavailable. Choose Default to reset.'
          : 'Applies to the next turn.'}
      </DialogDescription>
      <Command defaultValue={JSON.stringify(stale ? null : value.variant)}>
        <CommandInput placeholder="Search reasoning levels" />
        <CommandList height={rows}>
          {options.map((variant) => (
            <CommandItem
              key={JSON.stringify(variant)}
              value={JSON.stringify(variant)}
              disabled={disabled}
              onSelect={() => select(variant)}
            >{`${value.variant === variant ? cod.check : ' '} ${variant ?? 'Default'}`}</CommandItem>
          ))}
        </CommandList>
      </Command>
    </DialogContent>
  )
}
