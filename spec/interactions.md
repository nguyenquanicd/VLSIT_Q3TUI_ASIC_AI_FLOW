# Workflow Interactions

## Item review

An output view with [`review: true`](step.md#output-views) exposes its sections or table rows
as review items. Record confirmation against the item identity and content. The item identity
includes its output view and stable section or row ID. Retain a confirmation when the ID and
content match in a later result, including after a reorder. A new or changed item needs a new
confirmation. Keep removed items in history.

For [Markdown sections](step.md#markdown-sections), only headings with direct
content are review items. The marker ID links the item to its review history,
tickets and discussions across revisions. A change to the heading title or
direct body requires fresh confirmation. Moving an unchanged section, changing
its nesting level or editing a child does not invalidate its confirmation.
Confirming a parent never confirms its children. Grouping nodes have no
approval action and do not contribute to pending or total counts.

**Approve** confirms the selected item. **Approve All** confirms every remaining item
of the displayed result revision across artifacts, including unloaded pages and items
outside the current filter. Show the scope and remaining count before applying the
bulk action. Record the user and the item revisions confirmed by either action.
If the target has changed, show the updated scope and require a new decision before
confirming changed content. Neither action approves the step.

Count unconfirmed items across the result and per artifact. Opening or resolving a
[feedback ticket](tickets.md#user-feedback) leaves item confirmations unchanged.
An approved result retains the actual review status of each item.

## Result approval

Approval applies to the complete step result, including the applicable evidence used to
approve it. A result must satisfy its required checks and clear all applicable blocking
questions and tickets before approval. With `manual`, require confirmation of all current
review items, then a separate **Approve Step** decision. When there are no review items,
the manual gate still requires **Approve Step**. With `auto`
or `unattended`, the [Assistant decides whether to approve](assistant.md#delegated-gate-decisions)
within the recorded delegation. If the Assistant [fails while handling an approval](assistant.md#assistant-unavailable-during-approval),
the user can review and decide the pending result through the same approval operation.
The effective gate and actual item review status still apply. Record the approval actor,
applicable authorization, result and revision, and its evidence.
The resulting approval also applies to [merge](engine.md#commits-and-merge).

Retain approval when the result and the evidence it depends on remain applicable and
unchanged and the effective gate still permits that approval. A commit ID change alone
has no effect. If the result or applicable approval evidence changes, evaluate the current
result under its effective gate. A manual gate requires fresh approval of the revised result.
A delegated gate requires an Assistant decision on the revised result when the recorded
authorization covers it. A workflow answer settles a decision. The gate still applies to
the result that implements it.

## Group chat

Q3 Studio MUST provide a group chat interface where users can review ticket discussions,
answer questions, and follow repair updates. Show who sent each message, its intended
recipient, and the related worktree or revision when it matters to the conversation.
Users can reply to a specific question and see which requests are awaiting a response or
action.

While agents have work queued, show the current participant and its reply
state above the composer, with the number of additional queued replies if
any. Distinguish a pending reply, a response in progress, a budget hold and
an unavailable model or connection. Mark the same state on the ticket in
the side panel, independently of the user reply indicator. Hide activity
when the queue empties. Interrupted calls use the existing escalation.

Questions, replies, and [repair updates](tickets.md#repair-and-verification) appear in the ticket thread.
Record each message's sender, content, reply reference, intended recipients, and mentions.
A reply links to the original message. Replying to a question selects that question when
submitting an answer. The user can add other questions to the answer's explicit scope.

When the Assistant posts a message or submits an answer, record and display
**Assistant** as the sender and answer author, including when it acts at the user's
request. Record the user request or applicable delegation separately as authorization.
For messages and answers submitted directly by the user, record and display **User**.

The shared flow feed aggregates ticket conversations for reading. Send messages,
replies and mentions within a ticket thread. Users can also
[open a ticket](tickets.md#user-feedback) from Group Chat. Use the Assistant for
general conversation outside a ticket.

The user, Assistant and step agents can each mention any other eligible participant
directly. A user can address a step without going through the Assistant. A plain
`@User` draws attention to a message. Only an explicit open question addressed to
the user requires an answer. Only a blocking question holds dependent work.

A direct mention or a question addressed to an agent requests an automatic reply
in the same thread. Addressing the same agent both ways in one message requests
one reply. Reading the feed, quoting a message or listing a recipient alone does
not trigger an agent. A reply can mention another participant, subject to the
[ticket limits](tickets.md#limits-and-escalation).

An eligible step can respond even after its earlier invocation ended. Give it the
relevant thread and permitted evidence for the selected worktree and revision.
Keep the original invocation and its results intact. A discussion request grants
no permission to edit files, start a step run, dispatch a repair or create another
ticket.

An implicit STEP mention uses the ticket's assigned Work and revision even when alternatives exist. A valid
explicit choice overrides that context only for that mention. If the assignment is unresolved and multiple Works
are possible, show the chooser; do not guess, send the message, or dispatch the mention before selection.
Workflow actions use the referenced question or request and its permissions. Handback follows the ticket's repair workflow.

## Acceptance

- User can mention RTL directly. RTL can mention the Assistant and the Assistant
  can mention User in the same thread. A plain `@User` leaves the reply queue
  unchanged. A direct question to User enters that queue while awaiting an answer.
- Mentioning a step whose invocation has finished produces a discussion reply
  without restarting the invocation or changing its outputs.
- Approve All on a filtered page confirms pending items across the displayed result,
  including a second artifact. The manual gate still waits for Approve Step.
- A blocking discussion holds the gate even with zero items remaining. Accepting
  an explanation clears that blocker without granting approval.

- The shared feed opens the original ticket for a reply. An implicit mention in a DV thread uses its assigned Work and revision;
  an explicit valid choice overrides only that mention. A controlled response with no resolvable assignment and multiple
  choices requires selection before sending or dispatch. Mentioning a step alone starts no repair.
- When the user asks the Assistant to answer a DV question, the ticket thread shows
  **Assistant** as the answer author and the answer record links to the user authorization.
- After one of twelve reviewed requirements is edited, eleven confirmations remain valid.
  Under `manual`, the edited item needs review and the complete revised result needs
  approval. Under `auto`, an unreviewed item keeps that status even if the result is approved.
