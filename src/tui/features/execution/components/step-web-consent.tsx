import { useRenderer } from '@opentui/react'
import { useEffectEvent, useLayoutEffect } from 'react'
import { Button } from '@tui/components/ui/button'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { FlowKey } from '../../../../api/common'
import type { StepWebAccessTarget } from '../../../../api/execution'
import { useStepWebConsent } from '../hooks/use-step-web-consent'
import { executionFocus } from '../lib/focus-info'

const statusLabels = {
  'confirmation-required': 'Confirmation required',
  allowed: 'Allowed',
  offline: 'Offline for this execution',
} as const
const decisions = [
  { decision: 'offline', id: 'step-web-offline', label: 'Continue offline' },
  { decision: 'allow', id: 'step-web-allow', label: 'Allow for this STEP' },
] as const

export function StepWebConsent({
  target,
  flow,
  declared,
  readOnly,
}: {
  target: StepWebAccessTarget
  flow: FlowKey
  declared: true | 'resolve'
  readOnly: boolean
}) {
  const theme = useTheme()
  const renderer = useRenderer()
  const { setFocusInfo } = useFocusInfo()
  const consent = useStepWebConsent(target, flow, declared, readOnly)

  const status = consent.value?.status
  const confirmation = status === 'confirmation-required' && !consent.readError
  const busy = consent.pending || consent.saving
  const describeFocusedDecision = useEffectEvent((ready: boolean) => {
    const focused = renderer.currentFocusedRenderable
    const action = decisions.find(({ id }) => id === focused?.id)
    if (action) setFocusInfo(executionFocus.stepWeb(action.label, ready))
  })
  useLayoutEffect(() => {
    // Refresh hints in place. TCN continues to own actual focus movement.
    if (confirmation && consent.editable) describeFocusedDecision(!busy)
  }, [busy, confirmation, consent.editable])

  if (!consent.visible) return null
  return (
    <box flexShrink={0}>
      <text>
        <strong>STEP Internet permission</strong>
        {status && !consent.readError ? ` · ${statusLabels[status]}` : ''}
      </text>
      {confirmation && (
        <>
          <text>
            This STEP agent has findings from prior offline work. Online
            requests can share details with public sites and search providers,
            including a fallback provider after a rate limit.
          </text>
          <text fg={theme.mutedForeground}>
            Allow applies to future executions of this STEP. Continue offline
            applies to this execution, including Resume.
          </text>
          {consent.editable ? (
            <box
              flexDirection="row"
              flexWrap="wrap"
              alignItems="flex-start"
              gap={1}
              marginTop={1}
            >
              {decisions.map(({ id, label, decision }) => (
                <Button
                  key={id}
                  id={id}
                  variant="secondary"
                  disabled={busy && !consent.preserveStops}
                  onFocus={() =>
                    setFocusInfo(executionFocus.stepWeb(label, !busy))
                  }
                  onPress={() => {
                    if (!busy) void consent.decide(decision)
                  }}
                >
                  {label}
                </Button>
              ))}
            </box>
          ) : (
            !busy && <text fg={theme.mutedForeground}>Read only</text>
          )}
        </>
      )}
      {consent.saving ? (
        <text marginTop={1}>Saving Internet decision…</text>
      ) : consent.pending ? (
        <text marginTop={confirmation ? 1 : 0} fg={theme.mutedForeground}>
          Checking STEP Internet permission…
        </text>
      ) : null}
      {consent.writeError && (
        <text marginTop={confirmation ? 1 : 0} fg={theme.destructive}>
          {consent.writeError}
        </text>
      )}
      {consent.readError && (
        <>
          <text fg={theme.destructive}>{consent.readError}</text>
          {consent.canReload && (
            <Button
              id="step-web-reload"
              variant="secondary"
              onFocus={() =>
                setFocusInfo(executionFocus.stepWeb('Reload permission'))
              }
              onPress={() => void consent.reload()}
            >
              Reload permission
            </Button>
          )}
        </>
      )}
    </box>
  )
}
