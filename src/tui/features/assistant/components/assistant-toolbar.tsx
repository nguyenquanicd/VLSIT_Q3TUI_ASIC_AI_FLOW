import { useEffect, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { Separator } from '@tui/components/ui/separator'
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import type { useAssistantPrompt } from '../hooks/use-assistant-prompt'
import { ConversationHistory } from './conversation-history'
import { ModelSelector } from './model-selector'

export function AssistantToolbar({
  session,
  readOnly,
  changeSession,
  modelOpen,
  setModelOpen,
  selectModel,
}: Pick<
  ReturnType<typeof useAssistantPrompt>,
  | 'session'
  | 'readOnly'
  | 'changeSession'
  | 'modelOpen'
  | 'setModelOpen'
  | 'selectModel'
>) {
  const { prompt } = usePanels()
  const [returnToPrompt, setReturnToPrompt] = useState(false)
  useEffect(() => {
    if (returnToPrompt && !readOnly) {
      setReturnToPrompt(false)
      prompt.current?.focus()
    }
  }, [readOnly, prompt, returnToPrompt])
  const switchTo = (id?: string) => {
    void changeSession(id).then(() => setReturnToPrompt(true))
  }
  return (
    <box flexShrink={0}>
      <box height={1} flexDirection="row" gap={1}>
        <box
          flexGrow={1}
          flexBasis={0}
          minWidth={0}
          overflow="hidden"
          alignItems="flex-start"
        >
          <ModelSelector
            override={session?.modelOverride ?? null}
            open={modelOpen}
            onOpenChange={setModelOpen}
            disabled={readOnly}
            select={selectModel}
          />
        </box>
        <ConversationHistory
          current={session?.id}
          disabled={readOnly}
          select={switchTo}
        />
        <Button
          icon={cod.add}
          label="New conversation"
          variant="ghost"
          focusRing={false}
          disabled={readOnly}
          onPress={() => switchTo()}
        />
      </box>
      <Separator />
    </box>
  )
}
