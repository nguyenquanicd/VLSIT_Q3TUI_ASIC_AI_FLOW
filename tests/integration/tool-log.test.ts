import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LogRead } from '../../src/api/tools'
import {
  callDirectory,
  openLog,
  readLog,
} from '../../src/server/runtime/tools/log'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-log-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})
function read(options?: LogRead) {
  return readLog(root, 'run', 'call', options)
}
function write(text: string) {
  const log = openLog(root, 'run', 'call')
  try {
    log.write(Buffer.from(text))
  } finally {
    log.close()
  }
}

test('reads never create state or restore cleaned work directories', async () => {
  await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(existsSync(join(root, '.q3studio'))).toBe(false)
  const dir = callDirectory(root, 'run', 'call')
  expect(dir).toBe(
    join(root, '.q3studio', 'state', 'executions', 'run', 'tools', 'call'),
  )
  await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' })
  write('retained')
  expect(() => openLog(root, 'run', 'call')).toThrow()
  const work = join(dir, 'work')
  if (process.platform !== 'win32') {
    expect(statSync(work).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, 'output.log')).mode & 0o777).toBe(0o600)
  }
  rmdirSync(work)
  expect((await read()).text).toBe('retained')
  expect(existsSync(work)).toBe(false)
})

test('history and live positions remain independent across appends', async () => {
  const log = openLog(root, 'run', 'call')
  try {
    const empty = await read()
    expect(empty.text).toBe('')
    expect(empty.previous).toBeNull()
    const lines = Array.from({ length: 405 }, (_, i) => `${i}\r\n`)
    log.write(Buffer.from(lines.join('')))
    const tail = await read()
    expect(tail.text).toBe(lines.slice(-200).join(''))
    expect(await read({ tail: 999 })).toEqual(tail)
    expect((await read({ after: empty.next })).text).toBe(
      lines.slice(0, 200).join(''),
    )
    log.write(Buffer.from('last'))
    const older = await read({ before: tail.previous ?? '' })
    expect(older.text).toBe(lines.slice(5, 205).join(''))
    expect(tail.previous).toBe(older.next)
    expect((await read({ after: tail.next })).text).toBe('last')
    expect((await read({ tail: 1 })).text).toBe('last')
  } finally {
    log.close()
  }
  log.close()
  expect(() => log.write(Buffer.from('late'))).toThrow()
})

test('an incomplete live UTF-8 sequence is resumed from its first byte', async () => {
  const log = openLog(root, 'run', 'call')
  try {
    const bytes = Buffer.from('🌍')
    log.write(Buffer.from('first\n'))
    log.write(bytes.subarray(0, 2))
    const page = await read()
    expect(page.text).toBe('first\n')
    expect(await read({ after: page.next })).toMatchObject({
      text: '',
      next: page.next,
    })
    log.write(bytes.subarray(2))
    expect((await read({ after: page.next })).text).toBe('🌍')
  } finally {
    log.close()
  }
})

test('large single lines round trip in bounded pages in both directions', async () => {
  const text = '界'.repeat(60000)
  const log = openLog(root, 'run', 'call')
  let cursor: string
  try {
    cursor = (await read()).next
    log.write(Buffer.from(text))
  } finally {
    log.close()
  }
  let forward = ''
  for (let i = 0; i < 4; i++) {
    const page = await read({ after: cursor })
    expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(65536)
    forward += page.text
    if (page.next === cursor) break
    cursor = page.next
  }
  expect(forward).toBe(text)
  let page = await read()
  let backward = page.text
  expect(Buffer.byteLength(backward)).toBeLessThanOrEqual(65536)
  for (let i = 0; page.previous && i < 3; i++) {
    page = await read({ before: page.previous })
    backward = page.text + backward
  }
  expect(backward).toBe(text)
  expect(page.previous).toBeNull()
})

test('rejects malformed requests and positions from other calls or executions', async () => {
  write('data')
  const { next } = await read()
  for (const [run, call] of [
    ['run', 'retry'],
    ['other', 'call'],
  ] as const) {
    openLog(root, run, call).close()
    await expect(
      readLog(root, run, call, { after: next }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  }
  for (const options of [
    { tail: -1 },
    { tail: 1.5 },
    { after: `${next}0` },
    { before: 'bad' },
    { after: next, tail: 1 },
    {},
  ]) {
    await expect(read(options as LogRead)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
  }
})

test('malformed bytes cannot stall paging or hide subsequent output', async () => {
  const log = openLog(root, 'run', 'call')
  try {
    const empty = await read()
    log.write(Buffer.alloc(65540, 0x80))
    const tail = await read()
    expect(tail.text.length).toBe(65536)
    const older = await read({ before: tail.previous ?? '' })
    expect(older.previous).toBeNull()
    expect(older.text.length).toBe(4)
    const first = await read({ after: empty.next })
    log.write(Buffer.from('done'))
    expect((await read({ after: first.next })).text).toEndWith('done')
  } finally {
    log.close()
  }
})

test('rejects unsafe IDs before creating directories', async () => {
  for (const id of [
    '',
    '..',
    '.',
    '../escape',
    'a/b',
    'a\\b',
    'a:b',
    '/absolute',
    'bad\0id',
  ]) {
    expect(() => callDirectory(root, id, 'call')).toThrow()
    expect(() => openLog(root, 'run', id)).toThrow()
    await expect(readLog(root, id, 'call')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
  }
  expect(existsSync(join(root, '.q3studio'))).toBe(false)
})

test.skipIf(process.platform === 'win32')(
  'refuses linked state, work directories and log files',
  async () => {
    const target = join(root, 'target')
    mkdirSync(target)
    const state = join(root, '.q3studio')
    symlinkSync(target, state)
    expect(() => openLog(root, 'run', 'call')).toThrow()
    await expect(read()).rejects.toThrow()
    expect(existsSync(join(target, 'state'))).toBe(false)
    rmSync(state)
    const dir = callDirectory(root, 'run', 'call')
    const work = join(dir, 'work')
    rmdirSync(work)
    symlinkSync(target, work)
    expect(() => callDirectory(root, 'run', 'call')).toThrow()
    rmSync(work)
    const file = join(target, 'data')
    writeFileSync(file, 'original')
    const path = join(dir, 'output.log')
    for (const link of [symlinkSync, linkSync]) {
      link(file, path)
      expect(() => openLog(root, 'run', 'call')).toThrow()
      await expect(read()).rejects.toThrow()
      rmSync(path)
    }
    expect(readFileSync(file, 'utf8')).toBe('original')
  },
)
