import { expect, test } from 'bun:test'
import { selectTickets } from '../../src/server/engine/step-queue'
import type { StepQueueEntry } from '../../src/server/persistence/ticket-store'

function entry(
  id: string,
  stepId = 'rtl.generate',
  status: StepQueueEntry['status'] = 'pending',
): StepQueueEntry {
  return { id, stepId, actor: stepId, workId: `work-${id}`, status }
}

test('waiting preserves the flow hold, while later tickets are eligible in FIFO order', () => {
  const queue = [
    entry('first', undefined, null),
    entry('second'),
    entry('third'),
    entry('lint', 'lint.check'),
  ]
  const result = selectTickets(queue, [], [], 2)
  expect(result.selected.map((p) => p.id)).toEqual(['second', 'lint'])
  expect(result.available).toBe(0)
  const waiting = selectTickets(queue.slice(0, 1), [], [], 1)
  expect(waiting.held.has('rtl.generate')).toBe(true)
  expect(waiting.selected).toEqual([])
  expect(waiting.available).toBe(1)
})
test('one turn per step, reporting checkout and available slot', () => {
  const first = entry('A')
  const queue = [
    first,
    entry('B'),
    { ...entry('C', 'dv.check'), workId: first.workId },
    entry('D', 'lint.check'),
  ]
  expect(
    selectTickets(queue, [], ['rtl.generate'], 2).selected.map((p) => p.id),
  ).toEqual(['C'])
  expect(
    selectTickets(queue, [first], [], 3).selected.map((p) => p.id),
  ).toEqual(['D'])
  expect(selectTickets(queue, [], [], 1).selected.map((p) => p.id)).toEqual([
    'A',
  ])
  expect(selectTickets(queue, [first], ['lint.check'], 2).selected).toEqual([])
})
test('model and budget holds leave slots available to later work', () => {
  const queue = [
    entry('A', undefined, 'budget'),
    entry('B', undefined, 'unavailable'),
    entry('C'),
  ]
  expect(selectTickets(queue, [], [], 1).selected.map((p) => p.id)).toEqual([
    'C',
  ])
})
