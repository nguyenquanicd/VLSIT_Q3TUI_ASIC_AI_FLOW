import { useEffect, useRef, useState } from 'react'
import { Button, type ButtonHandle } from '@tui/components/ui/button'
import { RadioGroup, RadioGroupItem } from '@tui/components/ui/radio-group'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { AssistantPermissionRule } from '../../../../api/assistant'
import { ApiError } from '../../../../api/error'
import type { SettingPath } from '../../../../api/settings'
import type { Settings } from '../hooks/use-settings'
import { permissionRuleFocus } from '../lib/focus-info'
import { display, key, layers } from '../utils/fields'

const path: SettingPath = ['assistant', 'permissions']

function PermissionMode({ state: s }: { state: Settings }) {
  const theme = useTheme()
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
  return (
    <box flexShrink={0}>
      <box flexDirection="row" justifyContent="space-between" flexWrap="wrap">
        <text fg={draft ? theme.primary : theme.foreground}>
          {draft ? 'Permissions *' : 'Permissions'}
        </text>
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
      <text fg={theme.mutedForeground}>
        When the Assistant asks before acting.
      </text>
      <RadioGroup
        orientation="horizontal"
        value={String(value ?? inherited?.value ?? 'ask')}
        onValueChange={(next) => s.edit(path, next)}
        disabled={s.disabled}
      >
        <RadioGroupItem value="ask" label="Ask" focusRing={false} />
        <RadioGroupItem value="full" label="Full" focusRing={false} />
      </RadioGroup>
      <text fg={theme.mutedForeground}>
        Full runs risky actions without asking. Only you can trust code, manage
        credentials, change permissions or raise budgets.
      </text>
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
    </box>
  )
}

function SavedRules({ state: s }: { state: Settings }) {
  const { client, observer } = s
  const theme = useTheme()
  const { setFocusInfo } = useFocusInfo()
  const [rules, setRules] = useState<AssistantPermissionRule[]>()
  const [loadError, setLoadError] = useState('')
  const [removeError, setRemoveError] = useState<{ id: string; text: string }>()
  const [removing, setRemoving] = useState<string>()
  const [version, reload] = useState(0)
  const buttons = useRef(new Map<string, ButtonHandle>())
  const next = useRef<string>(undefined)

  // biome-ignore lint/correctness/useExhaustiveDependencies: Events and removals request a fresh read.
  useEffect(() => {
    let request: AbortController | undefined
    async function load() {
      request?.abort()
      request = new AbortController()
      const { signal } = request
      try {
        const list = await client.assistant.listPermissionRules({ signal })
        if (signal.aborted) return
        setRules(list)
        setLoadError('')
      } catch {
        if (!signal.aborted) setLoadError('Unable to load saved rules.')
      }
    }
    const stop = client.subscribe((event) => {
      if (
        (event.type === 'connection.changed' && event.state === 'connected') ||
        (event.type === 'project.changed' && event.areas.includes('assistant'))
      )
        void load()
    })
    void load()
    return () => {
      request?.abort()
      stop()
    }
  }, [client, version])

  useEffect(() => {
    const id = next.current
    if (!id || removing) return
    next.current = undefined
    buttons.current.get(id)?.focus()
  }, [removing])

  async function remove(id: string) {
    if (observer || removing || !rules) return
    const index = rules.findIndex((rule) => rule.id === id)
    const neighbor = rules[index + 1] ?? rules[index - 1]
    setRemoving(id)
    setRemoveError(undefined)
    try {
      await client.assistant.removePermissionRule(id)
      setRules((old) => old?.filter((rule) => rule.id !== id))
      next.current = neighbor?.id
    } catch (cause) {
      // Another client may have removed it first.
      if (cause instanceof ApiError && cause.code === 'NOT_FOUND') {
        setRules((old) => old?.filter((rule) => rule.id !== id))
        next.current = neighbor?.id
      } else {
        next.current = id
        setRemoveError({
          id,
          text:
            cause instanceof Error ? cause.message : 'Unable to remove rule.',
        })
      }
    } finally {
      setRemoving(undefined)
      reload((value) => value + 1)
    }
  }

  return (
    <box flexShrink={0}>
      <text>Saved rules</text>
      <text fg={theme.mutedForeground}>
        Actions allowed without asking in this project.
      </text>
      {loadError && <text fg={theme.destructive}>{loadError}</text>}
      {!rules ? (
        !loadError && <text>Loading rules...</text>
      ) : !rules.length ? (
        <text fg={theme.mutedForeground}>
          No saved rules. Always allow on a request adds one.
        </text>
      ) : (
        rules.map((rule) => (
          <box key={rule.id} flexShrink={0}>
            <box flexDirection="row" gap={1}>
              <text
                flexGrow={1}
                flexBasis={0}
                minWidth={0}
                wrapMode="word"
              >{`${rule.action}: ${rule.pattern}`}</text>
              <text flexShrink={0} fg={theme.mutedForeground}>
                {new Date(rule.createdAt).toLocaleDateString()}
              </text>
              {!observer && (
                <Button
                  ref={(handle) => {
                    if (handle) buttons.current.set(rule.id, handle)
                    else buttons.current.delete(rule.id)
                  }}
                  variant="ghost"
                  icon={cod.close}
                  label={`Remove rule ${rule.pattern}`}
                  focusRing={false}
                  disabled={!!removing}
                  onFocus={() =>
                    setFocusInfo(permissionRuleFocus(rule.pattern))
                  }
                  onPress={() => void remove(rule.id)}
                />
              )}
            </box>
            {removeError?.id === rule.id && (
              <text fg={theme.destructive}>{removeError.text}</text>
            )}
          </box>
        ))
      )}
    </box>
  )
}

/** Assistant permission mode and the rules saved by Always allow. */
export function Permissions({ state }: { state: Settings }) {
  return (
    <box gap={1} flexShrink={0}>
      <PermissionMode state={state} />
      <SavedRules state={state} />
    </box>
  )
}
