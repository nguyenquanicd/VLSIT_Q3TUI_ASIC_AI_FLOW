import { renderMermaidASCII } from 'beautiful-mermaid'
import { render } from 'grok-mermaid'
import { renderBlock } from '../../../src/tui/features/execution/utils/block'

type Sample = [string, string, string]
const blocks: Sample[] = [
  [
    'controller',
    `block
columns 3
space clk[Clock] space
cpu[CPU] ctl[Bus Controller] ram[RAM]
space uart[UART] space
clk --> ctl
cpu --> ctl
ctl --> cpu
ctl --> ram
ram --> ctl
ctl --> uart`,
    'Clock CPU Controller RAM UART',
  ],
  [
    'bend',
    'block\ncolumns 2\nA[CPU] B[RAM] C[DMA] D[UART]\nA --> D',
    'CPU RAM DMA UART',
  ],
  ['detour', 'block\nA[CPU] B[RAM] C[UART]\nA --> C', 'CPU RAM UART'],
  [
    'uart',
    `block-beta
block:UART
  columns 2
  tx["TX FIFO"] rx["RX FIFO"]
  out["TX FSM"] input["RX FSM"]
  baud["Baud Generator"]:2
end
tx --> out
input --> rx`,
    'UART TX RX Baud',
  ],
  [
    'bus',
    `block
columns 3
cpu["CPU"]:2 mem["RAM"]
bus["System Bus"]:3
gpio["GPIO"] space spi["SPI"]
cpu --> bus
mem --> bus
bus --> gpio
bus --> spi`,
    'CPU RAM System GPIO SPI',
  ],
  [
    'link',
    'block\n A["Host"] space:2 B["UART"]\n A-- "Write" -->B',
    'Host UART Write',
  ],
  ...[32, 128].map<Sample>((n) => [
    'grid-' + n,
    'block\ncolumns 8\n' +
      Array.from({ length: n }, (_, i) => 'N' + i).join(' '),
    'N0 N' + (n - 1),
  ]),
]

const cases: Sample[] = [
  ['flow', 'flowchart LR\n A[RX] --> B[Decode] --> C[FIFO]', 'RX Decode FIFO'],
  [
    'branch',
    'flowchart TD\n A[Sample] --> B{Valid?}\n B -->|Yes| C[Push]\n B -->|No| D[Drop]',
    'Sample Valid Yes No Push Drop',
  ],
  [
    'sequence',
    'sequenceDiagram\n Host->>UART: Write\n UART-->>Host: Ack',
    'Host UART Write Ack',
  ],
  [
    'state',
    'stateDiagram-v2\n [*] --> Idle\n Idle --> Busy: start\n Busy --> Idle: done',
    'Idle Busy start done',
  ],
  [
    'class',
    'classDiagram\n class UART {\n +send()\n }\n UART --> FIFO : writes',
    'UART FIFO send writes',
  ],
  ['broken', 'flowchart TD\n A[Start --> B', ''],
  ...[32, 128].map<Sample>((n) => [
    'chain-' + n,
    'flowchart TD\n' +
      Array.from(
        { length: n - 1 },
        (_, i) => ' N' + i + ' --> N' + (i + 1),
      ).join('\n'),
    'N0 N' + (n - 1),
  ]),
]

const engines = {
  beautiful: (source: string) =>
    renderMermaidASCII(source, {
      boxBorderPadding: 0,
      paddingX: 3,
      paddingY: 3,
    }),
  grok: (source: string) => {
    const art = render(source)
    if (!art || art.warnings?.length) throw Error('Incomplete diagram')
    return art.plain.join('\n')
  },
}

const preview = Bun.argv.includes('--preview')
const child = Bun.argv[2] === '--case'
const blockOnly = Bun.argv.includes('--block')
for (const [name, source, labels] of blockOnly ? blocks : cases) {
  if (preview && name.startsWith('grid-')) continue
  if (preview && name.startsWith('chain')) continue
  for (const [engine, draw] of Object.entries(
    blockOnly ? { block: renderBlock } : engines,
  )) {
    if (child && (name !== Bun.argv[3] || engine !== Bun.argv[4])) continue
    if (!child && name.startsWith('chain')) {
      const started = performance.now()
      const result = Bun.spawnSync(
        [process.execPath, import.meta.path, '--case', name, engine],
        { timeout: 3000 },
      )
      console.log(
        result.success
          ? result.stdout.toString().trim()
          : [
              name,
              engine,
              'failed after',
              Math.round(performance.now() - started),
              'ms',
              result.stderr.toString(),
            ].join(' '),
      )
      continue
    }
    let art: string
    try {
      art = draw(source)
    } catch {
      console.log(name, engine, 'rejected')
      continue
    }
    const missing = labels.split(' ').filter((label) => !art.includes(label))
    const status = missing.length
      ? 'missing ' + missing.join(',')
      : labels
        ? 'labels OK'
        : 'accepted malformed input'
    const lines = art.split('\n')
    const size =
      Math.max(...lines.map((line) => Bun.stringWidth(line))) +
      'x' +
      lines.length
    if (preview) {
      console.log(name, engine, size, status, '\n' + art)
      continue
    }
    if (child && engine === 'beautiful') {
      const start = performance.now()
      draw(source)
      console.log(
        name,
        engine,
        size,
        status,
        'second render ms',
        (performance.now() - start).toFixed(3),
      )
      continue
    }
    for (let i = 0; i < 5; i++) draw(source)
    const times = Array.from({ length: 51 }, () => {
      const start = performance.now()
      draw(source)
      return performance.now() - start
    }).sort((a, b) => a - b)
    console.log(
      name,
      engine,
      size,
      status,
      'p50/p95 ms',
      times[25]!.toFixed(3),
      times[48]!.toFixed(3),
    )
  }
}
