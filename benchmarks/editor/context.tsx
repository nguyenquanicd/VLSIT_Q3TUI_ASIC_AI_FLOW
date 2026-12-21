import { strict as assert } from 'node:assert'
import type { TextareaRenderable } from '@opentui/core'
import { act, useLayoutEffect, useRef, useState } from 'react'
import { ProjectProvider } from '@tui/features/project/lib/client'
import {
  CompletionPopup,
  type Suggestions,
} from '@tui/features/workflow/components/completion-popup'
import { useEditorCompletion } from '@tui/features/workflow/hooks/use-editor-completion'
import { ranked } from '@tui/features/workflow/utils/definition-completions'
import { editorDrafts } from '@tui/features/workflow/utils/editor-drafts'
import { editorIndentation } from '@tui/features/workflow/utils/editor-indent'
import { FocusInfoProvider } from '@tui/hooks/use-focus-info'
import { ThemeProvider } from '@tui/lib/ui/theme/provider'
import { openTestProject } from '../../tests/fixtures/project'
import { seedAuthoringFlow } from '../../tests/fixtures/workflow'
import { renderTui } from '../../tests/runtime/render-tui'

function report(name: string, times: number[]) {
  times.sort((a, b) => a - b)
  console.log(
    name,
    ...[0.5, 0.95].map((p) =>
      times[Math.ceil(times.length * p) - 1]?.toFixed(3),
    ),
  )
}
async function measure(name: string, run: (i: number) => unknown, count = 100) {
  const times: number[] = []
  for (let i = 0; i < count + 20; i++) {
    const start = performance.now()
    await run(i)
    if (i >= 20) times.push(performance.now() - start)
  }
  report(name, times)
}

await using project = await openTestProject()
const { client } = project
const { workflow } = client
await seedAuthoringFlow(workflow)
const stage = { kind: 'stage', source: { kind: 'project' }, id: 'rtl' } as const
const original = await workflow.getDefinition(stage)
const noop = () => {}
const line = '      overrides:'
const indent = (s: string) =>
  '\n' + editorIndentation('flow', s, '---\nstages:\n  - rtl:\n' + s)
assert.equal(indent('        as: design'), '\n        ')
assert.equal(indent(line), '\n        ')

