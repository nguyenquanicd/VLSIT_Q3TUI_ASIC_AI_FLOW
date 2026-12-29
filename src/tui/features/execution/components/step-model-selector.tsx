import { useRenderer, useTerminalDimensions } from '@opentui/react'
import { useLayoutEffect, useRef, useState } from 'react'
import { Button, type ButtonHandle } from '@tui/components/ui/button'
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
  DialogDescription,
  DialogTitle,
} from '@tui/components/ui/dialog'
import {
  type ModelPickerTarget,
  useModelCatalog,
} from '@tui/features/assistant/hooks/use-model-catalog'
import { useProject } from '@tui/features/project/lib/client'
import { providers } from '@tui/features/settings/utils/fields'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { FlowKey } from '../../../../api/common'
import type {
  StepModelSelection,
  StepModelState,
  StepModelTarget,
} from '../../../../api/execution'
import { sameStepSelection, useStepModel } from '../hooks/use-step-model'
import { executionFocus } from '../lib/focus-info'

type PickerTarget = ModelPickerTarget | { kind: 'reasoning' }
const ignoreDiscovery = () => {}

export function StepModelSelector({
  executionId,
  stepId,
  flow,
  readOnly,
}: {
  executionId?: string
  stepId: StepModelTarget['stepId']
  flow: FlowKey
  readOnly: boolean
}) {
  const client = useProject()
  const theme = useTheme()
  const { width, height } = useTerminalDimensions()
  const state = useStepModel(executionId, stepId, flow, readOnly)
  const { value, model, editable, ready, variants } = state
  const renderer = useRenderer()
  const modelTrigger = useRef<ButtonHandle>(null)
  const resetTrigger = useRef<ButtonHandle>(null)
  const restoreReset = useRef(false)
  useLayoutEffect(() => {
    if (!ready || !restoreReset.current) return
    restoreReset.current = false
    if (!renderer.currentFocusedRenderable)
      (value?.selection ? resetTrigger : modelTrigger).current?.focus()
  }, [ready, renderer, value])
  const [picker, setPicker] = useState<{
    target: PickerTarget
    base: StepModelState
  }>()
  const [query, setQuery] = useState('')
  const current =
    !!value &&
    !!picker &&
    editable &&
    !state.readError &&
    value.executionId === picker.base.executionId &&
    value.stepId === picker.base.stepId &&
    value.capturedModel === picker.base.capturedModel &&
    sameStepSelection(value.selection, picker.base.selection)
  // Keep the overlay mounted during its own write so focus can return once
  // the trigger becomes enabled again. Discard a picker whose prior value changed.
  const target =
    current || (editable && state.saving) ? picker?.target : undefined
  useLayoutEffect(() => {
    if (picker && !target) setPicker(undefined)
  }, [picker, target])

  const slash = model?.indexOf('/') ?? -1
  const connection = slash < 0 ? undefined : model?.slice(0, slash)
  const modelName = slash < 0 ? model : model?.slice(slash + 1)
  const variant = value?.selection?.variant ?? null
  const canReason = !!variants && (variants.length > 0 || variant !== null)
  const catalog = useModelCatalog(
    client,
    target?.kind === 'reasoning' ? undefined : target,
    connection,
    ignoreDiscovery,
  )
  const label =
    target?.kind === 'connections'
      ? 'Connection'
      : target?.kind === 'reasoning'
        ? 'Reasoning'
        : 'Model'
  // Filter once: rendered command items, keyboard selection and the status
  // hints all use the same choices. TCN still owns navigation and activation.
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean)
  const matches = (text: string) =>
    terms.every((term) => text.toLocaleLowerCase().includes(term))
  const levels = [null, ...(variants ?? [])].filter((level) =>
    matches(level ?? 'Default'),
  )
  const groups =
    catalog?.groups
      .map((group) => ({
        ...group,
        refs: group.refs.filter((ref) =>
          matches(`${ref} ${providers[group.connection.provider]}`),
        ),
      }))
      .filter(({ connection, refs }) =>
        target?.kind === 'connections'
          ? matches(`${connection.id} ${providers[connection.provider]}`)
          : !terms.length || refs.length > 0,
      ) ?? []
  const entries =
    target?.kind === 'connections'
      ? groups.length
      : target?.kind === 'reasoning'
        ? levels.length
        : groups.reduce(
            (count, group) =>
              count +
              Number(target?.kind === 'all') +
              group.refs.length +
              Number(
                !terms.length &&
                  (group.status !== 'ready' || !group.refs.length),
              ),
            0,
          )
  const rows = Math.max(1, Math.min(2 * entries - 1, 13, height - 12))
  const choices =
    target?.kind === 'reasoning'
      ? canReason && levels.length > 0
      : target?.kind === 'connections'
        ? groups.length > 0
        : groups.some((group) => group.refs.length > 0)
  useOverlayFocus(
    target
      ? executionFocus.stepModel(label, choices && ready && current)
      : null,
  )

  function open(next: PickerTarget) {
    if (!ready || !value || !state.canEdit(value)) return
    setQuery('')
    setPicker({ target: next, base: value })
  }

  async function choose(selection: StepModelSelection | null) {
    if (!picker || !current || !ready || !value) return
    await state.save(value, selection)
    setPicker((active) => (active === picker ? undefined : active))
  }

  return (
    <box flexShrink={0} alignItems="flex-start">
      <text>
        <strong>STEP model</strong>
      </text>
      <text fg={theme.mutedForeground}>
        {!executionId
          ? 'No execution selected.'
          : value
            ? value.selection
              ? 'Override for this execution only'
              : 'Captured workflow model'
            : state.pending
              ? 'Loading step model selection…'
              : 'Step model selection unavailable'}
      </text>
      {value && (
        <>
          {(
            [
              ['Connection', connection ?? 'Not set', 'connections', true],
              ['Model', modelName ?? 'Not set', 'all', true],
              ['Reasoning', variant ?? 'Default', 'reasoning', canReason],
            ] as const
          ).map(([name, display, kind, available]) =>
            editable ? (
              <Button
                key={kind}
                id={`step-model-${kind}`}
                ref={kind === 'all' ? modelTrigger : undefined}
                label={`STEP ${name.toLowerCase()}`}
                variant="ghost"
                paddingX={0}
                focusRing={false}
                disabled={(!ready && !state.preserveFocus) || !available}
                onPress={() => open({ kind })}
              >
                {`${name}: ${display}${available ? ` ${cod.chevron_down}` : ''}`}
              </Button>
            ) : (
              <text key={kind}>{`${name}: ${display}`}</text>
            ),
          )}
          {!editable && <text fg={theme.mutedForeground}>Read only</text>}
          {editable && value.selection && (
            <Button
              id="step-model-reset"
              ref={resetTrigger}
              variant="secondary"
              paddingX={0}
              focusRing={false}
              disabled={!ready && !state.preserveFocus}
              onPress={() => {
                if (!ready || !state.canEdit(value)) return
                restoreReset.current = true
                void state.save(value, null)
              }}
            >
              Use workflow model
            </Button>
          )}
          {editable && model && !variants && !state.readError && (
            <text fg={theme.mutedForeground}>
              {state.variantsFailed
                ? 'Could not load reasoning levels.'
                : 'Checking reasoning levels…'}
            </text>
          )}
        </>
      )}
      {state.saving && (
        <text fg={theme.mutedForeground}>Saving STEP model…</text>
      )}
      {value && state.pending && !state.saving && (
        <text fg={theme.mutedForeground}>Refreshing STEP model…</text>
      )}
      {state.writeError && (
        <text fg={theme.destructive}>{state.writeError}</text>
      )}
      {state.readError && (
        <>
          <text fg={theme.destructive}>{state.readError}</text>
          {client.connectionState === 'connected' && (
            <Button
              variant="secondary"
              paddingX={0}
              onPress={() => void state.reload()}
            >
              Reload STEP model
            </Button>
          )}
        </>
      )}
      <Dialog
        open={!!target}
        onOpenChange={(open) => !open && setPicker(undefined)}
      >
        {target && (
          <DialogContent
            width={Math.max(1, Math.min(width - 4, 58))}
            height="auto"
            paddingY={1}
            gap={1}
          >
            <DialogTitle>
              {target.kind === 'connection'
                ? `STEP models: ${target.connection.id}`
                : `STEP ${label.toLowerCase()}`}
            </DialogTitle>
            <DialogDescription>
              {label === 'Reasoning'
                ? variant && variants && !variants.includes(variant)
                  ? 'Saved level unavailable. Choose Default to reset.'
                  : 'For this execution only.'
                : 'Changing models resets reasoning to Default.'}
            </DialogDescription>
            {target.kind === 'connections' ? (
              <Command shouldFilter={false} defaultValue={connection}>
                <CommandInput
                  value={query}
                  onValueChange={setQuery}
                  placeholder="Search connections"
                />
                <CommandList height={rows}>
                  <CommandEmpty>
                    {catalog?.error ??
                      (catalog
                        ? 'No matching connections.'
                        : 'Loading connections…')}
                  </CommandEmpty>
                  {groups.map(({ connection: option }) => (
                    <CommandItem
                      key={option.id}
                      value={option.id}
                      disabled={!ready || !current}
                      onSelect={() => {
                        if (!ready || !current || !state.canEdit(value)) return
                        setQuery('')
                        setPicker({
                          target: { kind: 'connection', connection: option },
                          base: value,
                        })
                      }}
                    >{`${option.id === connection ? cod.check : ' '} ${option.id} - ${providers[option.provider]}`}</CommandItem>
                  ))}
                </CommandList>
              </Command>
            ) : target.kind === 'reasoning' ? (
              <Command
                shouldFilter={false}
                defaultValue={JSON.stringify(variant)}
              >
                <CommandInput
                  value={query}
                  onValueChange={setQuery}
                  placeholder="Search reasoning levels"
                />
                <CommandList height={rows}>
                  <CommandEmpty>No matching reasoning levels.</CommandEmpty>
                  {levels.map((level) => (
                    <CommandItem
                      key={JSON.stringify(level)}
                      value={JSON.stringify(level)}
                      disabled={!ready || !current || !canReason}
                      onSelect={() => {
                        if (model && variant !== level)
                          void choose({ model, variant: level })
                        else setPicker(undefined)
                      }}
                    >{`${variant === level ? cod.check : ' '} ${level ?? 'Default'}`}</CommandItem>
                  ))}
                </CommandList>
              </Command>
            ) : (
              <Command
                key={
                  target.kind === 'connection' ? target.connection.id : 'all'
                }
                shouldFilter={false}
                defaultValue={model ?? undefined}
              >
                <CommandInput
                  value={query}
                  onValueChange={setQuery}
                  placeholder="Search models"
                />
                <CommandList height={rows}>
                  <CommandEmpty>
                    {catalog?.error ??
                      (!catalog
                        ? 'Loading models…'
                        : terms.length
                          ? catalog.groups.some(
                              (group) => group.status === 'loading',
                            )
                            ? 'Refreshing models…'
                            : 'No matching models.'
                          : 'No models. Check Settings > Connections.')}
                  </CommandEmpty>
                  {groups.map(
                    ({ connection: { id, provider }, refs, status }) => (
                      <CommandGroup
                        key={id}
                        heading={
                          target.kind === 'all'
                            ? `${id} - ${providers[provider]}`
                            : undefined
                        }
                      >
                        {refs.map((ref) => (
                          <CommandItem
                            key={ref}
                            value={ref}
                            keywords={[providers[provider]]}
                            disabled={!ready || !current}
                            onSelect={() => {
                              if (ref === model) setPicker(undefined)
                              else void choose({ model: ref, variant: null })
                            }}
                          >{`${model === ref ? cod.check : ' '} ${ref.slice(id.length + 1)}`}</CommandItem>
                        ))}
                        {!terms.length &&
                          (status !== 'ready' || !refs.length) && (
                            <CommandItem disabled value={`notice:${id}`}>
                              {status === 'loading'
                                ? `Refreshing ${id}…`
                                : status === 'failed'
                                  ? `Could not refresh ${id}.`
                                  : `No models for ${id}.`}
                            </CommandItem>
                          )}
                      </CommandGroup>
                    ),
                  )}
                </CommandList>
              </Command>
            )}
          </DialogContent>
        )}
      </Dialog>
    </box>
  )
}
