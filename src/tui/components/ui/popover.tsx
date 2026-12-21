import { createFloatingFamily } from '@tui/lib/ui/overlay/floating'
import { popoverDefaults } from '@tui/lib/ui/styles'

const family = createFloatingFamily('Popover', {
  modal: false,
  ...popoverDefaults,
})
export const Popover = family.Root
export const PopoverTrigger = family.Trigger
export const PopoverContent = family.Content
export const PopoverClose = family.Close
