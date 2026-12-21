// One viewer per process. Synthetic input only.
import { readFileSync } from 'node:fs'
import {
  RGBA,
  StyledText,
  ScrollBoxRenderable,
  type TextChunk,
} from '@opentui/core'
import { useKeyboard, useRenderer } from '@opentui/react'
import { testRender } from '@opentui/react/test-utils'
import { act, useState, useMemo, useLayoutEffect, type ReactNode } from 'react'
import { CodeBlockContent } from '@tui/components/ui/code-block'
import { Table, TableRow, TableCell } from '@tui/components/ui/table'
import { ThemeProvider } from '@tui/lib/ui/theme/provider'
import { useSyntaxStyle } from '@tui/lib/ui/use-syntax-style'

const [kind = '', variant = '', size = '0'] = process.argv.slice(2)
const n = Number(size),
  height = 24
const windowed = variant.startsWith('window'),
  colored = variant.endsWith('color')
const now = () => performance.now()
const rss = () =>
  Number(
    readFileSync('/proc/self/status', 'utf8').match(/VmRSS:\s+(\d+)/)?.[1],
  ) / 1024
const markdown = (i: number) =>
  '## Unit ' +
  i +
  '\n\n**UART** handles frames with \x60baud_rate\x60 and reset.\n\n- Transmit data\n- Receive data\n\n'
const sv = (i: number) =>
  'assign data_' + i + ' = enable ? bus[' + (i % 32) + "] : 1'b0; // UART " + i
const source =
  kind === 'md'
    ? Array.from({ length: Math.ceil(n / 90) }, (_, i) => markdown(i))
        .join('')
        .slice(0, n)
    : kind === 'long'
      ? 'wire ' + 'abcdef0123456789'.repeat(Math.ceil(n / 16)).slice(0, n)
      : kind === 'code'
        ? Array.from({ length: n }, (_, i) => sv(i)).join('\n')
        : ''
const marker =
  kind === 'long'
    ? 'wire'
    : kind === 'code'
      ? 'data_0'
      : kind === 'table'
        ? 'uart_0'
        : 'Unit 0'
