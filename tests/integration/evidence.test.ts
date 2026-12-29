import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FileContentRequest } from '../../src/api/artifacts'
import type { ResolvedArtifact } from '../../src/api/workflow'
import {
  capture,
  diff,
  fingerprint,
  inspectEvidence,
  readBlob,
  readPage,
} from '../../src/server/artifacts/evidence'

let root: string
let tree: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-evidence-'))
  tree = join(root, 'checkout')
  mkdirSync(tree)
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function declaration(
  paths = ['**/*'],
  excludes: string[] = [],
): ResolvedArtifact {
  return {
    id: 'rtl',
    paths,
    excludes,
    source: { kind: 'supplied', writable: false },
    modifiers: [],
    consumers: [],
  }
}
function file(path: string, data: string | Buffer) {
  writeFileSync(join(tree, path), data)
}
function request(
  path: string,
  revision: string,
  limit: number,
): FileContentRequest {
  return {
    artifactId: 'rtl',
    flow: { source: { kind: 'project' }, id: 'chip' },
    revision,
    path,
    limit,
  }
}

test('captures the sorted union minus excludes with stable immutable SHA-256 evidence', () => {
  mkdirSync(join(tree, 'src'))
  file('src/a.sv', 'abc')
  file('src/b.sv', 'draft')
  file('c.sv', 'c')
  file('ignore.txt', 'ignored')
  const spec = declaration(
    ['src/*.sv', '**/*.sv', 'missing', 'c.sv'],
    ['**/b.sv'],
  )
  const first = capture(root, tree, spec)
  expect(first.files).toEqual([
    { path: 'c.sv', size: 1, binary: false },
    { path: 'src/a.sv', size: 3, binary: false },
  ])
  const hash = first.hashes['src/a.sv'] ?? ''
  expect(hash).toBe(
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  )
  file('src/a.sv', 'abc')
  file('src/b.sv', 'other')
  spec.paths.reverse()
  expect(capture(root, tree, spec).revision).toBe(first.revision)
  file('src/a.sv', 'new')
  const second = capture(root, tree, spec)
  expect(second.revision).not.toBe(first.revision)
  expect(readBlob(root, hash).toString()).toBe('abc')
  file('extra.sv', 'new')
  expect(capture(root, tree, spec).revision).not.toBe(second.revision)
})

test('live evidence inspection matches capture without creating or publishing blobs', () => {
  file('text.txt', 'reset')
  file('binary.bin', Buffer.from([0, 1]))
  const spec = declaration()
  const evidence = inspectEvidence(tree, spec)
  expect(fingerprint(tree, spec)).toBe(evidence.revision)
  expect(existsSync(join(root, '.q3studio'))).toBe(false)
  expect(capture(root, tree, spec)).toEqual(evidence)
  file('text.txt', 'changed')
  const changed = inspectEvidence(tree, spec)
  expect(changed.revision).not.toBe(evidence.revision)
  expect(() => readBlob(root, changed.hashes['text.txt'] ?? '')).toThrow()
})

test('project checkout globs omit private state and credential locations', () => {
  tree = root
  mkdirSync(join(tree, '.git'))
  file('.git/config', 'ignored')
  file('.env.local', 'ignored')
  file('report', 'ok')
  const first = capture(root, tree, declaration())
  expect(first.files.map((f) => f.path)).toEqual(['report'])
  expect(capture(root, tree, declaration())).toEqual(first)
  for (const path of [
    '.git/config',
    '.q3studio/state/**',
    '.env.local',
    '../file',
    '/tmp/x',
    'a/../x',
    'C:\\outside',
  ]) {
    expect(() => capture(root, tree, declaration([path]))).toThrow()
  }
  expect(() => capture(root, tree, declaration(['*'], ['../*']))).toThrow()
  expect(() => readBlob(root, '../x')).toThrow()
})

test.skipIf(process.platform === 'win32')(
  'rejects links in worktree and storage without writing through them',
  () => {
    const outside = join(root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'data'), 'fixture')
    symlinkSync(outside, join(tree, 'alias'))
    expect(() => capture(root, tree, declaration(['alias/*']))).toThrow()
    symlinkSync(join(outside, 'data'), join(tree, 'file'))
    expect(() => capture(root, tree, declaration(['file']))).toThrow()
    linkSync(join(outside, 'data'), join(tree, 'hard'))
    expect(() => capture(root, tree, declaration(['hard']))).toThrow()
    symlinkSync(outside, join(root, '.q3studio'))
    file('safe', 'ok')
    expect(() => capture(root, tree, declaration(['safe']))).toThrow()
    expect(existsSync(join(outside, 'state'))).toBe(false)
  },
)

test('rejects tampered blobs when reading or deduplicating', () => {
  file('a', 'original')
  const { hashes } = capture(root, tree, declaration())
  const hash = hashes.a ?? ''
  const path = join(root, '.q3studio', 'state', 'artifacts', 'blobs', hash)
  if (process.platform !== 'win32')
    expect(statSync(path).mode & 0o777).toBe(0o400)
  chmodSync(path, 0o600)
  writeFileSync(path, 'modified')
  expect(() => readBlob(root, hash)).toThrow()
  expect(() => readPage(root, hash, request('a', 'r', 1))).toThrow()
  expect(() => capture(root, tree, declaration())).toThrow()
})

