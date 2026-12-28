import { useEffect, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { Separator } from '@tui/components/ui/separator'
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useBoxSize } from '@tui/lib/ui/use-box-size'
import type { useAssistantPrompt } from '../hooks/use-assistant-prompt'
import { ConversationHistory } from './conversation-history'
import { ModelSelector } from './model-selector'
import { ReasoningSelector } from './reasoning-selector'

export function AssistantToolbar({
  home,
  session,
  readOnly,
  changeSession,
  modelTarget,
  setModelOpen,
  selectModel,
  modelDisabled,
  refreshReasoning,
  reasoning,
  reasoningDisabled,
}: Pick<
  ReturnType<typeof useAssistantPrompt>,
  | 'home'
  | 'session'
  | 'readOnly'
  | 'changeSession'
  | 'modelTarget'
  | 'setModelOpen'
  | 'selectModel'
  | 'modelDisabled'
  | 'refreshReasoning'
  | 'reasoning'
  | 'reasoningDisabled'
>) {
  const { prompt } = usePanels()
  const box = useBoxSize()
  const theme = useTheme()
  const stacked = box.width > 0 && box.width < (home ? 34 : 46)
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
    <box
      width="100%"
      flexShrink={0}
      ref={box.ref}
      onSizeChange={box.onSizeChange}
      renderBefore={box.renderBefore}
    >
      <box flexDirection={stacked ? 'column' : 'row'} gap={stacked ? 0 : 1}>
        <box
          flexShrink={1}
          height={1}
          minWidth={0}
          maxWidth={stacked ? '100%' : '55%'}
        >
          <ModelSelector
            override={session?.modelOverride ?? null}
            resolvedModel={reasoning.value?.model}
            target={modelTarget}
            onOpenChange={setModelOpen}
            disabled={modelDisabled}
            compact={box.width < 30}
            select={selectModel}
            onDiscovered={refreshReasoning}
          />
        </box>
        <box
          flexDirection={stacked && !home && box.width < 23 ? 'column' : 'row'}
          flexGrow={1}
          minWidth={0}
        >
          <ReasoningSelector
            {...reasoning}
            disabled={reasoningDisabled}
            compact={box.width < 50}
          />
          {!home && (
            <>
              <box flexGrow={1} />
              <box flexDirection="row" height={1} flexShrink={0} gap={1}>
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
            </>
          )}
        </box>
      </box>
      {reasoning.value?.notice && (
        <text fg={theme.mutedForeground}>{reasoning.value.notice}</text>
      )}
      {!home && <Separator />}
    </box>
  )
}