let hl: any
const colors = new Map<string, RGBA>()
function highlight(value: string) {
  // Experimental adapter for highlight.js 11.11.1 token trees.
  hl ??= require('highlight.js/lib/core')
  if (!hl.getLanguage('verilog'))
    hl.registerLanguage(
      'verilog',
      require('highlight.js/lib/languages/verilog'),
    )
  const result = hl.highlight(value, { language: 'verilog' })
  if (result.errorRaised) throw result.errorRaised
  const chunks: TextChunk[] = []
  function emit(node: any, scope = 'plain') {
    if (typeof node === 'string') {
      let fg = colors.get(scope)
      if (!fg) {
        fg = RGBA.fromHex(
          scope === 'plain'
            ? '#eeeeee'
            : scope === 'comment'
              ? '#777777'
              : scope === 'keyword'
                ? '#ff5555'
                : '#55aaff',
        )
        colors.set(scope, fg)
      }
      chunks.push({ __isChunk: true, text: node, fg })
    } else for (const child of node.children) emit(child, node.scope ?? scope)
  }
  emit(result._emitter.rootNode)
  return new StyledText(chunks)
}
// Fixture subset only. This is not a complete Markdown renderer.
function compactMarkdown(value: string) {
  const tokens = require('marked').marked.lexer(value)
  const chunks: TextChunk[] = []
  const high = RGBA.fromHex('#99aaff'),
    accent = RGBA.fromHex('#ffaa77')
  function write(text: string, fg?: RGBA) {
    chunks.push({ __isChunk: true, text, fg })
  }
  function visit(t: any, color?: RGBA) {
    const fg =
      t.type === 'heading' || t.type === 'strong'
        ? high
        : t.type === 'codespan'
          ? accent
          : color
    if (t.type === 'list') {
      for (const item of t.items) {
        write('- ')
        visit(item)
        write('\n')
      }
    } else if (t.tokens) for (const token of t.tokens) visit(token, fg)
    else if (t.text) write(t.text, fg)
    if (['paragraph', 'heading', 'space'].includes(t.type)) write('\n')
  }
  for (const t of tokens) visit(t)
  return new StyledText(chunks)
}
let toggle: (b: boolean) => void
let keys = 0
function Viewer() {
  const syntax = useSyntaxStyle()
  const renderer = useRenderer()
  const [offset, setOffset] = useState(0)
  const lines = useMemo(
    () => (windowed && kind === 'code' ? source.split('\n') : []),
    [],
  )
  const buffered = variant === 'window-buffer-color'
  const start = buffered
    ? Math.floor(offset / height) * height
    : windowed
      ? offset
      : 0
  const raw =
    kind === 'long' && windowed
      ? source.slice(start, start + 120)
      : windowed && kind === 'code'
        ? lines.slice(start, start + height * (buffered ? 2 : 1)).join('\n')
        : source
  const text = useMemo(() => (colored ? highlight(raw) : raw), [raw])
  useLayoutEffect(() => {
    if (!buffered) return
    const box = renderer.root.findDescendantById('viewport')
    if (box instanceof ScrollBoxRenderable) box.scrollTop = offset - start
  }, [buffered, offset, start, renderer])
  useKeyboard((key) => {
    if (!['up', 'down'].includes(key.name)) return
    keys++
    const delta = key.name === 'down' ? 1 : -1
    if (windowed) setOffset((x) => Math.max(0, x + delta))
    else {
      const scroll = renderer.root.findDescendantById('viewport')
      if (!(scroll instanceof ScrollBoxRenderable))
        throw Error('missing viewport')
      if (kind === 'long') scroll.scrollLeft += delta
      else scroll.scrollTop += delta
    }
  })
  if (variant === 'tcn')
    return (
      <CodeBlockContent
        id="viewport"
        lineNumbers
        height={height}
        maxHeight={height}
      >
        {raw}
      </CodeBlockContent>
    )
  const count = windowed
    ? Math.min(n - start, kind === 'table' ? 12 : height)
    : n
  let body: ReactNode
  if (kind === 'md' && variant === 'plain')
    body = <markdown content={source} syntaxStyle={syntax} />
  else if (kind === 'md') {
    const prefix = variant === 'page' ? source.slice(0, 4096) : source
    const input =
      variant === 'page'
        ? prefix.slice(0, prefix.lastIndexOf('## Unit'))
        : prefix
    body = <text content={compactMarkdown(input)} flexShrink={0} />
  } else if (kind === 'sections' && variant === 'page')
    body = (
      <text
        content={compactMarkdown(
          Array.from({ length: Math.min(n, 8) }, (_, i) => markdown(i)).join(
            '',
          ),
        )}
        flexShrink={0}
      />
    )
  else if (kind === 'sections')
    body = Array.from({ length: count }, (_, i) => (
      <markdown
        key={start + i}
        content={markdown(start + i)}
        syntaxStyle={syntax}
        flexShrink={0}
      />
    ))
  else if (variant === 'window-flat')
    body = (
      <text
        wrapMode="none"
        content={Array.from(
          { length: count },
          (_, i) => ('uart_' + (start + i)).padEnd(24) + '2       1',
        ).join('\n')}
      />
    )
  else if (kind === 'table')
    body = (
      <Table>
        {Array.from({ length: count }, (_, i) => (
          <TableRow key={start + i}>
            <TableCell>{'uart_' + (start + i)}</TableCell>
            <TableCell>2</TableCell>
            <TableCell>1</TableCell>
          </TableRow>
        ))}
      </Table>
    )
  else if (kind === 'long')
    body = (
      <text wrapMode="none" width={raw.length}>
        {raw}
      </text>
    )
  else
    body = (
      <line-number
        width="100%"
        lineNumberOffset={start}
        showLineNumbers
        paddingRight={1}
        flexShrink={0}
      >
        <text wrapMode="none" content={text} />
      </line-number>
    )
  return (
    <scrollbox
      id="viewport"
      height={height}
      scrollX={kind === 'long'}
      scrollY={kind !== 'long'}
      viewportCulling={false}
    >
      {body}
    </scrollbox>
  )
}
function Host() {
  const [visible, setVisible] = useState(false)
  toggle = setVisible
  return (
    <ThemeProvider theme="dark">
      {visible ? <Viewer /> : <text>Other tab</text>}
    </ThemeProvider>
  )
}

