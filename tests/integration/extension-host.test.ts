import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { invokeAddon } from '../../src/server/runtime/extensions/host'

const bundle = (code: string) => ({
  source: 'missing/addons.ts',
  revision: 'approved',
  code,
})
const runner = { kind: 'runner', context: {} } as const
const signal = new AbortController().signal

test('inspect uses only the bundle in an isolated process with a clean environment', async () => {
  const addon = bundle(`
    if (process.pid === ${process.pid} || process.env.PATH !== process.env.HOME || process.cwd() === ${JSON.stringify(process.cwd())})
      throw Error('Inherited host state')
    console.log('unrelated output')
    export default {runner(){}, parsers:{lint(){}}, checks:{clean(){}}}
  `)
  expect(await invokeAddon(addon, { kind: 'inspect' }, signal)).toEqual({
    runner: true,
    parsers: ['lint'],
    checks: ['clean'],
  })
})

test('parser streams CRLF, split UTF-8 and final lines and rejects invalid findings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'q3-addon-log-'))
  try {
    const logPath = join(dir, 'output.log')
    const request = {
      kind: 'parser',
      name: 'lint',
      callId: 'call',
      logPath,
    } as const
    const addon =
      bundle(`export default {parsers:{async lint({callId, lines, diagnostic}){
      for await (const line of lines) if(line) diagnostic({severity:'warning',message:callId+':'+line.slice(-1),line:1})
    }}}`)
    writeFileSync(logPath, `${'x'.repeat(65535)}é\r\n\nend`)
    expect(await invokeAddon(addon, request, signal)).toEqual([
      { severity: 'warning', message: 'call:é', line: 1 },
      { severity: 'warning', message: 'call:d', line: 1 },
    ])
    writeFileSync(logPath, '')
    expect(await invokeAddon(addon, request, signal)).toEqual([])
    const bad = bundle(`export default {parsers:{lint({diagnostic}){
      try { diagnostic({severity:'warning',message:'bad',line:0}) } catch {}
    }}}`)
    await expect(invokeAddon(bad, request, signal)).rejects.toThrow()
    writeFileSync(logPath, 'x'.repeat(1024 * 1024 + 1))
    await expect(invokeAddon(addon, request, signal)).rejects.toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('check can read inputs, tool results and artifacts but cannot dispatch tasks', async () => {
  const request = {
    kind: 'check',
    name: 'lint',
    inputs: { id: 'report' },
  } as const
  const addon =
    bundle(`export default {checks:{async lint({inputs,artifacts,tool}){
    const result = await tool('lint')
    return {passed:false,reason:await artifacts.text(inputs.id, result.callId)}
  }}}`)
  const calls: unknown[] = []
  expect(
    await invokeAddon(addon, request, signal, async (method, args) => {
      calls.push([method, args])
      return method === 'tool' ? { callId: 'log' } : 'warning'
    }),
  ).toEqual({ passed: false, reason: 'warning' })
  expect(calls).toEqual([
    ['tool', ['lint']],
    ['artifacts.text', ['report', 'log']],
  ])
  await expect(
    invokeAddon(
      bundle('export default {checks:{lint(){return {passed:false}}}}'),
      request,
      signal,
    ),
  ).rejects.toThrow()
})

test('runner serializes operations and flushes trailing void logs before exiting', async () => {
  const addon = bundle(`export default {async runner(c){
    c.log('start')
    const [a,b] = await Promise.all([c.task('lint',{as:'first'}),c.checkpoint.load()])
    await c.checkpoint.save({id:a.id,empty:b===undefined})
    c.log('done','info')
    setInterval(()=>{},1000)
  }}`)
  const calls: unknown[] = []
  await invokeAddon(addon, runner, signal, async (method, args) => {
    await Bun.sleep(method === 'log' ? 20 : 1)
    calls.push([method, args])
    return method === 'task' ? { id: 7 } : undefined
  })
  expect(calls).toEqual([
    ['log', ['start']],
    ['task', ['lint', { as: 'first' }]],
    ['checkpoint.load', []],
    ['checkpoint.save', [{ id: 7, empty: true }]],
    ['log', ['done', 'info']],
  ])
})

test('operation rejection preserves the original error and stops queued work', async () => {
  const error = Error('yield')
  const calls: string[] = []
  const addon = bundle(`export default {async runner(c){
    c.log('stop')
    try { await c.task('never') } catch {}
    await new Promise(()=>{})
  }}`)
  await expect(
    invokeAddon(addon, runner, signal, async (method) => {
      calls.push(method)
      throw error
    }),
  ).rejects.toBe(error)
  expect(calls).toEqual(['log'])
})

test('abort exits while a host operation is still pending', async () => {
  const controller = new AbortController()
  const addon = bundle(
    `export default {runner(c){return c.ticket.ask({content:'wait',recipient:'User'})}}`,
  )
  await expect(
    invokeAddon(addon, runner, controller.signal, async () => {
      controller.abort(Error('waiting'))
      return new Promise(() => {})
    }),
  ).rejects.toThrow('waiting')
  await expect(invokeAddon(addon, runner, controller.signal)).rejects.toThrow(
    'waiting',
  )
})

test('worker crashes and module exceptions do not expose addon error text', async () => {
  for (const code of ['process.exit(0)', 'throw Error("private detail")']) {
    await expect(
      invokeAddon(bundle(code), { kind: 'inspect' }, signal),
    ).rejects.toThrow('Extension worker failed')
  }
})
