import { useRenderer, useTerminalDimensions } from '@opentui/react'
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useRouter } from 'tcn-router/navigation'
import { Badge } from '@tui/components/ui/badge'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import {
  ScrollArea,
  type ScrollAreaHandle,
} from '@tui/components/ui/scroll-area'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
} from '@tui/components/ui/select'
import { Separator } from '@tui/components/ui/separator'
import { Switch } from '@tui/components/ui/switch'
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@tui/components/ui/tabs'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@tui/components/ui/tooltip'
import { useProject } from '@tui/features/project/lib/client'
import { ToolLog } from '@tui/features/tools/components/tool-log'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useBoxSize } from '@tui/lib/ui/use-box-size'
import type { AssistantContext } from '../../../../api/assistant'
import { useFeedback } from '../hooks/use-feedback'
import type { InspectTarget } from '../hooks/use-flow-tree'
import {
  type BulkReviewScope,
  matchesBulkReview,
  useOutputReview,
} from '../hooks/use-output-review'
import { useStepInspect } from '../hooks/use-step-inspect'
import { executionFocus } from '../lib/focus-info'
import { stepStatus } from '../lib/step-status'
import type { TreeData, TreeStep } from '../utils/flow-tree'
import { BranchDecision } from './branch-decision'
import { FeedbackDialog } from './feedback-dialog'
import { OutputView } from './output-view'
import { StepOverview } from './step-overview'

export type InspectedAssistantTarget = Pick<
  Extract<AssistantContext, { workbench: 'execution' }>,
  'stepRunId' | 'revision'
>

