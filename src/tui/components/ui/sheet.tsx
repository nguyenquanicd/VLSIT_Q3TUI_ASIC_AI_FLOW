import type { FloatingContentProps } from '@tui/lib/ui/overlay/floating'
import { createFloatingFamily } from '@tui/lib/ui/overlay/floating'

const family = createFloatingFamily('Sheet', {
  modal: true,
  sheet: true,
  showCloseButton: true,
})
export const Sheet = family.Root
export const SheetTrigger = family.Trigger
export function SheetContent({
  side = 'right',
  ...props
}: FloatingContentProps) {
  return <family.Content {...props} side={side} />
}
export const SheetClose = family.Close
export {
  FloatingDescription as SheetDescription,
  FloatingFooter as SheetFooter,
  FloatingHeader as SheetHeader,
  FloatingTitle as SheetTitle,
} from '@tui/lib/ui/overlay/floating'
