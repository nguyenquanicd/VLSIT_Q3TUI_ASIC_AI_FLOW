import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { version } from '../../../../../package.json'

export function AboutDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent width={46} paddingY={1} gap={1}>
        <DialogHeader>
          <DialogTitle>Q3 Studio</DialogTitle>
          <DialogDescription>{`Version ${version}`}</DialogDescription>
        </DialogHeader>
        <text>
          Author and run integrated circuit design workflows in your terminal.
        </text>
        <DialogFooter>
          <DialogClose>Close</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
