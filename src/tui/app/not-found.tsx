import { useTheme } from '@tui/lib/ui/theme/use-theme'
export default function NotFound() {
  return <text fg={useTheme().foreground}>Page not found</text>
}
