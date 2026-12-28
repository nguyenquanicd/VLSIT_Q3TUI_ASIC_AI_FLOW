import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@tui/components/ui/command'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from '@tui/components/ui/dialog'
import { useProject } from '@tui/features/project/lib/client'
import { providers } from '@tui/features/settings/utils/fields'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import {
  type ModelPickerTarget,
  useModelCatalog,
} from '../hooks/use-model-catalog'
import { assistantFocus } from '../lib/focus-info'
import { ConnectionSelector } from './connection-selector'

type Props = {
  override: string | null
  resolvedModel?: string | null
  target?: ModelPickerTarget
  onOpenChange: (open: boolean, target?: ModelPickerTarget) => void
  select: (model: string | null) => void
  onDiscovered: () => void
  disabled: boolean
  compact: boolean
}

export function ModelSelector({
  override,
  resolvedModel,
  target,
  onOpenChange,
  select,
  onDiscovered,
  disabled,
  compact,
}: Props) {
  const client = useProject()
  const [fallback, setFallback] = useState('')
  useOverlayFocus(
    target?.kind === 'connections'
      ? assistantFocus.connection
      : target
        ? assistantFocus.model
        : null,
  )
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
      if (
        (event.type === 'project.changed' &&
          event.areas.includes('settings')) ||
        (event.type === 'connection.changed' && event.state === 'connected')
      )
        load()
    })
    return () => {
      current++
      off()
    }
  }, [client])
  const ref = resolvedModel ?? override ?? fallback
  const slash = ref.indexOf('/')
  const connection = slash < 0 ? undefined : ref.slice(0, slash)
  const model = slash < 0 ? '' : ref.slice(slash + 1)
  const catalog = useModelCatalog(client, target, connection, onDiscovered)
  return (
    <Dialog open={!!target} onOpenChange={onOpenChange}>
      <box flexDirection="row" minWidth={0} gap={1} flexShrink={1}>
        <box maxWidth={compact ? '50%' : 20} overflow="hidden">
          <Button
            label={
              connection
                ? `Assistant connection: ${connection}`
                : 'Assistant connection'
            }
            focusRing={false}
            variant="ghost"
            disabled={disabled}
            onPress={() => onOpenChange(true, { kind: 'connections' })}
          >{`${connection ?? (compact ? 'Conn' : 'Connection')} ${cod.chevron_down}`}</Button>
        </box>
        <box minWidth={0} flexShrink={1} overflow="hidden">
          <DialogTrigger
            label="Assistant model"
            focusRing={false}
            disabled={disabled}
          >{`${model || (compact ? 'Model' : 'Select model')} ${cod.chevron_down}`}</DialogTrigger>
        </box>
      </box>
      {target && (
        <CatalogDialog
          target={target}
          activeConnection={connection}
          override={override}
          fallback={fallback}
          select={select}
          onOpenChange={onOpenChange}
          catalog={catalog}
          disabled={disabled}
        />
      )}
    </Dialog>
  )
}

function CatalogDialog({
  activeConnection,
  target,
  override,
  fallback,
  onOpenChange,
  select,
  catalog,
  disabled,
}: Pick<Props, 'onOpenChange' | 'select' | 'disabled' | 'override'> & {
  activeConnection?: string
  target: ModelPickerTarget
  fallback: string
  catalog: ReturnType<typeof useModelCatalog>
}) {
  const { width, height } = useTerminalDimensions()
  const groups = catalog?.groups ?? []
  const choosingConnection = target.kind === 'connections'
  const all = target.kind === 'all'
  const entries = choosingConnection
    ? groups.length
    : Number(all) +
      groups.reduce(
        (count, group) =>
          count +
          Number(all) +
          group.refs.length +
          Number(group.status !== 'ready' || !group.refs.length),
        0,
      )
  const rows = Math.max(1, Math.min(2 * entries - 1, 13, height - 10))
  const empty =
    catalog?.error ||
    (!catalog ? 'Loading connections...' : 'No matching connections.')
  return (
    <DialogContent
      width={Math.max(1, Math.min(width - 4, 58))}
      height="auto"
      paddingY={1}
      gap={1}
    >
      <DialogTitle>
        {choosingConnection
          ? 'Assistant connection'
          : target.kind === 'connection'
            ? `Models: ${target.connection.id}`
            : 'Assistant model'}
      </DialogTitle>
      {choosingConnection ? (
        <ConnectionSelector
          connections={groups.map((group) => group.connection)}
          current={activeConnection}
          empty={empty}
          rows={rows}
          disabled={disabled}
          select={(connection) =>
            onOpenChange(true, { kind: 'connection', connection })
          }
        />
      ) : (
        <Command
          key={target.kind === 'connection' ? target.connection.id : 'all'}
        >
          <CommandInput
            placeholder={all ? 'Search connections or models' : 'Search models'}
          />
          <CommandList height={rows}>
            <CommandEmpty>No matching models.</CommandEmpty>
            {all && (
              <CommandItem
                disabled={disabled}
                value="default"
                keywords={[fallback]}
                onSelect={() => select(null)}
              >{`${override === null ? cod.check : ' '} Default${fallback ? ` (${fallback})` : ''}`}</CommandItem>
            )}
            {(!catalog || catalog.error || !groups.length) && (
              <CommandItem disabled value="notice">
                {catalog?.error ??
                  (catalog
                    ? 'No models. Check Settings > Connections.'
                    : 'Loading models...')}
              </CommandItem>
            )}
            {groups.map(({ connection: { id, provider }, refs, status }) => (
              <CommandGroup
                key={id}
                heading={all ? `${id} - ${providers[provider]}` : undefined}
              >
                {refs.map((ref) => (
                  <CommandItem
                    key={ref}
                    disabled={disabled}
                    value={ref}
                    keywords={[providers[provider]]}
                    onSelect={() => select(ref)}
                  >{`${override === ref ? cod.check : ' '} ${ref.slice(id.length + 1)}`}</CommandItem>
                ))}
                {(status !== 'ready' || !refs.length) && (
                  <CommandItem disabled value={`notice:${id}`}>
                    {status === 'loading'
                      ? `Refreshing ${id}...`
                      : status === 'failed'
                        ? `Could not refresh ${id}.`
                        : `No models for ${id}.`}
                  </CommandItem>
                )}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      )}
    </DialogContent>
  )
}
