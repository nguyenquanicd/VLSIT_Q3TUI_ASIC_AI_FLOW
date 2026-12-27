import { useTerminalDimensions } from '@opentui/react'
import { useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { RadioGroup, RadioGroupItem } from '@tui/components/ui/radio-group'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { signInPickerFocus } from '../lib/focus-info'
import type { SubscriptionSignIn } from '../utils/fields'

const chatGPT = [
  { value: 'chatgpt-token-sharing', label: 'Sign in with ChatGPT (default)' },
  { value: 'chatgpt-browser', label: 'Codex browser (legacy)' },
  { value: 'chatgpt-headless', label: 'Codex device code (legacy)' },
] as const
const claude = [
  { value: 'isolated', label: 'Sign in separately' },
  { value: 'local', label: 'Use existing Claude Code login' },
] as const

export function SignInPicker({
  initial,
  canLaunchClaude,
  close,
  submit,
}: {
  initial: SubscriptionSignIn
  canLaunchClaude: boolean
  close: () => void
  submit: (choice: SubscriptionSignIn) => void
}) {
  const { width } = useTerminalDimensions()
  const theme = useTheme()
  const [choice, setChoice] = useState(initial)
  useOverlayFocus(signInPickerFocus)
  const choices = initial.method === 'chatgpt' ? chatGPT : claude
  const unavailable =
    choice.method === 'claude' &&
    choice.variant === 'isolated' &&
    !canLaunchClaude
  function select(value: string) {
    if (initial.method === 'chatgpt') {
      const option = chatGPT.find((option) => option.value === value)
      if (option) setChoice({ method: 'chatgpt', variant: option.value })
    } else {
      const option = claude.find((option) => option.value === value)
      if (option) setChoice({ method: 'claude', variant: option.value })
    }
  }
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent
        width={Math.max(1, Math.min(width - 2, 60))}
        paddingY={1}
        gap={1}
      >
        <DialogTitle>Choose a sign-in method</DialogTitle>
        <RadioGroup value={choice.variant} onValueChange={select}>
          {choices.map(({ value, label }) => (
            <RadioGroupItem key={value} value={value} label={label} />
          ))}
        </RadioGroup>
        {choice.method === 'claude' &&
          (choice.variant === 'local' ? (
            <text fg={theme.destructive}>
              Uses your shared local Claude Code profile. Claude Code may store
              Q3 Studio session history in that profile.
            </text>
          ) : (
            <text>
              {unavailable
                ? 'Separate Claude sign-in is unavailable in this session.'
                : 'Uses a separate Claude Code profile for this connection.'}
            </text>
          ))}
        <DialogFooter>
          <Button autoFocus variant="ghost" onPress={close}>
            Cancel
          </Button>
          <Button disabled={unavailable} onPress={() => submit(choice)}>
            Continue
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
