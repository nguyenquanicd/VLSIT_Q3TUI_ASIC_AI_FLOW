// Partial TypeScript port of https://github.com/Wren6991/asciiwave
// Copyright (c) 2020, Luke Wren. BSD-3-Clause, see LICENSE.
// Preview only: one beat per command, fixed-width ASCII labels.
import { pl } from '@tui/lib/ui/nerd-fonts/sets/pl'
import { ple } from '@tui/lib/ui/nerd-fonts/sets/ple'
import {
  drawLane,
  type Lane,
} from '../../../src/tui/features/execution/utils/waveform'

export type { Lane }

const box = {
  '0': '  ─',
  '1': '─  ',
  '+': '┌│┘',
  '-': '┐│└',
  r: '┏┃┛',
  f: '┓┃┗',
  x: '░░░',
  z: ' ┄ ',
  '<': '╭│╰',
  '>': '╮│╯',
  '=': '┬│┴',
  rail: '──',
}

// Each symbol is one vertical column. Keep the rails at the edges of
// the middle line to meet the full-height Powerline slopes.
const rising = ` ${ple.forwardslash_separator} `
const falling = ` ${ple.backslash_separator} `
const powerline = {
  ...box,
  '0': '  ▔',
  '1': '▁  ',
  '+': rising,
  '-': falling,
  r: rising,
  f: falling,
  '<': ` ${pl.right_soft_divider} `,
  '>': ` ${pl.left_soft_divider} `,
  rail: '▁▔',
}
const braille = {
  ...box,
  '0': '  ⠉',
  '1': '⣀  ',
  '+': '⢀⡜⠁',
  '-': '⡀⢣⠈',
  r: '⢀⡜⠁',
  f: '⡀⢣⠈',
  '<': '⢀⢎⠈',
  '>': '⡀⡱⠁',
  x: '⢕⡪⢕',
  z: ' ⠒ ',
  rail: '⣀⠉',
}
export const styles = ['Box', 'Powerline', 'Braille', 'Compact'] as const
const pens = {
  Box: box,
  Powerline: powerline,
  Braille: braille,
}
export function renderLane(
  lane: Lane,
  width: number,
  style: (typeof styles)[number] = 'Box',
) {
  return style === 'Compact'
    ? drawLane(lane, width)
    : drawLane(lane, width, pens[style], style === 'Box')
}