async function frames(
  options: string[],
  mode: 'native' | 'indent' | 'suggest' | 'type',
) {
  let node!: TextareaRenderable
  const details = new Map(
    options.map((id) => [id, 'Step from an unsaved stage definition']),
  )
  const typing = mode === 'type'
  const initial = typing ? line + '\n        ' : line
  function Case() {
    const [list, set] = useState<Suggestions>()
    useLayoutEffect(() => {
      node.focus()
    }, [])
    function show(prefix: string) {
      const cursor = node.visualCursor
      set({
        prefix,
        category: 'Step',
        options: ranked(options, prefix),
        index: 0,
        x: node.screenX + cursor.visualCol,
        y: node.screenY + cursor.visualRow,
        details,
      })
    }
    return (
      <ThemeProvider theme="dark">
        <textarea
          ref={(v) => {
            if (v) node = v
          }}
          initialValue={initial}
          width={80}
          height={14}
          onKeyDown={(key) => {
            if (key.name !== 'return' || mode === 'native') return
            key.preventDefault()
            const { row, col } = node.logicalCursor
            node.insertText(indent(node.getTextRangeByCoords(row, 0, row, col)))
            if (mode === 'suggest') show('')
          }}
          onContentChange={() => {
            if (!typing || !node) return
            const { row, col } = node.logicalCursor
            if (row === 1) show(node.getTextRangeByCoords(row, 8, row, col))
          }}
        />
        {list && (
          <CompletionPopup
            list={list}
            close={noop}
            accept={noop}
            select={noop}
          />
        )}
      </ThemeProvider>
    )
  }
  const ui = await renderTui(<Case />, {
    width: 110,
    height: 26,
    kittyKeyboard: true,
    nativeSceneVerify: false,
  })
  const times: number[] = []
  try {
    node.setCursor(typing ? 1 : 0, typing ? 8 : line.length)
    for (let i = 0; i < 120; i++) {
      if (!typing) {
        await act(async () => {
          node.setText(initial)
          node.setCursor(0, line.length)
          ui.mockInput.pressKey('ESCAPE')
        })
        await act(async () => {
          await ui.renderOnce()
        })
      }
      const start = performance.now()
      await act(async () =>
        ui.mockInput.pressKey(typing ? (i % 2 ? 'BACKSPACE' : 's') : 'RETURN'),
      )
      await act(async () => {
        await ui.renderOnce()
      })
      if (i >= 20) times.push(performance.now() - start)
      assert.equal(
        node.plainText,
        typing
          ? initial + (i % 2 ? '' : 's')
          : line + (mode === 'native' ? '\n' : indent(line)),
      )
      assert(node.focused)
      if (i === 25 && (typing || mode === 'suggest'))
        assert(ui.captureCharFrame().includes('step_9:'))
    }
    report(mode, times)
  } finally {
    act(() => ui.renderer.destroy())
  }
}
const parse = async (s: string) => Bun.YAML.parse(s)
async function integrated(content: string) {
  editorDrafts(client).set(original.path, { ...original, cursor: 0, content })
  const initial =
    '---\nstages:\n  - rtl:\n      drop: [step_0]\n      overrides:\n        step_1: {gate: manual}\n---'
  let node!: TextareaRenderable
  function Editor() {
    const ref = useRef<TextareaRenderable | null>(null)
    const completion = useEditorCompletion(
      ref,
      'flow',
      false,
      useRef<number | undefined>(undefined),
      parse,
    )
    useLayoutEffect(() => {
      if (ref.current) {
        node = ref.current
        node.focus()
      }
    }, [])
    return (
      <>
        <textarea
          ref={ref}
          initialValue={initial}
          height={14}
          width={80}
          onKeyDown={completion.keyDown}
          onContentChange={() => completion.show(false)}
        />
        {completion.list && (
          <CompletionPopup
            list={completion.list}
            accept={completion.accept}
            close={completion.close}
            select={completion.select}
          />
        )}
      </>
    )
  }
  const ui = await renderTui(
    <ThemeProvider theme="dark">
      <ProjectProvider value={client}>
        <FocusInfoProvider
          value={{ path: [], hints: [], setOverlays: noop, setFocusInfo: noop }}
        >
          <Editor />
        </FocusInfoProvider>
      </ProjectProvider>
    </ThemeProvider>,
    { width: 110, height: 26, kittyKeyboard: true, nativeSceneVerify: false },
  )
  try {
    const times: number[] = []
    for (let i = 0; i < 120; i++) {
      await act(async () => {
        ui.mockInput.pressKey('ESCAPE')
        node.setText(initial)
        node.setCursor(4, line.length)
      })
      await act(async () => {
        await ui.renderOnce()
      })
      const start = performance.now()
      await act(async () => ui.mockInput.pressKey('RETURN'))
      await act(async () => {
        await ui.renderOnce()
      })
      const deadline = Date.now() + 5000
      while (
        !ui.captureCharFrame().includes('step_9:') &&
        Date.now() < deadline
      ) {
        await act(async () => {
          await Bun.sleep(5)
          await ui.renderOnce()
        })
      }
      if (i >= 20) times.push(performance.now() - start)
      assert.equal(node.logicalCursor.col, 8)
      assert(ui.captureCharFrame().includes('step_9:'))
    }
    report('hook enter', times)
    await measure('hook typing', async (i) => {
      await act(async () => ui.mockInput.pressKey(i % 2 ? 'BACKSPACE' : 's'))
      await act(async () => {
        await ui.renderOnce()
      })
    })
    assert(ui.captureCharFrame().includes('step_9:'))
  } finally {
    act(() => ui.renderer.destroy())
  }
}
console.log('p50 / p95 in ms')
await frames([], 'native')
await frames([], 'indent')
for (const size of [50, 500, 2500]) {
  console.log('size', size)
  const ids = Array.from({ length: size }, (_, i) => i)
  const content = original.content.replace(
    /^steps:.*$/m,
    'steps:\n' + ids.map((i) => '  - spec: { as: step_' + i + ' }').join('\n'),
  )
  const request = { stage, drafts: [{ key: stage, content }] }
  const read = async () => {
    const result = await workflow.previewStage(request)
    if (!result.resolved) throw Error(JSON.stringify(result.diagnostics))
    return result.resolved.steps
  }
  const steps = await read()
  assert.equal(steps.length, size)
  assert.equal(steps[1]?.id, 'step_1')
  await measure('server stage preview', read, 40)
  const flow =
    'stages:\n  - rtl:\n      as: design\n      overrides:\n        # cursor\n        step_1: { gate: manual }\n      drop: [step_0]'
  const yaml = [
    'params:',
    ...ids.map((i) => '  param_' + i + ': { type: string }'),
    'inputs: [input]',
    'modifies: [shared]',
    'outputs:',
    ...ids.map((i) => '  out_' + i + ': { paths: [result_' + i + '] }'),
    'run:',
    ...ids.map((i) => '  - generate: { as: call_' + i + ' }'),
  ].join('\n')
  function parse() {
    const f = Bun.YAML.parse(flow) as {
      stages: [
        {
          rtl: {
            as: string
            overrides: Record<string, unknown>
            drop: string[]
          }
        },
      ]
    }
    const d = Bun.YAML.parse(yaml) as {
      params: Record<string, unknown>
      inputs: string[]
      modifies: string[]
      outputs: Record<string, unknown>
      run: { generate: { as: string } }[]
    }
    return { config: f.stages[0].rtl, d }
  }
  function build({ config, d }: ReturnType<typeof parse>) {
    const drop = new Set(config.drop)
    const active = steps.filter((s) => !drop.has(s.id)).map((s) => s.id)
    const outputs = Object.keys(d.outputs)
    return {
      overrides: active
        .filter((id) => !Object.hasOwn(config.overrides, id))
        .map((id) => id + ':'),
      after: active
        .filter((id) => id !== 'step_2')
        .map((id) => config.as + '.' + id),
      with: Object.keys(d.params),
      next: d.run.map((r) => r.generate.as),
      read: [...d.inputs, ...d.modifies, outputs[0] ?? ''],
      write: [...d.modifies, ...outputs],
    }
  }
  const parsed = parse()
  const index = build(parsed)
  assert.equal(index.overrides[0], 'step_2:')
  assert.equal(index.overrides.length, size - 2)
  assert.equal(index.after[0], 'design.step_1')
  assert(!index.after.includes('design.step_2'))
  assert(index.next.includes('call_1') && index.with.includes('param_1'))
  assert(!index.write.includes('input') && index.read.includes('input'))
  assert(!index.read.includes('out_1') && index.write.includes('out_1'))
  await measure('parse + index', () => build(parse()), 40)
  await measure('index only', () => build(parsed))
  for (const [key, values] of Object.entries(index))
    await measure('filter ' + key, () => ranked(values, '1'))
  await frames(index.overrides, 'suggest')
  await frames(index.overrides, 'type')
  await integrated(content)
}
