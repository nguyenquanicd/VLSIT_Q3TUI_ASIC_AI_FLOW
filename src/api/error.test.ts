import { expect, test } from 'bun:test'
import { ApiError } from './error'

test('a rejected call exposes an ApiError through the standard Error interface', async () => {
  const failure = new ApiError('UNAVAILABLE', 'Server disconnected')
  expect(failure).toBeInstanceOf(Error)
  expect(failure.name).toBe('ApiError')
  expect(failure.message).toBe('Server disconnected')
  expect(failure.details).toEqual({})
  await expect(Promise.reject(failure)).rejects.toBeInstanceOf(ApiError)
})

test('a conflict distinguishes the attempted revision from its replacement', () => {
  const target = { kind: 'result', id: 'result-1', revision: 'rev-1' }
  const error = new ApiError('CONFLICT', 'Result changed', {
    target,
    currentRevision: 'rev-2',
  })
  expect(error.code).toBe('CONFLICT')
  expect(error.details.target).toEqual(target)
  expect(error.details.currentRevision).toBe('rev-2')
})

test('validation failures identify the offending declaration', () => {
  const location = { path: 'steps/lint/STEP.md', line: 8, column: 3 }
  const error = new ApiError('VALIDATION_ERROR', 'Invalid input', { location })
  expect(error.details.location).toEqual(location)
})

test('a caller can distinguish permission and prerequisite failures by code', () => {
  const target = { kind: 'execution', id: 'exec-1' }
  const denied = new ApiError('PERMISSION_DENIED', 'Cannot resume', { target })
  const blocked = new ApiError('BLOCKED', 'Cannot resume', { target })
  expect(denied.code).toBe('PERMISSION_DENIED')
  expect(blocked.code).toBe('BLOCKED')
})