export function StepInspect({
  item,
  data,
  inspectRef,
  inspectTarget,
  onAssistantTarget,
}: {
  inspectTarget?: InspectTarget
  item: TreeStep
  data: TreeData
  inspectRef: RefObject<ScrollAreaHandle | null>
  onAssistantTarget: (target: InspectedAssistantTarget) => void
}) {
  const { step, stage, run } = item
  const { flow, runs } = data
  const theme = useTheme()
  const { width } = useTerminalDimensions()
  const [tab, setTab] = useState(inspectTarget ? 'Log' : 'Overview')
  const [historyId, setHistoryId] = useState(inspectTarget?.runId)
  const history = runs.filter(
    (r) => r.stepId === step.id && r.executionId === run?.executionId,
  )
  const displayed =
    tab === 'Log' ? (history.find((r) => r.id === historyId) ?? run) : run
  const historical = displayed?.id !== run?.id
  const previousRun =
    !!displayed && displayed.id !== data.state?.steps[step.id]?.currentRunId
  const { status, freshness } = historical && displayed ? displayed : item
  const reason = historical ? undefined : item.reason

  const [open, setOpen] = useState(false)
  useOverlayFocus(
    open ? (tab === 'Log' ? executionFocus.call : executionFocus.output) : null,
  )
  const state = stepStatus[status]
  const tabs = ['Overview', 'Outputs', 'Log']
  const inspection = useStepInspect(
    run,
    tab,
    step,
    flow,
    data.artifactVersion,
    displayed?.id,
  )
  const {
    error,
    content,
    tasks,
    loadingTasks,
    checks,
    groups,
    group,
    file,
    choose,
    result,
  } = inspection
  const displayedRunId =
    displayed?.executionId === data.state?.execution.id
      ? displayed?.id
      : undefined
  // Log can show a different run than the review hook's current run.
  const displayedRevision =
    tab !== 'Log' && result && result.ref.stepRunId === displayedRunId
      ? result.ref.revision
      : displayed?.revision
  useLayoutEffect(() => {
    onAssistantTarget(
      displayedRunId
        ? { stepRunId: displayedRunId, revision: displayedRevision }
        : {},
    )
  }, [onAssistantTarget, displayedRunId, displayedRevision])
  const router = useRouter()
  function openTicket(id: string) {
    router.push(`/group-chat?ticket=${encodeURIComponent(id)}`)
  }
  const size = useBoxSize()
  const client = useProject()
  const observer = client.info.access === 'read_only'
  const review = useOutputReview(inspection, file?.key)
  const currentResult =
    !previousRun && run?.id === result?.ref.stepRunId ? result : undefined
  const decision =
    !historical && currentResult ? currentResult.branch : displayed?.branch
  // A successful branching result must carry the decision for this exact ref,
  // not the run summary from a previous revision.
  const missingDecision = !!step.next?.length && !currentResult?.branch
  const delegated =
    run?.status === 'waiting' &&
    run.freshness !== 'stale' &&
    item.freshness !== 'stale' &&
    currentResult &&
    !currentResult.approval &&
    !currentResult.repairStarted
      ? currentResult.delegatedReview
      : undefined
  const resultKey = currentResult
    ? JSON.stringify([run?.executionId, currentResult.ref])
    : undefined
  const reviewOwner = useMemo(
    () => ({ client, offered: new Set<string>() }),
    [client],
  )
  const [offer, setOffer] = useState<{
    owner: typeof reviewOwner
    key: string
  }>()
  const [reviewing, setReviewing] = useState<{
    owner: typeof reviewOwner
    key: string
  }>()
  const evidenceChanged =
    !historical &&
    !!reviewing &&
    reviewing.owner === reviewOwner &&
    reviewing.key !== resultKey
  const offerCurrent =
    !!delegated &&
    !!resultKey &&
    !observer &&
    inspection.reviewOnline &&
    !!offer &&
    offer.owner === reviewOwner &&
    offer.key === resultKey
  const remaining = result?.review.remaining ?? 0
  const counts = new Map(
    result?.review.byArtifact.map((a) => [a.artifactId, a.remaining]),
  )
  const [call, setCall] = useState(inspectTarget?.callId)
  const [bulk, setBulk] = useState<
    { scope: BulkReviewScope; invalidated: boolean } | undefined
  >()
  const renderer = useRenderer()
  const restoreBulkFocus = useRef(false)
  function closeBulk() {
    restoreBulkFocus.current = true
    setBulk(undefined)
  }
  const bulkChanged =
    !!bulk && (!!review.error || !matchesBulkReview(bulk.scope, result))
  const bulkStale = bulkChanged || !!bulk?.invalidated
  useLayoutEffect(() => {
    if (bulkChanged && bulk && !bulk.invalidated)
      setBulk({ ...bulk, invalidated: true })
  }, [bulk, bulkChanged])
  const {
    draft,
    created,
    log,
    setLog,
    feedback,
    close,
    createdTicket,
    bindSection,
    bindLogPage,
  } = useFeedback(
    displayed,
    tab,
    group,
    file,
    review.viewer,
    step.displayName,
    inspectTarget?.invocationId,
    call,
  )
  useOverlayFocus(
    bulk
      ? executionFocus.bulk
      : draft
        ? executionFocus.feedback
        : offerCurrent
          ? executionFocus.delegatedReview
          : null,
  )
  useLayoutEffect(() => {
    if (offer && !offerCurrent) setOffer(undefined)
    if (
      !resultKey ||
      !delegated ||
      observer ||
      !inspection.reviewOnline ||
      review.refreshing ||
      inspection.reviewReadError ||
      open ||
      bulk ||
      draft ||
      reviewOwner.offered.has(resultKey)
    )
      return
    reviewOwner.offered.add(resultKey)
    setOffer({ owner: reviewOwner, key: resultKey })
  }, [
    resultKey,
    delegated,
    observer,
    inspection.reviewOnline,
    inspection.reviewReadError,
    review.refreshing,
    open,
    bulk,
    draft,
    offer,
    offerCurrent,
    reviewOwner,
  ])
  const scrollTo = useCallback(
    (top: number) => inspectRef.current?.scrollTo(top),
    [inspectRef],
  )
  const reasonGate =
    currentResult?.canApprove && missingDecision
      ? 'Branch decision unavailable for this result'
      : result?.blockingTickets.length
        ? 'Unresolved blocking tickets'
        : remaining
          ? 'Review pending items first'
          : 'Required checks or gate conditions are pending'
  const canReview = !!file && remaining > 0
  const compact = size.width < 58
  // Leave room for the table header, one full row and horizontal scrollbar.
  const shortTable = group?.kind === 'table' && size.height < 14
  const focusContent = useCallback(
    (reset = false) => {
      inspectRef.current?.focus()
      if (reset) inspectRef.current?.scrollTo(0)
    },
    [inspectRef],
  )
  useLayoutEffect(() => {
    if (bulk || !restoreBulkFocus.current) return
    restoreBulkFocus.current = false
    const focused = renderer.currentFocusedRenderable
    // The dialog normally restores its opener, but busy or stale review can remove it.
    if (
      tab === 'Outputs' &&
      (!focused ||
        focused.isDestroyed ||
        (focused.id === 'approve-all' && !focused.focusable))
    )
      focusContent()
  }, [bulk, focusContent, renderer, tab])
  const openingOutput = useRef(false)
  const reviewEvidence = useRef(false)
  useLayoutEffect(() => {
    if (tab === 'Log' && (log || inspectTarget)) focusContent()
    if (!offerCurrent && !evidenceChanged && reviewEvidence.current) {
      reviewEvidence.current = false
      focusContent(true)
    }
    if (tab === 'Outputs' && openingOutput.current) {
      openingOutput.current = false
      focusContent()
    }
  }, [tab, focusContent, log, inspectTarget, offerCurrent, evidenceChanged])
  function dismissOffer() {
    setOffer(undefined)
  }
  function openEvidence() {
    if (
      !offerCurrent ||
      !currentResult ||
      !resultKey ||
      client.info.access !== 'manager' ||
      !inspection.isResultCurrent(currentResult)
    )
      return
    setReviewing({ owner: reviewOwner, key: resultKey })
    setOffer(undefined)
    reviewEvidence.current = true
    setTab(
      !currentResult.branch && currentResult.outputs.length
        ? 'Outputs'
        : 'Overview',
    )
  }
  const calls = tasks.find((task) => task.id === log)?.toolCallIds ?? []
  const [callState, setCallState] = useState<{ id: string; status: string }>()
  useEffect(() => {
    if (!call || tab !== 'Log' || !tasks.length) return
    let active = true
    void client.tools
      .getCall(call)
      .then(({ id, status }) => {
        if (active) setCallState({ id, status })
      })
      .catch(() => {
        if (active) setCallState(undefined)
      })
    return () => {
      active = false
    }
  }, [client, call, tab, tasks])
  const callStatus =
    callState && callState.id === call ? callState.status : undefined
  const mark = Object.values(stepStatus).find(
    (s) => s.label.toLowerCase() === callStatus,
  )
  return (
    <box
      id="step-inspect"
      ref={size.ref}
      onSizeChange={size.onSizeChange}
      height="100%"
      gap={0}
      overflow="hidden"
    >
      <box height={2} flexShrink={0} marginBottom={shortTable ? 0 : 1}>
        <box flexDirection="row" height={1} gap={1}>
          <text flexShrink={0} maxWidth="100%" wrapMode="none" truncate>
            <strong>{`${stage} / ${step.displayName}`}</strong>
          </text>
          <text
            minWidth={0}
            flexShrink={1}
            fg={theme.mutedForeground}
            wrapMode="none"
            truncate
          >{`(${step.path})`}</text>
        </box>
        <box flexDirection="row" height={1}>
          <text
            flexShrink={0}
            fg={state.color}
          >{`${state.icon} ${state.label}`}</text>
          <text
            minWidth={0}
            flexGrow={1}
            flexShrink={1}
            wrapMode="none"
            truncate
          >
            {[
              displayed && freshness,
              delegated?.reason ?? reason,
              displayed?.id,
              displayed?.worktree,
              tab === 'Log' ? displayed?.revision : displayedRevision,
            ]
              .filter(Boolean)
              .map((value) => ` · ${value}`)
              .join('')}
          </text>
          {!previousRun &&
            !evidenceChanged &&
            result &&
            (result.gate === 'manual' || delegated) &&
            !result.approval &&
            !result.repairStarted &&
            !observer && (
              <box marginLeft={1} flexShrink={0} width={14}>
                {result.canApprove && !missingDecision ? (
                  <Button
                    id="approve-step"
                    disabled={
                      review.busy ||
                      review.refreshing ||
                      (!!delegated &&
                        (!inspection.reviewOnline ||
                          !!inspection.reviewReadError))
                    }
                    onPress={() => {
                      if (
                        (delegated || step.next?.length) &&
                        !inspection.isResultCurrent(result)
                      )
                        return
                      void review.approve('step')
                    }}
                  >
                    Approve Step
                  </Button>
                ) : (
                  <Tooltip>
                    <TooltipTrigger label="Approve Step">
                      <text fg={theme.mutedForeground} selectable={false}>
                        Approve Step
                      </text>
                    </TooltipTrigger>
                    <TooltipContent width="auto">{reasonGate}</TooltipContent>
                  </Tooltip>
                )}
              </box>
            )}
          {!historical && result?.approval && (
            <text marginLeft={1} flexShrink={0} fg={stepStatus.completed.color}>
              Approved
            </text>
          )}
        </box>
      </box>
      {decision && (
        <text flexShrink={0} wrapMode="none" truncate>
          <strong>{`Branch: ${decision.target}`}</strong>
        </text>
      )}
      {evidenceChanged && (
        <box flexShrink={0} alignItems="flex-start" gap={1}>
          <text fg={theme.destructive}>
            The delegated result changed. Review the current result separately.
          </text>
          {currentResult && (
            <Button
              variant="secondary"
              disabled={
                review.refreshing ||
                !inspection.reviewOnline ||
                !!inspection.reviewReadError
              }
              onPress={() => {
                if (!inspection.isResultCurrent(currentResult)) return
                setReviewing(undefined)
                review.clear()
                reviewEvidence.current = true
                setTab(
                  !currentResult.branch && currentResult.outputs.length
                    ? 'Outputs'
                    : 'Overview',
                )
              }}
            >
              View current evidence
            </Button>
          )}
        </box>
      )}
      {offerCurrent && (
        <Dialog open onOpenChange={(open) => !open && dismissOffer()}>
          <DialogContent
            width={Math.max(1, Math.min(width - 4, 62))}
            paddingY={1}
            gap={1}
          >
            <DialogTitle>Delegated approval needs review</DialogTitle>
            <text>{delegated.reason}</text>
            <text>{`${stage} / ${step.displayName}`}</text>
            <text>{`Result ${currentResult?.ref.stepRunId} at ${currentResult?.ref.revision}`}</text>
            <DialogFooter>
              <Button variant="ghost" autoFocus onPress={dismissOffer}>
                Decide later
              </Button>
              <Button
                disabled={review.refreshing || !!inspection.reviewReadError}
                onPress={openEvidence}
              >
                Review and approve
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      <box flexGrow={1} minHeight={0}>
        <Tabs value={tab} onValueChange={setTab}>
          <box height="100%">
            <box id="inspect-tabs" height={2} flexShrink={0}>
              <ScrollArea
                label="Step tabs"
                orientation="horizontal"
                focusable={false}
                height={1}
              >
                <TabsList>
                  {tabs.map((id) => (
                    <TabsTrigger key={id} value={id}>
                      {id === 'Outputs' && remaining ? (
                        <box height={1} flexDirection="row" gap={1}>
                          <text
                            selectable={false}
                            fg={
                              tab === id
                                ? theme.primaryForeground
                                : theme.foreground
                            }
                          >
                            Outputs
                          </text>
                          <Badge variant="secondary">{String(remaining)}</Badge>
                        </box>
                      ) : (
                        id
                      )}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </ScrollArea>
              <Separator />
            </box>
            {(evidenceChanged ? [] : tabs).map((id) => (
              <TabsContent key={id} value={id}>
                <box height="100%" gap={id === 'Log' && log ? 1 : 0}>
                  {id === 'Outputs' && file && (
                    <box
                      flexDirection="row"
                      flexShrink={0}
                      height={1}
                      marginBottom={1}
                      gap={compact ? 0 : 1}
                    >
                      <box flexGrow={1} flexBasis={0} minWidth={0}>
                        <Select
                          open={open}
                          onOpenChange={setOpen}
                          value={file.key}
                          onValueChange={(key) => {
                            review.clear()
                            choose(key)
                          }}
                        >
                          <SelectTrigger label="Output" focusRing={false}>
                            <text
                              selectable={false}
                              minWidth={0}
                              flexShrink={1}
                              wrapMode="none"
                              truncate
                            >
                              {file.path}
                            </text>
                            <text selectable={false} flexShrink={0}>
                              {compact
                                ? cod.chevron_down
                                : ` ${cod.chevron_down}`}
                            </text>
                          </SelectTrigger>
                          <SelectContent>
                            {groups.map((group) => (
                              <SelectGroup key={group.ref.artifactId}>
                                {groups.length > 1 && (
                                  <box height={1} flexDirection="row" gap={1}>
                                    <SelectLabel>{group.label}</SelectLabel>
                                    {!!counts.get(group.ref.artifactId) && (
                                      <Badge variant="secondary">
                                        {String(
                                          counts.get(group.ref.artifactId),
                                        )}
                                      </Badge>
                                    )}
                                  </box>
                                )}
                                {group.files.map((entry) => (
                                  <SelectItem key={entry.key} value={entry.key}>
                                    {entry.path}
                                  </SelectItem>
                                ))}
                              </SelectGroup>
                            ))}
                          </SelectContent>
                        </Select>
                      </box>
                      {!!result?.review.total && (
                        <box
                          flexDirection="row"
                          flexShrink={0}
                          height={1}
                          gap={1}
                        >
                          <Switch
                            label={compact ? 'Pending' : 'Pending only'}
                            focusRing={false}
                            disabled={!remaining}
                            checked={review.viewer.pendingOnly}
                            onCheckedChange={(v) => {
                              review.filter(v)
                              if (
                                v &&
                                (!review.current || review.current.confirmedAt)
                              ) {
                                review.jump(1, true)
                                scrollTo(0)
                              }
                            }}
                          />
                          <Button
                            variant="secondary"
                            icon={cod.chevron_left}
                            label="Previous item"
                            onPress={() => review.jump(-1)}
                          />
                          <Badge variant="secondary">{`${review.position || '\u2013'}/${review.total}`}</Badge>
                          <Button
                            variant="secondary"
                            icon={cod.chevron_right}
                            label="Next item"
                            onPress={() => review.jump(1)}
                          />
                        </box>
                      )}
                    </box>
                  )}
                  {id === 'Log' && log ? (
                    <>
                      <box flexDirection="row" gap={1} flexWrap="wrap">
                        <Button
                          variant="secondary"
                          icon={cod.arrow_left}
                          focusRing={false}
                          onPress={() => {
                            setLog(undefined)
                            setCall(undefined)
                          }}
                        >
                          Back
                        </Button>
                        {calls.length > 1 && call && (
                          <Select
                            open={open}
                            onOpenChange={setOpen}
                            value={call}
                            onValueChange={setCall}
                          >
                            <SelectTrigger
                              label="Call"
                              focusRing={false}
                            >{`Call ${calls.indexOf(call) + 1} ${cod.chevron_down}`}</SelectTrigger>
                            <SelectContent>
                              {calls.map((id, index) => (
                                <SelectItem
                                  key={id}
                                  value={id}
                                >{`Call ${index + 1}`}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        )}
                        {callStatus && (
                          <text
                            selectable={false}
                            fg={mark?.color ?? theme.mutedForeground}
                          >
                            {`${mark?.icon ?? cod.circle} ${mark?.label ?? callStatus}`}
                          </text>
                        )}
                      </box>
                      {call ? (
                        <ToolLog
                          key={call}
                          callId={call}
                          scrollRef={inspectRef}
                          bindPage={bindLogPage}
                        />
                      ) : (
                        <text>No tool calls for this invocation.</text>
                      )}
                    </>
                  ) : id === 'Outputs' && group && file && run ? (
                    <OutputView
                      key={JSON.stringify([
                        run.id,
                        run.workId,
                        run.revision,
                        group.ref.revision,
                        group.view,
                        file.key,
                      ])}
                      inspectRef={inspectRef}
                      width={size.width}
                      group={group}
                      review={review.viewer}
                      scrollTo={scrollTo}
                      file={file}
                      stepRunId={run.id}
                      focusContent={focusContent}
                      bindSection={bindSection}
                    />
                  ) : (
                    <ScrollArea
                      key={id}
                      ref={inspectRef}
                      label={id}
                      flexGrow={1}
                      focusRing={false}
                    >
                      {error && <text fg={theme.destructive}>{error}</text>}
                      {id === 'Overview' ? (
                        <StepOverview
                          key={run?.id}
                          item={item}
                          decision={decision}
                          flow={flow}
                          tasks={tasks}
                          onOpenTicket={openTicket}
                          checks={checks}
                          outputs={groups}
                          executionId={
                            displayed?.executionId ?? data.state?.execution.id
                          }
                          capturedExecutionId={data.state?.execution.id}
                          historical={
                            previousRun ||
                            (!!displayed &&
                              displayed.executionId !==
                                data.state?.execution.id)
                          }
                          onOpenOutput={(key) => {
                            openingOutput.current = true
                            review.clear()
                            choose(key)
                            setTab('Outputs')
                          }}
                        />
                      ) : id === 'Log' ? (
                        <box gap={size.height < 14 ? 0 : 1}>
                          <text>
                            <strong>Run history</strong>
                          </text>
                          {history.length ? (
                            <box alignItems="flex-start">
                              {history.map((r) => (
                                <Button
                                  key={r.id}
                                  id={`run-history-${r.id}`}
                                  label={`Run history / ${r.id}`}
                                  focusRing={false}
                                  variant={
                                    r.id === displayed?.id
                                      ? 'secondary'
                                      : 'ghost'
                                  }
                                  onPress={() => {
                                    setHistoryId(r.id)
                                    setLog(undefined)
                                    setCall(undefined)
                                  }}
                                >{`${r.id === displayed?.id ? '› ' : '  '}${r.id} · ${r.status} · ${r.worktree} · ${r.revision}`}</Button>
                              ))}
                            </box>
                          ) : (
                            <text>No runs yet.</text>
                          )}
                          <BranchDecision
                            options={step.next}
                            decision={decision}
                            feedback={displayed?.feedback}
                          />
                          <text>
                            <strong>Task invocations</strong>
                          </text>
                          {loadingTasks ? (
                            <text>Loading…</text>
                          ) : tasks.length ? (
                            tasks.map(({ waitingQuestion, ...t }) => (
                              <box
                                key={t.id}
                                flexShrink={0}
                                alignItems="flex-start"
                              >
                                <Button
                                  label={t.taskId}
                                  focusRing={false}
                                  variant="ghost"
                                  onPress={() => {
                                    setLog(t.id)
                                    setCall(t.toolCallIds.at(-1))
                                  }}
                                >{`${t.taskId} - ${t.status}`}</Button>
                                {waitingQuestion && (
                                  <Button
                                    variant="link"
                                    paddingX={0}
                                    focusRing={false}
                                    onPress={() =>
                                      openTicket(waitingQuestion.ticketId)
                                    }
                                  >
                                    Waiting for answer
                                  </Button>
                                )}
                              </box>
                            ))
                          ) : (
                            <text>No invocations.</text>
                          )}
                        </box>
                      ) : (
                        <text>
                          {!run
                            ? 'No run selected.'
                            : content || (!error ? 'Loading…' : '')}
                        </text>
                      )}
                    </ScrollArea>
                  )}
                </box>
              </TabsContent>
            ))}
          </box>
        </Tabs>
      </box>
      {run && (
        <box flexShrink={0}>
          <Separator />
          {review.error && (
            <box flexDirection="row">
              <text fg={theme.destructive} flexShrink={1}>
                {review.error}
              </text>
              <Button onPress={() => void review.approve('reload')}>
                Reload
              </Button>
            </box>
          )}
          <box flexDirection="row" flexWrap="wrap" gap={1}>
            {observer ? (
              <text fg={theme.mutedForeground}>Read only</text>
            ) : (
              <>
                <Button
                  focusRing={false}
                  variant="secondary"
                  paddingX={compact ? 0 : 1}
                  onPress={() => feedback('discuss')}
                >
                  Discuss
                </Button>
                <Button
                  focusRing={false}
                  variant="secondary"
                  paddingX={compact ? 0 : 1}
                  onPress={() => feedback('request_changes')}
                >
                  Request Changes
                </Button>
              </>
            )}
            {[
              ...new Set([
                ...(created ? [created] : []),
                ...(review.current?.tickets ?? []),
              ]),
            ].map((id) => (
              <Button
                key={id}
                variant="link"
                focusRing={false}
                paddingX={0}
                onPress={() => openTicket(id)}
              >
                {compact ? id.replace(/^ticket-/, '#') : id}
              </Button>
            ))}
            {!observer && !previousRun && (
              <>
                <box flexGrow={1} />
                {review.current && !review.current.confirmedAt && (
                  <Button
                    id="approve-item"
                    focusRing={false}
                    paddingX={compact ? 0 : 1}
                    disabled={
                      review.busy || review.refreshing || !!review.error
                    }
                    onPress={() => void review.approve('item')}
                  >
                    Approve
                  </Button>
                )}
                {canReview && (
                  <Button
                    id="approve-all"
                    variant="secondary"
                    focusRing={false}
                    paddingX={compact ? 0 : 1}
                    disabled={
                      review.busy || review.refreshing || !!review.error
                    }
                    onPress={() => {
                      if (result && remaining)
                        setBulk({
                          scope: { ref: { ...result.ref }, remaining },
                          invalidated: false,
                        })
                    }}
                  >
                    Approve All
                  </Button>
                )}
              </>
            )}
          </box>
        </box>
      )}
      {draft && (
        <FeedbackDialog
          draft={draft}
          onClose={close}
          onCreated={createdTicket}
        />
      )}
      {bulk && (
        <Dialog open onOpenChange={(open) => !open && closeBulk()}>
          <DialogContent width={48} gap={1} paddingY={1}>
            <DialogTitle>Approve All</DialogTitle>
            {bulkStale ? (
              <text>
                {result && !review.error
                  ? `Review scope changed. Now ${remaining} pending items at ${result.ref.revision}. Close and reopen Approve All to review the new scope.`
                  : 'Review scope unavailable. Close and reopen Approve All when it is available.'}
              </text>
            ) : (
              <text>{`Approve all ${bulk.scope.remaining} pending items across every artifact of ${step.displayName} at ${bulk.scope.ref.revision}? Step approval stays separate.`}</text>
            )}
            {review.refreshing && <text>Refreshing review scope…</text>}
            <DialogFooter>
              <DialogClose>Cancel</DialogClose>
              <Button
                id="confirm-approve-all"
                disabled={
                  bulkStale ||
                  review.refreshing ||
                  review.busy ||
                  observer ||
                  previousRun
                }
                onPress={() => {
                  if (
                    bulkStale ||
                    review.refreshing ||
                    review.busy ||
                    observer ||
                    previousRun
                  )
                    return
                  closeBulk()
                  void review.approve('all', bulk.scope)
                }}
              >
                Approve items
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </box>
  )
}
