// Partial TypeScript port of https://github.com/Wren6991/asciiwave
// Copyright (c) 2020, Luke Wren. BSD-3-Clause, see asciiwave.LICENSE.
import { pl } from '@tui/lib/ui/nerd-fonts/sets/pl'
export type Lane = { name: string; wave: string; data?: string[] }

const clock = { p: '+1-0', P: 'r1-0', n: '-0+1', N: 'f0+1' }
const compact = {
  '0': '▁',
  '1': '▔',
  '+': '╱',
  '-': '╲',
  r: '╱',
  f: '╲',
  x: '╳',
  z: '─',
  fromZ: pl.right_soft_divider,
  toZ: pl.left_soft_divider,
  '<': '╳',
  '>': '╳',
  '=': '╳',
  rail: '',
}

export function drawLane(
  lane: Lane,
  width: number,
  pen: Record<string, string> = compact,
  joinBus = true,
) {
  const glyphs = pen
  const rail = pen.rail ?? ''
  if (!Number.isInteger(width) || width < 4 || width % 2)
    throw Error('Expected an even cycle width')
  const single = pen === compact
  const rows = single ? [''] : ['', '', '']
  const values: string[] = []
  const put = (symbol: string) => {
    const column = glyphs[symbol]
    if (!column) throw Error('Missing waveform glyph')
    if (single) rows[0] += column
    else for (let y = 0; y < 3; y++) rows[y] += column.charAt(y)
  }
  let data = 0
  let previous = ''
  for (const [token] of lane.wave.matchAll(/[^.]\.*|^\.+/g)) {
    const cmd = token.charAt(0)
    const cells = width * token.length
    const next = lane.wave.charAt(values.length + token.length)
    let value = cmd
    if (Object.hasOwn(clock, cmd)) {
      const shape = clock[cmd as keyof typeof clock]
      for (let i = 0; i < cells; i++) {
        const x = i % width
        put(
          shape.charAt(
            x === 0 ? 0 : x < width / 2 ? 1 : x === width / 2 ? 2 : 3,
          ),
        )
      }
      previous = shape.charAt(3)
      value = cmd.toLowerCase() === 'p' ? '↑' : '↓'
    } else if (cmd === '0' || cmd === '1') {
      const edge = (previous === '0' || previous === '1') && previous !== cmd
      if (edge) put(cmd === '1' ? '+' : '-')
      for (let i = edge ? 1 : 0; i < cells; i++) put(cmd)
      previous = cmd
    } else if ('=23456789'.includes(cmd)) {
      value = lane.data?.[data++] ?? ''
      if (!/^[ -~]*$/.test(value) || value.length > cells - 2)
        throw Error('Bus label does not fit')
      const adjacent = joinBus && next !== '' && '=23456789'.includes(next)
      put(previous === 'bus' ? '=' : previous === 'z' ? 'fromZ' : '<')
      const start = Math.floor((cells + Number(adjacent) - value.length) / 2)
      for (let i = 1; i < (adjacent ? cells : cells - 1); i++) {
        if (!single) {
          rows[0] += rail.charAt(0)
          rows[2] += rail.charAt(1)
        }
        rows[single ? 0 : 1] += value[i - start] ?? ' '
      }
      if (!adjacent) put(single && next === 'z' ? 'toZ' : '>')
      previous = adjacent ? 'bus' : ''
    } else if (cmd === 'x' || cmd === 'z') {
      const fromZ = single && cmd === 'x' && previous === 'z'
      const toZ = single && cmd === 'x' && next === 'z'
      if (fromZ) put('fromZ')
      for (let i = fromZ ? 1 : 0; i < cells - Number(toZ); i++) put(cmd)
      if (toZ) put('toZ')
      previous = single && cmd === 'z' ? 'z' : ''
    } else throw Error(`Unsupported waveform command: ${cmd}`)
    for (let i = 0; i < token.length; i++) values.push(value)
  }
  return { rows, values }
}

function record(
  input: unknown,
  allowed: string[],
): input is Record<string, unknown> {
  return (
    !!input &&
    typeof input === 'object' &&
    !Array.isArray(input) &&
    Object.keys(input).every((key) => allowed.includes(key))
  )
}

export function parseWaveform(source: string) {
  if (source.length > 262144) throw Error('Waveform too large')
  const input: unknown = Bun.JSON5.parse(source)
  if (
    !record(input, ['signal']) ||
    !Array.isArray(input.signal) ||
    !input.signal.length ||
    input.signal.length > 1024
  )
    throw Error('Unsupported signal list')
  let width = 6
  let cycles = 0
  let margin = 2
  const lanes = input.signal.map((row: unknown, id: number) => {
    if (!record(row, ['name', 'wave', 'data']))
      throw Error('Unsupported signal options')
    const { name = '', wave, data = [] } = row
    if (
      typeof name !== 'string' ||
      /\p{Cc}/u.test(name) ||
      name.length > 128 ||
      typeof wave !== 'string' ||
      !wave.length ||
      wave.length > 2048 ||
      wave.startsWith('.') ||
      /[^01pPnNxz.=2-9]/.test(wave)
    )
      throw Error('Unsupported signal')
    const labels = typeof data === 'string' ? data.trim().split(/\s+/) : data
    if (
      !Array.isArray(labels) ||
      labels.length > (wave.match(/[=2-9]/g)?.length ?? 0)
    )
      throw Error('Invalid bus data')
    for (const label of labels) {
      if (
        typeof label !== 'string' ||
        /[^ -~]/.test(label) ||
        label.length > 62
      )
        throw Error('Unsupported bus label')
      width = Math.max(width, 2 + label.length + (label.length % 2))
    }
    margin = Math.max(margin, Bun.stringWidth(name) + 2)
    cycles = Math.max(cycles, wave.length)
    return { id, name, wave, data: labels }
  })
  if (cycles * width > 16384) throw Error('Waveform too wide')
  return { lanes, margin, width, cycles }
}
export type WaveformData = ReturnType<typeof parseWaveform>
