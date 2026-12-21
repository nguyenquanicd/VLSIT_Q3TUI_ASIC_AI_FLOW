import type { BoxRenderable, Renderable } from '@opentui/core'
import { type TextProps, useKeyboard, useRenderer } from '@opentui/react'
import {
  Children,
  cloneElement,
  createContext,
  Fragment,
  isValidElement,
  type PropsWithChildren,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createStrictContext } from '@tui/lib/ui/create-context'
import { revealFocusedNode } from '@tui/lib/ui/focus/focus-scope'
import type { FloatingRootProps } from '@tui/lib/ui/overlay/floating'
import { PartText } from '@tui/lib/ui/parts'
import { Pressable, type PressableHandle } from '@tui/lib/ui/pressable'
import { useComponentStyles } from '@tui/lib/ui/style-review'
import { commandDefaults } from '@tui/lib/ui/styles'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useControllable } from '@tui/lib/ui/use-controllable'
import { Dialog, DialogContent } from './dialog'
import { Input, type InputHandle } from './input'

type Entry = {
  value: string
  label: string
  keywords: readonly string[]
  disabled: boolean
  select?: (value: string) => void
  ref: RefObject<PressableHandle | null>
}
const matches = (
  entry: Pick<Entry, 'value' | 'label' | 'keywords'>,
  query: string,
) =>
  query
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .every((word) =>
      `${entry.label} ${entry.value} ${entry.keywords.join(' ')}`
        .toLocaleLowerCase()
        .includes(word),
    )
const [Context, useCommand] = createStrictContext<{
  query: string
  setQuery: (query: string) => void
  active: string
  setActive: (value: string) => void
  register: (entry: Entry) => () => void
  count: number
  shouldFilter: boolean
  input: RefObject<InputHandle | null>
}>('Command child')
const CommandItemSelected = createContext(false)
export function Command({
  children,
  value,
  defaultValue = '',
  onValueChange,
  shouldFilter = true,
  loop = true,
}: PropsWithChildren<{
  value?: string
  defaultValue?: string
  onValueChange?: (value: string) => void
  shouldFilter?: boolean
  loop?: boolean
}>) {
  const componentStyle = useComponentStyles('command')

  const [active, setActive] = useControllable(
      value,
      defaultValue,
      onValueChange,
    ),
    [query, setQuery] = useState(''),
    [, refresh] = useState(0)
  const entries = useRef(new Map<string, Entry>()),
    root = useRef<BoxRenderable>(null),
    input = useRef<InputHandle>(null),
    renderer = useRenderer()
  const register = useCallback((entry: Entry) => {
    entries.current.set(entry.value, entry)
    refresh((n) => n + 1)
    return () => {
      entries.current.delete(entry.value)
      refresh((n) => n + 1)
    }
  }, [])
  const available = [...entries.current.values()].filter(
    (entry) => !entry.disabled && (!shouldFilter || matches(entry, query)),
  )
  useLayoutEffect(() => {
    if (!available.some((entry) => entry.value === active) && available[0])
      setActive(available[0].value)
  }, [available, active, setActive])
  useKeyboard((key) => {
    if (
      key.defaultPrevented ||
      key.ctrl ||
      key.meta ||
      key.option ||
      !['up', 'down', 'return'].includes(key.name)
    )
      return
    let focused: Renderable | null | undefined =
      renderer.currentFocusedRenderable
    while (focused && focused !== root.current) focused = focused.parent
    if (!focused) return
    const index = available.findIndex((entry) => entry.value === active)
    if (key.name === 'return') {
      if (available[index]) {
        key.preventDefault()
        key.stopPropagation()
        available[index]?.select?.(active)
      }
      return
    }
    if (!available.length) return
    key.preventDefault()
    key.stopPropagation()
    const raw = index + (key.name === 'up' ? -1 : 1),
      next = loop
        ? (raw + available.length) % available.length
        : Math.max(0, Math.min(raw, available.length - 1))
    const item = available[next]
    if (item) {
      setActive(item.value)
      const node = item.ref.current?.getNode()
      if (node) revealFocusedNode(node)
    }
  })
  return (
    <Context
      value={{
        query,
        setQuery,
        active,
        setActive,
        register,
        count: [...entries.current.values()].filter(
          (entry) => !shouldFilter || matches(entry, query),
        ).length,
        shouldFilter,
        input,
      }}
    >
      <box
        ref={root}
        width="100%"
        flexDirection="column"
        gap={1}
        {...componentStyle('Command', { width: '100%', gap: 1 }, 'box')}
      >
        {children}
      </box>
    </Context>
  )
}
export function CommandInput({
  placeholder = 'Type a command...',
  autoFocus = true,
  focusRing,
  value,
  onValueChange,
}: {
  placeholder?: string
  autoFocus?: boolean
  focusRing?: boolean
  value?: string
  onValueChange?: (value: string) => void
}) {
  const state = useCommand()
  useLayoutEffect(() => {
    if (value !== undefined && value !== state.query) state.setQuery(value)
  }, [value, state.query, state.setQuery])
  return (
    <Input
      ref={state.input}
      label="Search commands"
      placeholder={placeholder}
      autoFocus={autoFocus}
      focusRing={focusRing}
      value={value ?? state.query}
      onValueChange={(next) => {
        if (value === undefined) state.setQuery(next)
        onValueChange?.(next)
      }}
    />
  )
}
export function CommandList({
  children,
  height = 8,
}: PropsWithChildren<{ height?: number }>) {
  const componentStyle = useComponentStyles('command')

  return (
    <scrollbox
      {...commandDefaults.list}
      height={height}
      maxHeight={height}
      minHeight={0}
      scrollY
      scrollX={false}
      focusable={false}
      viewportCulling={false}
      {...componentStyle(
        'CommandList',
        { height: height, ...commandDefaults.list },
        'scrollbox',
      )}
    >
      <box
        flexDirection="column"
        gap={1}
        {...componentStyle('CommandList.box', { gap: 1 }, 'box')}
      >
        {children}
      </box>
    </scrollbox>
  )
}
export function CommandEmpty({
  children = 'No results found.',
}: {
  children?: string
}) {
  const componentStyle = useComponentStyles('command')

  const state = useCommand()
  const theme = useTheme()
  return state.count ? null : (
    <text
      fg={theme.mutedForeground}
      {...componentStyle('CommandEmpty', { fg: theme.mutedForeground }, 'text')}
    >
      {children}
    </text>
  )
}
type CommandItemProps = {
  children: ReactNode
  value?: string
  textValue?: string
  keywords?: readonly string[]
  disabled?: boolean
  focusRing?: boolean
  onSelect?: (value: string) => void
}