let ui!: Awaited<ReturnType<typeof testRender>>
await act(async () => {
  ui = await testRender(<Host />, {
    width: 100,
    height,
    nativeSceneVerify: false,
    kittyKeyboard: true,
  })
})
const frame = async (fn: () => void) => {
  const t = now()
  await act(async () => {
    fn()
  })
  await act(async () => {
    await ui.renderOnce()
  })
  return now() - t
}
await frame(() => {})
const base = rss(),
  cpu = process.cpuUsage(),
  t = now()
async function mount() {
  const start = now()
  await frame(() => toggle(true))
  while (!ui.captureCharFrame().includes(marker)) {
    if (now() - start > 4000)
      throw Error('missing marker ' + ui.captureCharFrame().slice(0, 300))
    await Bun.sleep(4)
    await frame(() => {})
  }
  return now() - start
}
const first = await mount()
const screen = ui.captureCharFrame()
const spans = ui.captureSpans().lines[0]?.spans ?? []
if (
  colored &&
  new Set(spans.filter((s) => s.text.trim()).map((s) => s.fg.toString())).size <
    3
)
  throw Error('no color')
const mounted = rss()
const scroll: number[] = []
const frames = Number(
  process.env.FRAMES ??
    (variant === 'window-flat' || variant === 'window-buffer-color' ? 120 : 20),
)
for (let i = 0; i < frames; i++) {
  const down = i < frames / 2
  scroll.push(
    await frame(() => ui.mockInput.pressKey(down ? 'ARROW_DOWN' : 'ARROW_UP')),
  )
  if (i === 0 && screen === ui.captureCharFrame())
    throw Error('scroll did not change frame')
  if (windowed && frames > 20) {
    const row = down ? i + 1 : frames - i - 1
    if (
      !ui
        .captureCharFrame()
        .split('\n')[0]
        ?.includes((kind === 'code' ? 'data_' : 'uart_') + row + ' ')
    )
      throw Error(
        'wrong visible row ' + row + ' ' + ui.captureCharFrame().slice(0, 90),
      )
  }
}
if (keys !== frames || !ui.captureCharFrame().includes(marker))
  throw Error('scroll reversal failed')
const resize = await frame(() => ui.resize(80, height))
if (!ui.captureCharFrame().includes(marker)) throw Error('resize lost content')
const leave = await frame(() => toggle(false))
if (!ui.captureCharFrame().includes('Other tab')) throw Error('tab stuck')
const reopen = await mount()
const elapsed = now() - t
const used = process.cpuUsage(cpu)
const peak = process.resourceUsage().maxRSS / 1024
await frame(() => toggle(false))
Bun.gc(true)
const retained = rss() - base
act(() => ui.renderer.destroy())
const numbers = {
  first,
  resize,
  leave,
  reopen,
  elapsed,
  cpuMs: (used.user + used.system) / 1000,
  base,
  delta: mounted - base,
  retained,
  peak,
}
const round = (x: number) => Math.round(x * 100) / 100
console.log(
  JSON.stringify({
    kind,
    variant,
    n,
    bytes: source.length,
    ...Object.fromEntries(
      Object.entries(numbers).map(([k, v]) => [k, round(v)]),
    ),
    scroll: scroll.map(round),
  }),
)
process.exit(0)
