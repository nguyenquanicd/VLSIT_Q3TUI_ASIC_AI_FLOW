import { defineAddon } from '@q3studio/sdk'

export default defineAddon({
  parsers: {
    async 'lint-log'({ lines, diagnostic, signal }) {
      for await (const line of lines) {
        signal.throwIfAborted()
        const match = /^(.+):(\d+): (error|warning): (.+)$/.exec(line)
        if (!match) continue
        const [, file, number, severity, message] = match
        if (file && message && Number(number) > 0)
          diagnostic({
            file,
            line: Number(number),
            severity: severity === 'error' ? 'error' : 'warning',
            message,
          })
      }
    },
  },
  checks: {
    async 'lint-clean'({ artifacts }) {
      const report = await artifacts.json('lint_report')
      if (
        !report ||
        typeof report !== 'object' ||
        !('errors' in report) ||
        typeof report.errors !== 'number'
      )
        return { passed: false, reason: 'Missing lint error count.' }
      return report.errors === 0
        ? { passed: true }
        : { passed: false, reason: 'Lint reported errors.' }
    },
  },
  async runner(ctx) {
    const result = await ctx.task('lint', { as: 'full_lint' })
    if (result.type !== 'tool' || result.errors === null)
      throw new Error('Lint parser evidence is missing.')
    if (result.errors > 0) {
      await ctx.ticket.create({
        recipient: 'rtl.generate',
        title: 'Lint errors',
        content: `Lint reported ${result.errors} errors. Investigate the RTL and explain the cause.`,
        artifacts: ['rtl'],
      })
    }
    await ctx.checkpoint.save({ lastCall: result.callId })
  },
})
