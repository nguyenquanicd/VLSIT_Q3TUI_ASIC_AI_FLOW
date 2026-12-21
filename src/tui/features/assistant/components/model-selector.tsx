import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useState } from 'react'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@tui/components/ui/command'
import { Dialog, DialogContent, DialogTitle } from '@tui/components/ui/dialog'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@tui/components/ui/popover'
import { useProject } from '@tui/features/project/lib/client'
import { providers } from '@tui/features/settings/utils/fields'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { assistantFocus } from '../lib/focus-info'

type Group = { id: string; provider: string; refs: string[] }

export function ModelSelector({
  override,
  open,
  onOpenChange,
  select,
  disabled,
  home = false,
}: {
  override: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
  select: (model: string | null) => void
  disabled: boolean
  home?: boolean
}) {
  const client = useProject()
  const { width, height } = useTerminalDimensions()
  const [fallback, setFallback] = useState('')
  const [groups, setGroups] = useState<Group[]>([])
  const [notice, setNotice] = useState('')
  useOverlayFocus(open ? assistantFocus.model : null)
  useEffect(() => {
    let current = 0
    function load() {
      const version = ++current
      client.settings.get('user').then(
        (view) => {
          const ref = view.fields.find(
            (f) => f.path[0] === 'llm' && f.path[1] === 'model',
          )?.effective?.value
          if (version === current)
            setFallback(typeof ref === 'string' ? ref : '')
        },
        () => {
          if (version === current) setFallback('')
        },
      )
    }
    load()
    const off = client.subscribe((event) => {
      if (event.type === 'project.changed' && event.areas.includes('settings'))
        load()
    })
    return () => {
      current++
      off()
    }
  }, [client])
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const { signal } = controller
    async function discover() {
      setGroups([])
      setNotice('Loading models...')
      try {
        const connections = await client.connections.list({ signal })
        const failed: string[] = []
        const results = await Promise.all(
          connections.map(async (c) => {
            const refs = await client.connections
              .listModels(c.id, { signal })
              .catch(() => {
                failed.push(c.id)
                return []
              })
            return { id: c.id, provider: providers[c.provider], refs }
          }),
        )
        if (signal.aborted) return
        setGroups(results.filter((g) => g.refs.length))
        setNotice(
          failed.length
            ? `Unavailable: ${failed.join(', ')}`
            : results.some((g) => g.refs.length)
              ? ''
              : 'No models. Check Settings > Connections.',
        )
      } catch {
        if (!signal.aborted) setNotice('Unable to load connections.')
      }
    }
    void discover()
    return () => controller.abort()
  }, [open, client])
  const entries =
    1 + (notice ? 1 : 0) + groups.reduce((n, g) => n + 1 + g.refs.length, 0)
  const rows = Math.max(1, Math.min(2 * entries - 1, 13, height - 12))
  const size = {
    width: Math.max(1, Math.min(width - 4, 58)),
    height: 'auto' as const,
  }
  const picker = open && (
    <Command>
      <CommandInput placeholder="Search connections or models" />
      <CommandList height={rows}>
        <CommandEmpty>No matching models.</CommandEmpty>
        <CommandItem
          disabled={disabled}
          value="default"
          keywords={[fallback]}
          onSelect={() => select(null)}
        >{`${override === null ? cod.check : ' '} Default${fallback ? ` (${fallback})` : ''}`}</CommandItem>
        {notice && (
          <CommandItem disabled value="notice">
            {notice}
          </CommandItem>
        )}
        {groups.map((g) => (
          <CommandGroup key={g.id} heading={`${g.id} - ${g.provider}`}>
            {g.refs.map((ref) => (
              <CommandItem
                key={ref}
                disabled={disabled}
                value={ref}
                keywords={[g.provider]}
                onSelect={() => select(ref)}
              >{`${override === ref ? cod.check : ' '} ${ref.slice(g.id.length + 1)}`}</CommandItem>
            ))}
          </CommandGroup>
        ))}
      </CommandList>
    </Command>
  )
  if (home)
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent {...size} paddingY={1} gap={1}>
          <DialogTitle>Assistant model</DialogTitle>
          {picker}
        </DialogContent>
      </Dialog>
    )
  const ref = override ?? fallback
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        label="Assistant model"
        focusRing={false}
        disabled={disabled}
      >{`${ref ? ref.slice(ref.indexOf('/') + 1) : 'Select model'} ${cod.chevron_down}`}</PopoverTrigger>
      {open && <PopoverContent {...size}>{picker}</PopoverContent>}
    </Popover>
  )
}
