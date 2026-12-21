import { PartBox } from '@tui/lib/ui/parts'
import { skeletonDefaults } from '@tui/lib/ui/styles'
import { useTheme } from '@tui/lib/ui/theme/use-theme'

export function Skeleton({
  width = skeletonDefaults.width,
  height = skeletonDefaults.height,
}: {
  width?: number | `${number}%`
  height?: number
}) {
  const theme = useTheme()
  return (
    <PartBox
      source="skeleton"
      part="Skeleton"
      width={width}
      height={height}
      flexShrink={0}
      backgroundColor={theme.muted}
    />
  )
}
