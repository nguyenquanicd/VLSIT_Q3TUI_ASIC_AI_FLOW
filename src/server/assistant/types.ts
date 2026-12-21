import type { DetailRef } from '../../api/common'
import type { Approval, ResultRef } from '../../api/review'
import type { Answer, SubmitAnswerRequest } from '../../api/tickets'

export type Call = (
  route: string,
  input?: unknown,
  authorization?: DetailRef,
  expectedDefinitionRevision?: string,
) => Promise<unknown>
export type Decide = (
  prompt: string,
  executionId: string,
  signal: AbortSignal,
) => Promise<string>
export type Decisions = {
  approve: (ref: ResultRef, authorization: DetailRef) => Promise<Approval>
  answer: (
    request: SubmitAnswerRequest,
    authorization: DetailRef,
  ) => Promise<Answer>
}