function commandItemText(children: ReactNode): string {
  if (typeof children === 'string' || typeof children === 'number')
    return String(children)

  return Children.toArray(children)
    .map((child) => {
      if (isValidElement<PropsWithChildren>(child))
        return child.type === CommandShortcut
          ? ''
          : commandItemText(child.props.children)
      return typeof child === 'string' || typeof child === 'number'
        ? String(child)
        : ''
    })
    .filter(Boolean)
    .join(' ')
}

function renderItemContent(children: ReactNode, fg: string): ReactNode {
  const labelStyle = {
    height: 1,
    minWidth: 0,
    flexShrink: 1,
    wrapMode: 'none',
    truncate: true,
    fg,
  } as const
  return Children.map(children, (child) => {
    if (typeof child === 'string' || typeof child === 'number')
      return (
        <PartText source="command" part="CommandItem.text" {...labelStyle}>
          {String(child)}
        </PartText>
      )
    if (isValidElement<PropsWithChildren>(child) && child.type === Fragment)
      return <Fragment>{renderItemContent(child.props.children, fg)}</Fragment>
    if (isValidElement<TextProps>(child) && child.type === 'text')
      return cloneElement(child, {
        ...labelStyle,
        selectable: false,
        ...child.props,
      })
    return child
  })
}

export function CommandItem({
  children,
  textValue = commandItemText(children),
  value = textValue,
  keywords = [],
  disabled = false,
  focusRing,
  onSelect,
}: CommandItemProps) {
  const state = useCommand(),
    ref = useRef<PressableHandle>(null),
    theme = useTheme(),
    selected = state.active === value
  const register = state.register
  const keywordsKey = keywords.join('\u0000')
  useLayoutEffect(
    () =>
      register({
        value,
        label: textValue,
        keywords: keywordsKey.split('\u0000'),
        disabled,
        select: onSelect,
        ref,
      }),
    [register, value, textValue, keywordsKey, disabled, onSelect],
  )
  if (
    state.shouldFilter &&
    !matches({ value, label: textValue, keywords }, state.query)
  )
    return null
  return (
    <Pressable
      styleSource="command"
      stylePart="CommandItem"
      {...commandDefaults.item}
      ref={ref}
      label={textValue}
      disabled={disabled}
      tabStop={false}
      focusRing={focusRing}
      selected={selected}
      onFocus={() => state.setActive(value)}
      onHoverChange={(hovered) => {
        if (hovered) state.setActive(value)
      }}
      onPress={() => {
        state.setActive(value)
        state.input.current?.focus()
        onSelect?.(value)
      }}
    >
      {typeof children === 'string' ? (
        children
      ) : (
        <CommandItemSelected value={selected}>
          <box {...commandDefaults.itemContent}>
            {renderItemContent(
              children,
              selected ? theme.primaryForeground : theme.foreground,
            )}
          </box>
        </CommandItemSelected>
      )}
    </Pressable>
  )
}
function hasMatch(children: React.ReactNode, query: string): boolean {
  return Children.toArray(children).some((child) => {
    if (!isValidElement<CommandItemProps>(child)) return false
    if (child.type === CommandItem) {
      const label =
        child.props.textValue ?? commandItemText(child.props.children)
      return matches(
        {
          value: child.props.value ?? label,
          label,
          keywords: child.props.keywords ?? [],
        },
        query,
      )
    }
    return hasMatch(child.props.children, query)
  })
}
export function CommandGroup({
  children,
  heading,
}: PropsWithChildren<{ heading?: string }>) {
  const componentStyle = useComponentStyles('command')

  const theme = useTheme()
  const state = useCommand()
  return (
    <box
      flexDirection="column"
      gap={1}
      {...componentStyle('CommandGroup', { gap: 1 }, 'box')}
    >
      {heading && (!state.shouldFilter || hasMatch(children, state.query)) && (
        <text
          fg={theme.mutedForeground}
          {...componentStyle(
            'CommandGroup.text',
            { fg: theme.mutedForeground },
            'text',
          )}
        >
          {heading}
        </text>
      )}
      {children}
    </box>
  )
}
export function CommandShortcut({ children }: { children: string }) {
  const selected = useContext(CommandItemSelected)
  const theme = useTheme()
  return (
    <PartText
      source="command"
      part="CommandShortcut"
      {...commandDefaults.shortcut}
      fg={commandDefaults.shortcutForeground(theme, selected)}
    >
      {children}
    </PartText>
  )
}
export function CommandDialog({ children, ...props }: FloatingRootProps) {
  return (
    <Dialog {...props}>
      <DialogContent width={50} height={18}>
        <Command>{children}</Command>
      </DialogContent>
    </Dialog>
  )
}
export { Separator as CommandSeparator } from './separator'
