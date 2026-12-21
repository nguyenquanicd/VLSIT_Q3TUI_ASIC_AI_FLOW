import {
  type BoxOptions,
  MouseEvent,
  type ScrollBoxRenderable,
} from '@opentui/core'
import { type PropsWithChildren, type Ref, useImperativeHandle } from 'react'
import { useFocusRing } from '@tui/lib/ui/focus/focus-ring'
import {
  type FocusableHandle,
  useFocusable,
} from '@tui/lib/ui/focus/use-focusable'
import { createHorizontalScrollbar } from '@tui/lib/ui/scrollbar'
import { useComponentStyles } from '@tui/lib/ui/style-review'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
export type ScrollAreaHandle = FocusableHandle & {
  scrollTo: (position: number) => void
}
type ScrollAreaLayout = Pick<
  BoxOptions,
  | 'width'
  | 'height'
  | 'minWidth'
  | 'maxWidth'
  | 'minHeight'
  | 'maxHeight'
  | 'flexGrow'
  | 'flexShrink'
  | 'flexBasis'
>
export function ScrollArea({
  children,
  width = '100%',
  height,
  flexGrow,
  minWidth = 0,
  maxWidth = flexGrow === undefined && width !== 'auto' ? width : '100%',
  minHeight = 0,
  maxHeight,
  flexShrink = 1,
  flexBasis,
  orientation = 'vertical',
  focusable = true,
  focusRing = true,
  label = 'Scroll area',
  ref,
}: PropsWithChildren<
  ScrollAreaLayout & {
    orientation?: 'horizontal' | 'vertical' | 'both'
    focusable?: boolean
    focusRing?: boolean
    label?: string
    ref?: Ref<ScrollAreaHandle>
  }
>) {
  const componentStyle = useComponentStyles('scroll-area')

  const theme = useTheme()
  const focus = useFocusable<ScrollBoxRenderable>({
    label,
    disabled: !focusable,
  })
  const props = focus.getFocusProps()
  useFocusRing(props.ref, focusRing && focus.focused, theme.ring)
  useImperativeHandle(
    ref,
    () => ({
      ...focus.handle,
      scrollTo: (position) => {
        const node = props.ref.current
        if (node) {
          if (orientation === 'horizontal') node.scrollLeft = position
          else node.scrollTop = position
        }
      },
    }),
    [focus.handle, props.ref, orientation],
  )
  const style = componentStyle(
    'ScrollArea',
    {
      width,
      height,
      minWidth,
      maxWidth,
      minHeight,
      maxHeight,
      backgroundColor: theme.background,
    },
    'scrollbox',
  )
  const viewportHeight = (style.height ?? height) as BoxOptions['height']
  const paintScrollbar = createHorizontalScrollbar(
    theme.muted,
    theme.mutedForeground,
  )
  return (
    <box
      width={(style.width ?? width) as BoxOptions['width']}
      height={viewportHeight}
      minWidth={(style.minWidth ?? minWidth) as BoxOptions['minWidth']}
      maxWidth={(style.maxWidth ?? maxWidth) as BoxOptions['maxWidth']}
      minHeight={(style.minHeight ?? minHeight) as BoxOptions['minHeight']}
      maxHeight={(style.maxHeight ?? maxHeight) as BoxOptions['maxHeight']}
      flexGrow={flexGrow ?? (viewportHeight == null ? 1 : 0)}
      flexShrink={flexShrink}
      flexBasis={flexBasis ?? (viewportHeight == null ? 0 : 'auto')}
    >
      <scrollbox
        {...props}
        maxWidth="100%"
        flexShrink={0}
        scrollX={orientation !== 'vertical'}
        scrollY={orientation !== 'horizontal'}
        viewportCulling={false}
        backgroundColor={theme.background}
        scrollbarOptions={{
          trackOptions: {
            backgroundColor: theme.muted,
            foregroundColor: theme.mutedForeground,
          },
        }}
        {...style}
        width="100%"
        height="100%"
      >
        {children}
      </scrollbox>
      {/* A later sibling paints after native bars, within the normal scene layer.
          Keep its cell on the bar and forward pointer events to native scrolling. */}
      <box
        visible={orientation !== 'vertical'}
        position="absolute"
        bottom={0}
        left={0}
        width={1}
        height={1}
        overflow="visible"
        onMouse={(event) => {
          const node = props.ref.current
          if (node) node.processMouseEvent(new MouseEvent(node, event))
          event.stopPropagation()
        }}
        renderAfter={(buffer) => {
          const node = props.ref.current
          if (node) paintScrollbar.call(node, buffer)
        }}
      />
    </box>
  )
}
