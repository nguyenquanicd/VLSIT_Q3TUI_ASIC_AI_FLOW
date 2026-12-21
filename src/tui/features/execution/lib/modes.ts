import { md } from '@tui/lib/ui/nerd-fonts/sets/md'

export const modes = [
  { value: 'default', label: 'Default', icon: md.file_cog_outline },
  { value: 'manual', label: 'Manual', icon: md.hand_back_right_outline },
  { value: 'auto', label: 'Auto', icon: md.robot_outline },
  {
    value: 'unattended',
    label: 'Unattended',
    icon: md.robot_industrial_outline,
  },
] as const
