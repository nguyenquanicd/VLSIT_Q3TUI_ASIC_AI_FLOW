import {
  type BoxRenderable,
  CliRenderEvents,
  ScrollBoxRenderable,
} from '@opentui/core'
import { useRenderer } from '@opentui/react'
import { useLayoutEffect, useRef, useState } from 'react'
import { Button, type ButtonHandle } from '@tui/components/ui/button'
import { Textarea } from '@tui/components/ui/textarea'
import { useProject } from '@tui/features/project/lib/client'
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import {
  type AssistantDecision,
  type AssistantState,
  assistantMessageLimit,
} from '../../../../api/assistant'
import { useAssistantSubmissionScope } from '../hooks/assistant-submission-scope'
import { assistantFocus } from '../lib/focus-info'
import { assistantKeymap } from '../lib/keymap'
import { DiffButton } from './diff-button'

type Request = Extract<AssistantState, { status: 'confirmation' }>

const messageId = 'assistant-rejection-message'
// The border, its padding and the padded "Always allow" button.
const indentedWidth = 16

function limited(text: string) {
  // Do not keep half of a surrogate pair at the limit.
  return text.slice(0, assistantMessageLimit).replace(/[\uD800-\uDBFF]$/, '')
}

export function PermissionRequest({
  request,
  spaced,
}: {
  request: Request
  spaced: boolean
}) {
  const client = useProject()
  const scope = useAssistantSubmissionScope()
  const renderer = useRenderer()
  const { prompt, permission } = usePanels()
  const root = useRef<BoxRenderable>(null)
  const actions = useRef<BoxRenderable>(null)
  const [compact, setCompact] = useState(false)
  const { setFocusInfo } = useFocusInfo()
  const theme = useTheme()
  const [message, setMessage] = useState('')
  const [decisionState, setDecisionState] = useState<'pending' | 'accepted'>()
  const decisionLock = useRef(false)
  const mounted = useRef(false)
  const reject = useRef<ButtonHandle>(null)
  const [error, setError] = useState<{ owner: typeof scope; text: string }>()
  const observer = client.info.access !== 'manager'
  const unavailable = !scope.connected || client.connectionState !== 'connected'
  const disabled = unavailable || !!decisionState

  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // Offer the safe choice for a deletion, but never take the cursor from text
  // the user is writing.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only the arrival of a request may move focus.
  useLayoutEffect(() => {
    if (!request.destructive || observer) return
    const editor = renderer.currentFocusedEditor
    if (editor && (editor.id !== 'assistant-prompt' || editor.plainText)) return
    reject.current?.focus()
  }, [])

  // Fit the decisions to the panel, report whether they are on screen, and open
  // them when selected from outside the panel. All need the current layout, so
  // follow rendered frames.
  const { setShown, reveal } = permission
  useLayoutEffect(() => {
    const check = () => {
      // The outer width does not depend on the layout chosen from it.
      const width = root.current?.width
      if (width) setCompact(width < indentedWidth)
      const row = actions.current
      if (!row || row.isDestroyed || !row.height) return
      let parent = row.parent
      while (parent && !(parent instanceof ScrollBoxRenderable))
        parent = parent.parent
      if (!parent) return
      if (reveal.current) {
        reveal.current = false
        parent.scrollChildIntoView(row)
        reject.current?.focus()
      }
      const { screenY, height } = parent.viewport
      setShown(
        row.screenY >= screenY && row.screenY < screenY + height
          ? request.confirmationId
          : undefined,
      )
    }
    renderer.on(CliRenderEvents.FRAME, check)
    return () => {
      renderer.off(CliRenderEvents.FRAME, check)
      setShown(undefined)
    }
  }, [renderer, setShown, reveal, request.confirmationId])

  useShortcuts(
    [
      { shortcut: assistantKeymap.reject, run: () => void decide('reject') },
      {
        shortcut: assistantKeymap.newline,
        run: () => renderer.currentFocusedEditor?.insertText('\n'),
      },
    ],
    () => !disabled && renderer.currentFocusedEditor?.id === messageId,
  )

  async function decide(decision: AssistantDecision) {
    const authorized = scope.reserve(client)
    if (!authorized || !mounted.current || decisionLock.current) return
    decisionLock.current = true
    setDecisionState('pending')
    setError(undefined)
    let accepted = false
    const note = message.trim()
    try {
      const sent =
        decision === 'reject' && note
          ? client.assistant.confirm(request.confirmationId, decision, note)
          : client.assistant.confirm(request.confirmationId, decision)
      // Move focus with the user's action, never with a delayed response.
      if (mounted.current && authorized()) prompt.current?.focus()
      await sent
      accepted = true
    } catch (cause) {
      if (mounted.current && authorized())
        setError({
          owner: scope,
          text:
            cause instanceof Error
              ? cause.message
              : 'Could not submit the decision.',
        })
    } finally {
      // History may still show this request after the server consumed it.
      decisionLock.current = accepted
      if (mounted.current) setDecisionState(accepted ? 'accepted' : undefined)
    }
  }

  const focus = (action: string) => () =>
    setFocusInfo(assistantFocus.permission(action))
  // Decision labels are never shortened: a narrow panel gives each its own row.
  const paddingX = compact ? 0 : undefined
  return (
    <box
      ref={root}
      marginTop={spaced ? 1 : 0}
      flexShrink={0}
      border={compact ? false : ['left']}
      borderColor={theme.ring}
      paddingLeft={compact ? 0 : 1}
    >
      <text>
        <strong>{request.title}</strong>
      </text>
      <text selectable wrapMode="word">
        {request.detail}
      </text>
      <text fg={theme.mutedForeground}>{request.reason}</text>
      {request.rule !== undefined && (
        <text fg={theme.mutedForeground}>
          {`Always allow saves: ${request.rule}`}
        </text>
      )}
      {!observer && (
        <box marginTop={1} flexShrink={0}>
          {/* The single-line input stops at 1,000 characters. */}
          <Textarea
            id={messageId}
            label="Rejection message"
            placeholder="Optional message"
            height={2}
            focusRing={false}
            disabled={disabled}
            value={message}
            onValueChange={(text) => setMessage(limited(text))}
            onSubmit={() => void decide('reject')}
          />
          <text fg={theme.mutedForeground}>
            Enter rejects with this message.
          </text>
          {message.length >= assistantMessageLimit - 1 && (
            <text fg={theme.mutedForeground}>
              {`Limited to ${assistantMessageLimit} characters.`}
            </text>
          )}
        </box>
      )}
      {error?.owner === scope && (
        <text fg={theme.destructive}>{error.text}</text>
      )}
      <box
        ref={actions}
        marginTop={1}
        flexShrink={0}
        flexDirection={compact ? 'column' : 'row'}
        flexWrap={compact ? 'no-wrap' : 'wrap'}
        columnGap={1}
        justifyContent="flex-end"
      >
        {request.hasDiff && (
          <DiffButton
            label="Proposed changes"
            disabled={!!decisionState}
            load={(client, signal) =>
              client.assistant.getConfirmationDiff(request.confirmationId, {
                signal,
              })
            }
          />
        )}
        {!observer && (
          <>
            <Button
              ref={reject}
              paddingX={paddingX}
              variant="ghost"
              focusRing={false}
              disabled={disabled}
              onFocus={focus('Reject')}
              onPress={() => void decide('reject')}
            >
              Reject
            </Button>
            {request.rule !== undefined && (
              <Button
                paddingX={paddingX}
                variant="secondary"
                focusRing={false}
                disabled={disabled}
                onFocus={focus('Always allow')}
                onPress={() => void decide('always')}
              >
                Always allow
              </Button>
            )}
            <Button
              paddingX={paddingX}
              variant={request.destructive ? 'destructive' : 'default'}
              focusRing={false}
              disabled={disabled}
              onFocus={focus('Allow once')}
              onPress={() => void decide('once')}
            >
              Allow once
            </Button>
          </>
        )}
      </box>
    </box>
  )
}
