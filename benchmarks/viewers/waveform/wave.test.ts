import { expect, test } from 'bun:test'
import { act, createElement } from 'react'
import { renderTui } from '../../../tests/runtime/render-tui'
import { Preview, transitions } from './preview'
import { renderLane, styles } from './wave'

test('Transitions covers every ordered pair of digital states', () => {
  const pairs = new Set<string>()
  for (const lane of transitions.slice(1)) {
    const { values, rows } = renderLane(lane, 6, 'Compact')
    expect(Bun.stringWidth(rows[0] ?? '')).toBe(60)
    const states = values.map((v) => (v.length > 1 ? 'D' : v))
    for (let i = 1; i < states.length; i++)
      pairs.add(states.slice(i - 1, i + 1).join(''))
  }
  for (const a of '01xzD')
    for (const b of '01xzD') expect(pairs.has(a + b)).toBe(true)
})

test('Styles preserve edge positions, labels and terminal cell widths', () => {
  for (const style of styles) {
    for (const width of [4, 6, 8, 10, 12, 14]) {
      const clk = renderLane({ name: 'clk', wave: 'p...' }, width, style)
      const bits = renderLane({ name: 'tx', wave: '01.0' }, width, style)
      const bus = renderLane(
        { name: 'data', wave: 'x==z', data: ['A5', '3C'] },
        width,
        style,
      )
      for (const lane of [clk, bits, bus]) {
        for (const row of lane.rows)
          expect(Bun.stringWidth(row)).toBe(width * 4)
      }
      const center = style === 'Compact' ? 0 : 1
      const edges = (row: string) =>
        Array.from(row.matchAll(center ? /\S/g : /[╱╲]/g), (m) => m.index)
      expect(edges(clk.rows[center] ?? '')).toEqual(
        Array.from({ length: 8 }, (_, i) => (i * width) / 2),
      )
      expect(edges(bits.rows[center] ?? '')).toEqual([width, width * 3])
      expect(bus.rows[center]?.indexOf('A5')).toBe(width * 1.5 - 1)
      expect(bus.rows[center]?.indexOf('3C')).toBe(width * 2.5 - 1)
    }
  }
})

test('Clock, transitions and bus labels share the same time axis at every scale', () => {
  for (const width of [4, 6, 8, 10, 12, 14]) {
    const clk = renderLane({ name: 'clk', wave: 'p...' }, width)
    const signal = renderLane({ name: 'valid', wave: '01.0' }, width)
    const bus = renderLane(
      { name: 'data', wave: '=.=.', data: ['A5', '3C'] },
      width,
    )
    for (const lane of [clk, signal, bus]) {
      for (const row of lane.rows) expect(Bun.stringWidth(row)).toBe(width * 4)
    }
    expect(clk.rows[0]?.[width]).toBe('┌')
    expect(clk.rows[0]?.[width + width / 2]).toBe('┐')
    expect(signal.rows[0]?.[width]).toBe('┌')
    expect(signal.rows[2]?.[3 * width]).toBe('└')
    expect(bus.rows[1]?.indexOf('A5')).toBe(width - 1)
    expect(bus.rows[1]?.indexOf('3C')).toBe(width * 3 - 1)
    expect(bus.rows[1]?.[2 * width]).toBe('│')
    expect(bus.values).toEqual(['A5', 'A5', '3C', '3C'])
  }
})

test('Preview distinguishes unknown, high impedance and unsupported commands', () => {
  expect(renderLane({ name: 'bus', wave: 'xz' }, 4).rows[1]).toBe('░░░░┄┄┄┄')
  expect(() => renderLane({ name: 'bus', wave: '0|1' }, 4)).toThrow(
    'Unsupported',
  )
})

test('UART preview fits 80 columns and follows the selected cycle while zooming', async () => {
  const ui = await renderTui(createElement(Preview), {
    width: 80,
    height: 24,
    kittyKeyboard: true,
  })
  async function press(name: string) {
    await act(async () => {
      ui.mockInput.pressKey(name)
    })
    await act(async () => {
      await ui.renderOnce()
    })
  }
  try {
    const frame = ui.captureCharFrame()
    expect(frame).toContain('D7')
    expect(frame).toContain('SP')
    expect(frame).toContain('Q Quit')
    expect(frame).toContain('┌──┐  ┌──┐')
    for (const style of ['Powerline', 'Braille', 'Compact', 'Box']) {
      await press('v')
      const output = ui.captureCharFrame()
      expect(output).toContain(style)
      expect(output).toContain('Cycle 3')
      expect(output).toContain('SP')
      const start = output.indexOf('ST')
      expect(start).toBeGreaterThan(0)
      expect(output.indexOf('D2', start) - start).toBe(18)
    }
    await press('ARROW_UP')
    await press('ARROW_UP')
    for (let i = 0; i < 6; i++) await press('ARROW_RIGHT')
    expect(ui.captureCharFrame()).toContain('Cycle 9')
    expect(ui.captureCharFrame()).toContain('SP')
    await press('TAB')
    expect(ui.captureCharFrame()).toContain('TX FIFO')
    expect(ui.captureCharFrame()).toContain('7E')
    await press('t')
    expect(ui.captureCharFrame()).toContain('Cycle 9')
  } finally {
    await act(async () => {
      ui.renderer.destroy()
    })
  }
})

test('Compact uses crosses for unknown ranges and leaves logic to Z unmarked', () => {
  const draw = (wave: string) =>
    renderLane({ name: 'out', wave }, 4, 'Compact').rows[0]
  expect(draw('0z1z0')).toBe('▁▁▁▁────▔▔▔▔────▁▁▁▁')
  expect(draw('1x0')).toBe('▔▔▔▔╳╳╳╳▁▁▁▁')
  expect(draw('zx.z')).toBe('────╳╳╳╳╳╳────')
})

test('Compact separates lanes with one blank line at 80x24', async () => {
  const ui = await renderTui(createElement(Preview, { compact: true }), {
    width: 80,
    height: 24,
  })
  try {
    const lines = ui.captureCharFrame().split('\n')
    const first = lines.findIndex((line) => line.includes('0 to Z'))
    for (const [index, name] of ['1 to Z', 'Z to 1', 'Z to 0'].entries()) {
      const y = first + 2 * (index + 1)
      expect(lines[y - 1]?.trim()).toBe('')
      expect(lines[y]).toContain(name)
    }
  } finally {
    await act(async () => {
      ui.renderer.destroy()
    })
  }
})
