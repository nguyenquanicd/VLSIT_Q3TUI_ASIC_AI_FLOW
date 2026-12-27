import { useTerminalDimensions } from '@opentui/react'
import { useLayoutEffect, useRef, useState } from 'react'
import { Button, type ButtonHandle } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { Input } from '@tui/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@tui/components/ui/select'
import { Switch } from '@tui/components/ui/switch'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { Settings } from '../hooks/use-settings'
import { deleteConnectionFocus } from '../lib/focus-info'
import {
  type ProviderDraft,
  providers,
  type SubscriptionSignIn,
} from '../utils/fields'
import { ApiKeyInput } from './api-key-input'
import { SignInPicker } from './sign-in-picker'

export function Connections({ state: s }: { state: Settings }) {
  const theme = useTheme()
  const id = s.connection
  const [name, setName] = useState('')
  const [advanced, setAdvanced] = useState(false)
  const [replaceKey, setReplaceKey] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const signInButton = useRef<ButtonHandle>(null)
  const restoreSignIn = useRef(false)
  const { width } = useTerminalDimensions()
  useOverlayFocus(deleting ? deleteConnectionFocus : null)
  const [draft, setDraft] = useState<ProviderDraft>()
  const info = s.connections.find((c) => c.id === id)
  const pending = s.waiting || info?.status === 'connecting'
  useLayoutEffect(() => {
    if (!pending && !s.disabled && restoreSignIn.current) {
      restoreSignIn.current = false
      signInButton.current?.focus()
    }
  }, [pending, s.disabled])
  if (s.view?.layer !== 'user') return null
  const saved = id ? s.view.connections[id] : undefined
  const config: ProviderDraft =
    draft ??
    (saved
      ? { ...saved, models: JSON.stringify(saved.models) }
      : { provider: 'openai' })
  const provider = config.provider
  const target = id || name.trim()
  const duplicate = !id && s.connectionIds.includes(target)
  const subscription = provider === 'chatgpt' || provider === 'claude-agent'
  const gateway = provider === 'openai-compatible'
  const environment = !!config.credential_env
  const custom = environment || (subscription && !!config.base_url)
  const disabled = s.disabled || pending
  const actionsDisabled = disabled || !!s.pendingSignIn
  const invalid =
    actionsDisabled ||
    !target ||
    duplicate ||
    (gateway && !config.base_url?.trim())
  const choices = s.models.filter((m) => m.startsWith(`${id}/`))
  function edit(patch: Partial<ProviderDraft>) {
    const next = { ...config, ...patch }
    if (!next.base_url) delete next.base_url
    if (!next.credential_env) delete next.credential_env
    setDraft(next)
  }
  async function connect(key?: string, method?: SubscriptionSignIn) {
    if (invalid) return false
    const configured =
      method?.method === 'claude' && config.claude_profile !== method.variant
        ? { ...config, claude_profile: method.variant }
        : undefined
    const ok = await s.manageConnection(
      target,
      'connect',
      configured ?? (!saved || draft ? config : undefined),
      key,
      method,
    )
    if (ok) setDraft(undefined)
    return !!ok
  }
  const state = info?.status
  const status = s.busy
    ? 'Working...'
    : state === 'connected'
      ? !environment && info?.method === 'api_key'
        ? 'API key saved'
        : 'Connected'
      : state === 'connecting'
        ? 'Waiting for sign-in'
        : state === 'reconnect_required'
          ? 'Reconnect required'
          : state === 'unavailable'
            ? 'Unavailable'
            : 'Not connected'
  return (
    <box gap={1}>
      {id ? (
        <box>
          <text>{`Provider    ${providers[provider]}`}</text>
          <text>{`Status      ${status}`}</text>
          {info?.reason && (
            <text fg={theme.mutedForeground}>{info.reason}</text>
          )}
        </box>
      ) : (
        <>
          <box>
            <text>Name</text>
            <Input
              disabled={disabled}
              label="Connection name"
              value={name}
              onValueChange={setName}
              placeholder="Connection ID"
            />
            {duplicate && (
              <text fg={theme.destructive}>This name is already in use.</text>
            )}
          </box>
          <box>
            <text>Provider</text>
            <Select
              disabled={disabled}
              value={provider}
              onValueChange={(value) => {
                if (Object.hasOwn(providers, value)) {
                  setDraft({ provider: value as ProviderDraft['provider'] })
                  setAdvanced(false)
                }
              }}
            >
              <SelectTrigger label="Provider">{`${providers[provider]} ${cod.chevron_down}`}</SelectTrigger>
              <SelectContent>
                {Object.entries(providers).map(([key, title]) => (
                  <SelectItem key={key} value={key}>
                    {title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </box>
        </>
      )}
      {s.pendingSignIn && !s.waiting && (
        <text fg={theme.mutedForeground}>
          {`Sign-in is pending for "${s.pendingSignIn}". Finish it or return to that connection and choose Cancel sign-in.`}
        </text>
      )}
      {pending ? (
        <>
          {s.signIn && !s.observer && (
            <box>
              <text>
                {s.signIn.instructions ||
                  'Open this link in your browser to sign in.'}
              </text>
              <text wrapMode="char" selectable>
                {s.signIn.url}
              </text>
            </box>
          )}
          {s.waiting && !s.observer && (
            <Button
              disabled={s.busy}
              variant="ghost"
              onPress={() => {
                restoreSignIn.current = true
                void s.manageConnection(id, 'cancel')
              }}
            >
              Cancel sign-in
            </Button>
          )}
        </>
      ) : (
        <>
          {(gateway || (advanced && (!subscription || !!config.base_url))) && (
            <box>
              <text>Base URL</text>
              <Input
                disabled={disabled}
                label="Base URL"
                placeholder={gateway ? 'Required' : 'Provider default'}
                value={config.base_url ?? ''}
                onValueChange={(base_url) => edit({ base_url })}
              />
            </box>
          )}
          {gateway && !config.models && (
            <text fg={theme.mutedForeground}>
              Add model IDs in Advanced to include them in the model picker.
            </text>
          )}
          <box flexDirection="row">
            <Button
              variant="ghost"
              icon={advanced ? cod.chevron_down : cod.chevron_right}
              onPress={() => setAdvanced(!advanced)}
            >
              Advanced
            </Button>
          </box>
          {advanced && (
            <>
              {(!subscription || environment) && (
                <box>
                  <text>Credential environment variable</text>
                  <Input
                    disabled={disabled}
                    label="Credential environment variable"
                    placeholder="Variable name only"
                    value={config.credential_env ?? ''}
                    onValueChange={(credential_env) => edit({ credential_env })}
                  />
                </box>
              )}
              {!subscription && (
                <Switch
                  disabled={disabled}
                  label="Stream usage"
                  checked={config.stream_usage ?? false}
                  onCheckedChange={(stream_usage) => edit({ stream_usage })}
                />
              )}
              <box>
                <text>Model options (JSON)</text>
                <Input
                  disabled={disabled}
                  label="Model options"
                  placeholder='{"model-id":{}}'
                  value={config.models ?? ''}
                  onValueChange={(models) => edit({ models })}
                />
              </box>
            </>
          )}
          {environment && !info?.reason && (
            <text fg={theme.mutedForeground}>
              {`Uses ${config.credential_env} from the server environment.`}
            </text>
          )}
          {!s.observer && (
            <>
              {((custom && !saved) || (saved && draft)) && (
                <box flexDirection="row" justifyContent="flex-end" gap={1}>
                  {saved && draft && (
                    <Button
                      disabled={disabled}
                      variant="ghost"
                      onPress={() => setDraft(undefined)}
                    >
                      Reset
                    </Button>
                  )}
                  {(!saved || draft) && (
                    <Button
                      disabled={invalid}
                      onPress={() =>
                        void s
                          .manageConnection(target, 'save', config)
                          .then((ok) => {
                            if (ok) setDraft(undefined)
                          })
                      }
                    >
                      Save connection
                    </Button>
                  )}
                </box>
              )}
              {saved && environment && !draft && (
                <box flexDirection="row" justifyContent="flex-end">
                  <Button
                    disabled={actionsDisabled}
                    onPress={() => void s.manageConnection(id, 'connect')}
                  >
                    Reconnect
                  </Button>
                </box>
              )}
              {!custom &&
                (subscription ? (
                  <box gap={1}>
                    <text>
                      {provider === 'chatgpt'
                        ? 'Use your ChatGPT subscription.'
                        : 'Use your Claude subscription through Claude Code.'}
                    </text>
                    <box flexDirection="row" justifyContent="flex-end">
                      <Button
                        ref={signInButton}
                        disabled={invalid}
                        onPress={() => setChoosing(true)}
                      >
                        {state === 'connected' || state === 'reconnect_required'
                          ? 'Reconnect'
                          : 'Sign in'}
                      </Button>
                    </box>
                    {choosing && !actionsDisabled && (
                      <SignInPicker
                        initial={
                          provider === 'chatgpt'
                            ? {
                                method: 'chatgpt',
                                variant: 'chatgpt-token-sharing',
                              }
                            : {
                                method: 'claude',
                                variant: config.claude_profile ?? 'isolated',
                              }
                        }
                        canLaunchClaude={s.canLaunchClaude}
                        close={() => setChoosing(false)}
                        submit={(choice) => {
                          setChoosing(false)
                          void connect(undefined, choice)
                        }}
                      />
                    )}
                  </box>
                ) : state === 'connected' &&
                  !replaceKey &&
                  (saved && 'base_url' in saved
                    ? saved.base_url
                    : undefined) === config.base_url ? (
                  <box flexDirection="row" justifyContent="flex-end">
                    <Button
                      disabled={actionsDisabled}
                      variant="secondary"
                      onPress={() => setReplaceKey(true)}
                    >
                      Reconnect
                    </Button>
                  </box>
                ) : (
                  <ApiKeyInput
                    key={provider}
                    disabled={invalid}
                    label={
                      state === 'connected' || state === 'reconnect_required'
                        ? 'Reconnect'
                        : 'Connect'
                    }
                    submit={async (key) => {
                      const ok = await connect(key)
                      if (ok) setReplaceKey(false)
                      return ok
                    }}
                  />
                ))}
            </>
          )}
          {id && !s.observer && (
            <box flexDirection="row" gap={1} alignItems="center">
              <Button
                disabled={actionsDisabled}
                variant="ghost"
                onPress={() => setDeleting(true)}
              >
                Delete
              </Button>
              {deleting && (
                <Dialog open onOpenChange={setDeleting}>
                  <DialogContent
                    width={Math.max(1, Math.min(width - 2, 56))}
                    paddingY={1}
                    gap={1}
                  >
                    <DialogTitle>Delete connection</DialogTitle>
                    <text>{`Delete connection "${id}"?`}</text>
                    <text>
                      Models using this connection will no longer be available.
                    </text>
                    <DialogFooter>
                      <Button
                        autoFocus
                        variant="ghost"
                        onPress={() => setDeleting(false)}
                      >
                        Cancel
                      </Button>
                      <Button
                        disabled={actionsDisabled}
                        variant="destructive"
                        onPress={() => {
                          setDeleting(false)
                          void s.manageConnection(id, 'delete')
                        }}
                      >
                        Delete
                      </Button>
                    </DialogFooter>
                  </DialogContent>
                </Dialog>
              )}
            </box>
          )}
          {id && choices.length > 0 && (
            <box>
              <text>
                <strong>Available models</strong>
              </text>
              {choices.map((model) => (
                <text key={model}>{model.slice(id.length + 1)}</text>
              ))}
            </box>
          )}
        </>
      )}
    </box>
  )
}
