import type { ToolCall } from '../../../../api/tools'

export const columns = [
  ['stepId', 'Step', 9],
  ['tool', 'Tool', 6],
  ['worktree', 'Worktree', 9],
  ['cpuCores', 'CPU', 5],
  ['ramBytes', 'RAM', 6],
  ['readBytesPerSecond', 'Read', 8],
  ['writeBytesPerSecond', 'Write', 8],
  ['status', 'Status', 11],
  ['statusAt', 'Updated', 8],
  ['lastLogAt', 'Log time', 8],
] as const
export type Column = (typeof columns)[number][0]
export type Sort = { key: Column; descending: boolean }

export function sortCalls(calls: ToolCall[], sort?: Sort) {
  if (!sort) return calls
  return [...calls].sort((a, b) => {
    const x = a[sort.key],
      y = b[sort.key]
    if (x === y) return 0
    if (x === null) return 1
    if (y === null) return -1
    return (x < y ? -1 : 1) * (sort.descending ? -1 : 1)
  })
}

function bytes(n: number, rate = false) {
  const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, n)) / 10))
  const amount = n / 1024 ** unit
  return `${Number(amount.toFixed(amount < 10 ? 1 : 0))}${['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]}${rate ? '/s' : ''}`
}

export function cell(call: ToolCall, key: Column) {
  const value = call[key]
  if (value === null) return 'N/A'
  if (typeof value === 'number')
    return key === 'cpuCores'
      ? value.toFixed(2)
      : bytes(value, key !== 'ramBytes')
  if (key === 'worktree')
    return value.split(/[\\/]/).filter(Boolean).at(-1) ?? value
  if (key === 'statusAt' || key === 'lastLogAt') return value.slice(11, 19)
  if (key === 'status') return call.waitReason ?? call.progress ?? value
  return value
}
