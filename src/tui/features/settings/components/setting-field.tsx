import { useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@tui/components/ui/command'
import { Input } from '@tui/components/ui/input'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@tui/components/ui/popover'
import { TableCell, TableRow } from '@tui/components/ui/table'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { SettingPath } from '../../../../api/settings'
import type { Settings } from '../hooks/use-settings'
import { modelPickerFocus } from '../lib/focus-info'
import { display, key, layers, providers } from '../utils/fields'
export function SettingField({
  state: s,
  path,
  label,
  description,
}: {
  state: Settings
  path: SettingPath
  label: string
  description?: string
}) {
  const theme = useTheme()
  const { width, height } = s.terminal
  const model = path[0] === 'llm' && path[1] === 'model'
  const [open, setOpen] = useState(false)
  const showPicker = model && open && !s.disabled
  useOverlayFocus(showPicker ? modelPickerFocus : null)
  const listHeight = Math.max(2, Math.min(10, height - 15))
  const field = s.view?.fields.find((f) => key(f.path) === key(path))
  const draft = s.find(path)
  const value = draft ? draft.value : field?.value
  const inherited = field?.inherited
  const higher =
    field?.effective &&
    field.effective.source !== s.layer &&
    field.effective.source !== inherited?.source
      ? field.effective
      : undefined
  const error = s.errors(path)
  const clearable =
    path[0] === 'tools' && ['parse', 'cwd', 'setup_script'].includes(path[2])
  const details = (
    <>
      {value === undefined && inherited && (
        <text fg={theme.mutedForeground}>
          Inherited from {layers[inherited.source]}
        </text>
      )}
      {higher && (
        <text
          fg={theme.mutedForeground}
        >{`Overridden by ${layers[higher.source]} · ${display(higher.value)}`}</text>
      )}
      {error && <text fg={theme.destructive}>{error}</text>}
    </>
  )
  if (path[0] === 'tools' && path[2] === 'env') {
    return (
      <>
        <TableRow>
          <TableCell>{draft ? `${label} *` : label}</TableCell>
          <TableCell>
            <Input
              label={label}
              focusRing={false}
              disabled={s.disabled}
              value={display(value)}
              placeholder={inherited ? display(inherited.value) : 'Unset'}
              onValueChange={(v) => s.edit(path, v)}
            />
          </TableCell>
          <TableCell width={6}>
            {value !== undefined && !s.observer && (
              <Button
                variant="ghost"
                icon={cod.close}
                label={`Remove ${label} override`}
                disabled={s.disabled}
                onPress={() => s.edit(path, undefined)}
              />
            )}
          </TableCell>
        </TableRow>
        {details}
      </>
    )
  }
  return (
    <box flexShrink={0}>
      <box flexDirection="row" justifyContent="space-between" flexWrap="wrap">
        <text fg={draft ? theme.primary : theme.foreground}>
          {label}
          {draft ? ' *' : ''}
        </text>
        <box flexDirection="row" gap={1}>
          {clearable && value !== null && (
            <Button
              focusRing={false}
              variant="ghost"
              disabled={s.disabled}
              onPress={() => s.edit(path, null)}
            >
              Clear
            </Button>
          )}
          {value !== undefined && (
            <Button
              focusRing={false}
              variant="ghost"
              disabled={s.disabled}
              onPress={() => s.edit(path, undefined)}
            >
              Use inherited value
            </Button>
          )}
        </box>
      </box>
      {description && <text fg={theme.mutedForeground}>{description}</text>}
      <box flexDirection="row" gap={1}>
        <box flexGrow={1} flexBasis={0}>
          <Input
            autoFocus={s.focusPath === key(path)}
            label={label}
            disabled={s.disabled}
            focusRing={false}
            value={value === null ? '' : display(value)}
            width={description && path[0] !== 'llm' ? 16 : '100%'}
            placeholder={
              value === null
                ? 'Cleared'
                : inherited
                  ? display(inherited.value)
                  : 'Unset'
            }
            onValueChange={(v) => s.edit(path, v)}
          />
        </box>
        {model && (
          <Popover open={showPicker} onOpenChange={setOpen}>
            <PopoverTrigger
              label="Browse models"
              focusRing={false}
              disabled={s.disabled}
            >{`Browse ${cod.chevron_down}`}</PopoverTrigger>
            {showPicker && (
              <PopoverContent
                width={Math.max(1, Math.min(width - 4, 58))}
                height={listHeight + 7}
              >
                <Command>
                  <CommandInput placeholder="Search connections or models" />
                  <CommandList height={listHeight}>
                    <CommandEmpty>
                      {s.loadingModels
                        ? 'Loading models...'
                        : s.models.length
                          ? 'No matching models.'
                          : 'No models available.'}
                    </CommandEmpty>
                    {s.connections.map((c) => {
                      const refs = s.models.filter((ref) =>
                        ref.startsWith(`${c.id}/`),
                      )
                      const provider = providers[c.provider]
                      return (
                        refs.length > 0 && (
                          <CommandGroup
                            key={c.id}
                            heading={`${c.id} - ${provider}`}
                          >
                            {refs.map((ref) => (
                              <CommandItem
                                key={ref}
                                value={ref}
                                keywords={[provider]}
                                onSelect={(next) => {
                                  s.edit(path, next)
                                  setOpen(false)
                                }}
                              >
                                {`${ref === (value ?? inherited?.value) ? cod.check : ' '} ${ref.slice(c.id.length + 1)}`}
                              </CommandItem>
                            ))}
                          </CommandGroup>
                        )
                      )
                    })}
                  </CommandList>
                </Command>
              </PopoverContent>
            )}
          </Popover>
        )}
      </box>
      {model && s.loadingModels && (
        <text fg={theme.mutedForeground}>Loading models...</text>
      )}
      {model && s.failedModels.length > 0 && (
        <box flexDirection="row" gap={1} flexWrap="wrap">
          <text
            fg={theme.destructive}
          >{`Could not load models from ${s.failedModels.join(', ')}.`}</text>
          <Button variant="ghost" onPress={s.retryModels}>
            Retry
          </Button>
        </box>
      )}
      {model &&
        !s.loadingModels &&
        !s.failedModels.length &&
        !s.models.length && (
          <text fg={theme.mutedForeground}>
            {s.connections.length
              ? 'No models returned. Enter a reference manually.'
              : 'Configure connections in User.'}
          </text>
        )}
      {details}
    </box>
  )
}
