import { md } from '@tui/lib/ui/nerd-fonts/sets/md'

const glyphs: Readonly<Record<string, string>> = {
  Ctrl: md.apple_keyboard_control,
  Shift: md.apple_keyboard_shift,
  Alt: md.apple_keyboard_option,
  Enter: md.keyboard_return,
  Esc: md.keyboard_esc,
  Tab: md.keyboard_tab,
  Space: md.keyboard_space,
  Backspace: md.backspace_outline,
  '↑↓': md.arrow_up_down,
  '←→': md.arrow_left_right,
  F1: md.keyboard_f1,
  F2: md.keyboard_f2,
  F3: md.keyboard_f3,
  F4: md.keyboard_f4,
  F5: md.keyboard_f5,
  F6: md.keyboard_f6,
  F7: md.keyboard_f7,
  F8: md.keyboard_f8,
  F9: md.keyboard_f9,
  F10: md.keyboard_f10,
  F11: md.keyboard_f11,
  F12: md.keyboard_f12,
}

export function formatShortcut(key: string) {
  return key
    .split('+')
    .map((part) => glyphs[part] ?? part)
    .join('')
}
