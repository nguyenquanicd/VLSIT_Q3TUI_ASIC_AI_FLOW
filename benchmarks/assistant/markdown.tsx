// Run with `bun benchmarks/assistant/markdown.tsx [--frames]`.
// Compare the same harness on both revisions, without concurrent test jobs.
import { act, useState } from 'react'
import { AssistantMessage } from '../../src/tui/features/assistant/components/assistant-message'
import { ThemeProvider } from '../../src/tui/lib/ui/theme/provider'
import { renderTui } from '../../tests/runtime/render-tui'

const reply = [
  '# Kết quả kiểm tra timing',
  '**Chưa đạt.** Có 2 đường tín hiệu vi phạm ở `core_clk`.',
  '## 1. Tóm tắt',
  [
    '| Hạng mục | Trạng thái | Kết quả |',
    '| :--- | :---: | ---: |',
    '| Setup timing | Không đạt | -0.18 ns |',
    '| Hold timing | Đạt | +0.05 ns |',
  ].join('\n'),
  '## 2. Cách xử lý',
  '1. Kiểm tra `constraints/top.sdc` và chu kỳ clock.\n2. Đọc báo cáo để xác định đường dữ liệu dài nhất.',
  '```tcl\nreport_timing -max_paths 5 -delay_type max\n```',
  '> Lưu ý: chưa thay đổi cấu hình. Giữ nguyên chu kỳ clock.',
  'Xem [báo cáo timing](reports/synthesis/timing_summary.rpt) để so sánh.',
].join('\n\n')

function summary(samples: number[]) {
  samples.sort((a, b) => a - b)
  const at = (q: number) =>
    Number(samples[Math.ceil(q * samples.length) - 1]?.toFixed(2))
  return { medianMs: at(0.5), p95Ms: at(0.95) }
}

for (const width of [32, 56]) {
  let update!: (step: number) => void
  function Fixture() {
    const [step, setStep] = useState(0)
    update = setStep
    return (
      <ThemeProvider theme="dark">
        <AssistantMessage
          role="assistant"
          text={step === 0 ? reply : reply.slice(0, -step)}
          state={step === 0 ? { status: 'completed' } : { status: 'running' }}
        />
      </ThemeProvider>
    )
  }
  const ui = await renderTui(<Fixture />, { width, height: 80 })
  try {
    const stream: number[] = []
    const settle: number[] = []
    // One shortened reply, one appended delta, then the completed reply.
    // Include React and three headless paints to settle measured layout.
    for (let round = -5; round < 40; round++) {
      for (const step of [20, 10, 0]) {
        const start = performance.now()
        await act(async () => update(step))
        for (let pass = 0; pass < 3; pass++) await act(() => ui.renderOnce())
        const elapsed = performance.now() - start
        if (round >= 0 && step !== 20) (step ? stream : settle).push(elapsed)
      }
    }
    const frame = ui.captureCharFrame().trimEnd()
    if (!frame.includes('so sánh.') || !frame.includes('Setup'))
      throw Error('Incomplete benchmark frame')
    console.log({
      width,
      rows: frame.split('\n').length,
      stream: summary(stream),
      settle: summary(settle),
    })
    if (process.argv.includes('--frames'))
      console.log(
        frame
          .split('\n')
          .map((line) => line.trimEnd())
          .join('\n'),
      )
  } finally {
    await act(() => ui.dispose())
  }
}
