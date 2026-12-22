# Workflow engine

Run the scheduler inside the project server. Represent transitions explicitly in
TypeScript. Keep decisions about eligible work separate from effects such as
starting a process or merging a commit.

## Scheduling cycle

1. Resolve the flow and requested scope. Validate dependencies, configuration,
   permissions and Git prerequisites. Capture the execution target, effective
   definitions and configuration when accepting Execute.
2. Enforce one execution slot per project. Within it, identify runnable step instances
   from dependencies, [artifact freshness](../../spec/artifacts.md), work queues,
   required decisions and available capacity.
3. Reserve work before dispatch. Independent work can run in parallel in managed
   worktrees. Serialize competing changes to a shared target and recheck revisions
   before integration.
4. Reevaluate affected work on completion, failure, artifact changes, approval,
   ticket resolution or control requests. Wait for events when no work is eligible.
   Keep unrelated eligible work moving when a single step is blocked.

Preserve distinct [execution, work, step run and invocation identities](../../spec/engine.md#execution-identity).
A loop can invoke one task several times. A checkpoint keyed only by task ID could
incorrectly skip a later invocation.

## Decisions and recovery

Bind review and approval to the exact result revision. A repair must preserve the
original evidence and route the revised result through the required verification.
Use the [ticket lifecycle](../../spec/tickets.md) for questions, handback and escalation.

Pause stops dispatch and interrupts active tasks across the execution. Persist completed
results, queue positions and interrupted calls. Resume requires an explicit request.
Compare current effective definitions and configuration with the captured values.
Hold Resume if validation prevents comparison. If a change makes the run stale,
preserve its history and offer a new Execute.

On restart, [reconcile durable effects](persistence.md#recovery-across-stores) before
deciding what remains. Reuse completed evidence and apply the
[continuation rules](../../spec/engine.md#pause-and-resume) for each interrupted call.
