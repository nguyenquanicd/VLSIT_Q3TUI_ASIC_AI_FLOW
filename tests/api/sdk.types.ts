import { defineAddon, type ToolResult } from '@q3studio/sdk'
import lint from '../fixtures/sdk/steps/lint/addons'

export const parser = lint.parsers['lint-log']
// @ts-expect-error Registration keys should not widen to arbitrary strings.
export const unknownParser = lint.parsers.missing

export const addon = defineAddon({
  parsers: {
    parse(ctx) {
      // @ts-expect-error A parser cannot dispatch tasks.
      ctx.task('compile')
      // @ts-expect-error A diagnostic needs a severity.
      ctx.diagnostic({ message: 'Invalid net' })
    },
  },
  checks: {
    async inspect(ctx) {
      // @ts-expect-error Checks have read-only artifact access.
      await ctx.artifacts.remove('rtl', 'top.v')
      return { passed: true }
    },
  },
  async runner(ctx) {
    const result = await ctx.task('compile', { with: { flags: ['-v'] } })
    // @ts-expect-error A model response is not a tool call.
    const tool: ToolResult = result
    if (result.type === 'tool') {
      // @ts-expect-error Missing parser evidence is not zero.
      const errors: number = result.errors
      ctx.log(String(errors))
    }
    // @ts-expect-error Checkpoints cannot contain executable code.
    await ctx.checkpoint.save({ restore: () => tool })
    // @ts-expect-error A report must identify the recipient.
    await ctx.ticket.create({ title: 'Lint', content: 'Investigate.' })
  },
})
