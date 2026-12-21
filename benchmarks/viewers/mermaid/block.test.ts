import { expect, test } from 'bun:test'
import { layoutBlock,renderBlock } from '../../../src/tui/features/execution/utils/block'

test('cross only perpendicular wire interiors when a clear path is unavailable', () => {
  const input = 'block\ncolumns 2\nA B C D\nA --> D\nA --> B\nB --> C'
  expect(renderBlock(input)).toBe(renderBlock(input, false))
  const blocked = input + '\nC --> D'
  expect(() => renderBlock(blocked, false, false)).toThrow('No clear path')
  expect(renderBlock(blocked, false)).not.toContain('╪')
  const rows = renderBlock(blocked).split('\n')
  expect(rows[5]).toMatch(/[┌─]╪─/)
  const x = rows[5]!.indexOf('╪')
  expect(rows[4]![x]).toBe('│')
  expect(rows[6]![x]).toBe('│')
})

test('retries preserve successful layouts and recover a reversed five-column bus', () => {
  const simple = 'block\nA B\nA --> B'
  expect(renderBlock(simple)).toBe(renderBlock(simple, true, false))
  const input = [
    'block',
    'columns 5',
    'N000 N001 N002 N003 N004 N005 N006 N007 N008 N009',
    'N000 --> N009',
    'N001 --> N008',
    'N002 --> N007',
    'N003 --> N006',
    'N004 --> N005',
  ].join('\n')
  expect(() => renderBlock(input, true, false)).toThrow('No clear path')
  const art = renderBlock(input)
  expect(art.match(/[▶◀▲▼]/g)).toHaveLength(5)
  expect(renderBlock(input)).toBe(art)
})

test('nested UART uses both columns and opposite links', () => {
  const lines = renderBlock(
    'block-beta\nblock:UART\ncolumns 2\nTX RX\nA B\nClock:2\nend\nTX --> A\nB --> RX',
  ).split('\n')
  expect(lines).toHaveLength(17)
  expect(lines[1]).toContain('UART')
  expect(lines[4]).toMatch(/TX.*RX/)
  expect(lines[5]).toMatch(/─┬─.*─▲─/)
  expect(lines[8]).toMatch(/─▼─.*─┴─/)
  expect(lines[14]).toContain('Clock')
  expect(lines[14]?.split('│')).toHaveLength(5)
  expect(new Set(lines.map((line) => Bun.stringWidth(line))).size).toBe(1)
})

test('spacers, labeled edges and wide text preserve alignment', () => {
  const art = renderBlock(
    'block\ncolumns auto\nA["接口"] space:2 B[UART]\nA-- "Write" -->B',
  )
  expect(art).toContain('Write')
  expect(art).toMatch(/接口 ├─+▶ UART/)
  expect(
    new Set(art.split('\n').map((line) => Bun.stringWidth(line))).size,
  ).toBe(1)
  expect(renderBlock('block\nA B\nB --> A')).toContain(' A ◀─────┤ B ')
  expect(renderBlock('block\nA B\nA --- B')).toContain('├─────┤')
})

test('spanning bus connects separate ports', () => {
  const art = renderBlock(
    'block\ncolumns 3\nA:2 B\nBUS:3\nC space D\nA --> BUS\nB --> BUS\nBUS --> C\nBUS --> D',
  )
  expect(art.match(/▼/g)).toHaveLength(4)
  expect(art.split('\n')[10]).toMatch(/─▼─.*─▼─/)
})

test('elbows run down the middle of a free channel', () => {
  const rows = renderBlock('block\ncolumns 2\nA B C D\nA --> D').split('\n')
  expect(rows[1]).toContain('├──┐  │')
  expect(rows[6]).toContain('│  └──▶ D')
  expect(rows[3]?.trim()).toBe('│')
})

test('a blocked link detours around the intervening block', () => {
  const rows = renderBlock('block\nA B C\nA --> C').split('\n')
  expect(rows[1]).toContain('│ B │')
  expect(rows[2]).toMatch(/─┬─.*└───┘.*─▲─/)
  expect(rows[3]).toMatch(/└─+┘/)
})

test('a second link avoids occupied ports', () => {
  const rows = renderBlock('block\nA B\nA --> B\nB --> A')
  expect(rows).toContain('├─────▶')
  expect(rows).toContain('◀─────┤')
  expect(rows.split('\n')[2]).toContain('│ A │     │ B │')
})

test('eight independent connections fit around a larger central block', () => {
  const edges = ['N', 'E', 'S', 'W', 'NW', 'NE', 'SW', 'SE'].map(
    (id) => 'Hub --> ' + id,
  )
  const art = renderBlock(
    ['block', 'columns 3', 'NW N NE', 'W Hub E', 'SW S SE', ...edges].join(
      '\n',
    ),
  )
  expect(art.match(/[▶◀▲▼]/g)).toHaveLength(8)
  expect(art.match(/[├┬┤┴]/g)).toHaveLength(8)
})

test('three parallel links use separate rows and preserve spacing', () => {
  const rows = renderBlock(
    'block\nCPU RAM\nCPU --> RAM\nRAM --> CPU\nCPU --> RAM',
  ).split('\n')
  expect(rows).toHaveLength(7)
  expect(rows[1]).toContain('├─────▶')
  expect(rows[3]).toContain('◀─────┤')
  expect(rows[5]).toContain('├─────▶')
})

test('short labels keep a compact box in a wide column', () => {
  const rows = renderBlock('block\ncolumns 1\nA[Controller] B[IO]').split('\n')
  expect(rows[1]).toBe('│ Controller │')
  expect(rows[6]).toBe('    │ IO │')
})

test('reject unsupported diagrams instead of drawing misleading output', () => {
  for (const source of [
    'columns 2\nA:3',
    'A B A',
    'A B\nA --> C',
    'A\nA --> A',
    'A((CPU))',
    'block:a\nB',
    'A:9999',
    'columns 129\nA',
    'space',
    'end',
    'A B\nA -- "No room" --> B',
  ]) {
    expect(() => renderBlock('block\n' + source)).toThrow()
  }
})

test('interactive Mermaid coordinates follow the final trimmed drawing',()=>{
 const source='block\ncolumns 1\nA B\nA --> B'
 const result=layoutBlock(source)
 expect(result.art).toBe(renderBlock(source))
 expect(result.nodes.get('A')).toMatchObject({x:0,y:0})
 const rows=result.art.split('\n')
 const wire=result.links.get('A:B')??[]
 expect(wire.map(({x,y})=>rows[y]?.[x]).join('')).toBe('\u252c\u2502\u2502\u25bc')
})

test('group frames let a connection reach the inner blocks',()=>{
 const source='block\ncolumns 1\nblock:g0["First stage"]\nA\nend\nblock:g1["Next stage"]\nB\nend\nA --> B'
 const {nodes,links,art}=layoutBlock(source,{openGroups:true})
 const path=links.get('A:B')??[]
 const rows=art.split('\n')
 expect(art).toContain('First stage')
 expect(path[0]?.y).toBe(nodes.get('A')!.y+2)
 expect(path.at(-1)?.y).toBe(nodes.get('B')!.y)
 for(const y of [nodes.get('g0')!.y+nodes.get('g0')!.h-1,nodes.get('g1')!.y]){
 const crossing=path.find(p=>p.y===y)
 expect(crossing).toBeDefined()
 expect(rows[y]?.[crossing!.x]).toBe('\u2502')
 }
})