test('a verified page cannot hide same-size edits or replacement outside the requested range', () => {
  file('report', 'prefix-original')
  const { hashes, revision } = capture(root, tree, declaration())
  const hash = hashes.report ?? ''
  const path = join(root, '.q3studio', 'state', 'artifacts', 'blobs', hash)
  const input = request('report', revision, 2)
  const time = new Date(1700000000000)
  chmodSync(path, 0o600)
  utimesSync(path, time, time)
  input.cursor = readPage(root, hash, input).nextCursor
  writeFileSync(path, 'prefix-tampered')
  utimesSync(path, time, time)
  expect(() => readPage(root, hash, input)).toThrow()
  writeFileSync(path, 'prefix-original')
  expect(readPage(root, hash, input).content).toBe('ef')
  file('replacement', 'prefix-tampered')
  renameSync(join(tree, 'replacement'), path)
  expect(() => readPage(root, hash, input)).toThrow()
})

test.skipIf(process.platform === 'win32')(
  'verified reads still reject linked blobs',
  () => {
    file('report', 'a'.repeat(128 * 1024))
    const { hashes, revision } = capture(root, tree, declaration())
    const hash = hashes.report ?? ''
    const path = join(root, '.q3studio', 'state', 'artifacts', 'blobs', hash)
    const input = request('report', revision, 1)
    input.cursor = readPage(root, hash, input).nextCursor
    linkSync(path, join(tree, 'alias'))
    expect(() => readPage(root, hash, input)).toThrow()
    unlinkSync(path)
    symlinkSync(join(tree, 'report'), path)
    expect(() => readPage(root, hash, input)).toThrow()
  },
)

test.skipIf(process.platform !== 'linux' || !existsSync('/proc/self/io'))(
  'verified pages read a bounded window and retain whole-file binary classification',
  () => {
    const bytes = Buffer.alloc(4 * 1024 * 1024, 65)
    bytes[bytes.length - 1] = 0
    file('report', bytes)
    const { hashes, revision } = capture(root, tree, declaration())
    const hash = hashes.report ?? ''
    const input = request('report', revision, 1024)
    input.cursor = readPage(root, hash, input).nextCursor
    const count = () =>
      Number(
        /^rchar:\s+(\d+)/m.exec(readFileSync('/proc/self/io', 'utf8'))?.[1],
      )
    const before = count()
    const page = readPage(root, hash, input)
    const read = count() - before
    expect(read).toBeLessThan(65536)
    expect(page.encoding).toBe('base64')
    expect(
      Buffer.from(page.content, 'base64').equals(bytes.subarray(1024, 2048)),
    ).toBe(true)
    const path = join(root, '.q3studio', 'state', 'artifacts', 'blobs', hash)
    chmodSync(path, 0o600)
    bytes[bytes.length - 1] = 1
    writeFileSync(path, bytes)
    expect(() => readPage(root, hash, input)).toThrow()
  },
)

test('UTF-8 and binary pages round trip independently and cursors are scoped', () => {
  const bytes = Buffer.from([0, 255, 1, 2, 3, 4])
  file('text', 'a🌍界z')
  file('binary', bytes)
  file('invalid', Buffer.from([0xff]))
  const { files, revision, hashes } = capture(root, tree, declaration())
  expect(files.map((f) => f.binary)).toEqual([true, true, false])
  for (const path of ['text', 'binary']) {
    const hash = hashes[path] ?? ''
    const input = request(path, revision, 1)
    const parts: Buffer[] = []
    for (let i = 0; i < 10; i++) {
      const page = readPage(root, hash, input)
      expect(page.encoding).toBe(path === 'text' ? 'utf8' : 'base64')
      parts.push(Buffer.from(page.content, page.encoding))
      if (!page.nextCursor) break
      input.cursor = page.nextCursor
    }
    expect(Buffer.concat(parts).equals(readBlob(root, hash))).toBe(true)
    expect(() => readPage(root, hash, { ...input, path: 'other' })).toThrow()
    expect(() =>
      readPage(root, hash, { ...input, revision: 'other' }),
    ).toThrow()
    expect(() => readPage(root, hash, { ...input, limit: 0 })).toThrow()
  }
})

test('diff pages preserve changes, binary markers and revision scope', () => {
  file('a', 'same\nold\n')
  file('b', 'removed')
  file('d', 'stable')
  const before = capture(root, tree, declaration())
  file('a', 'same\nnew\n')
  unlinkSync(join(tree, 'b'))
  file('c', Buffer.from([0, 1]))
  const after = capture(root, tree, declaration())
  const page = diff(root, before, after, { limit: 1 })
  expect(page.items).toHaveLength(1)
  expect(page.items[0]?.patch).toContain('-old\n+new\n')
  expect(page.items[0]?.change).toBe('modified')
  const next = diff(root, before, after, { cursor: page.nextCursor })
  expect(next.items.map((item) => item.change)).toEqual(['deleted', 'added'])
  expect(next.items[1]?.patch).toBeNull()
  expect(next.nextCursor).toBeUndefined()
  expect(() => diff(root, after, before, { cursor: page.nextCursor })).toThrow()
  expect(diff(root, after, after).items).toEqual([])
})

test('large files respect byte and patch bounds across a split character', () => {
  const before = capture(root, tree, declaration())
  const text = `${'x'.repeat(65535)}🌍end`
  file('big', text)
  const after = capture(root, tree, declaration())
  const hash = after.hashes.big ?? ''
  const input = request('big', after.revision, 1000000)
  const first = readPage(root, hash, input)
  expect(first.content.length).toBe(65535)
  const last = readPage(root, hash, { ...input, cursor: first.nextCursor })
  expect(first.content + last.content).toBe(text)
  expect(last.nextCursor).toBeUndefined()
  expect(diff(root, before, after).items[0]?.patch).toContain('preview limit')
})
