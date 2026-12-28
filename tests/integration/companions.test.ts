import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { WritableDefinitionKey } from '../../src/api/workflow'
import { workflow } from '../../src/server/definitions/workflow'

let root: string
let home: string
let project: string
let api: ReturnType<typeof workflow>
const step = { kind: 'step', id: 'lint', source: { kind: 'project' } } as const
const primary = `---
schema_version: 1
version: "1.0.0"
description: Test
tasks:
  - draft:
      type: llm
      output_format: markdown
---
<!-- draft -->
Test.
<!-- /draft -->
`

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'companions-'))
  home = join(root, 'user')
  project = join(root, '.q3studio')
  api = workflow(root, home)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function fixture(key: WritableDefinitionKey = step, content?: string) {
  const dir = join(
    key.source.kind === 'project' ? project : home,
    `${key.kind}s`,
    key.id,
  )
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${key.kind.toUpperCase()}.md`), content ?? primary)
  return dir
}

test('lists sorted paths, creates nested text, persists updates and deletes one exact file', async () => {
  const dir = fixture()
  writeFileSync(join(dir, 'z.txt'), 'other')
  const ref = { key: step, path: 'notes/deep/rules.md' }
  expect(await api.listCompanions(step)).toEqual(['z.txt'])
  await expect(api.getCompanion(ref)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  })
  expect(existsSync(join(dir, 'notes'))).toBe(false)
  const first = await api.saveCompanion({
    ...ref,
    content: '\uFEFFcafé\n',
    revision: null,
  })
  expect(first).toMatchObject({
    ...ref,
    content: '\uFEFFcafé\n',
    readOnly: false,
  })
  expect(await api.listCompanions(step)).toEqual([ref.path, 'z.txt'])
  await expect(
    api.saveCompanion({ ...ref, content: 'collision', revision: null }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  const reopened = workflow(root, home)
  expect(await reopened.getCompanion(ref)).toEqual(first)
  const updated = await reopened.saveCompanion({
    ...first,
    key: step,
    content: '',
  })
  expect(updated.revision).not.toBe(first.revision)
  await expect(
    api.saveCompanion({ ...first, key: step, content: 'stale' }),
  ).rejects.toMatchObject({
    code: 'CONFLICT',
    details: { currentRevision: updated.revision },
  })
  await expect(
    api.deleteCompanion({ ...ref, revision: first.revision }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await api.getCompanion(ref)).toEqual(updated)
  await api.deleteCompanion({ ...ref, revision: updated.revision })
  expect(await api.listCompanions(step)).toEqual(['z.txt'])
  expect(existsSync(join(dir, 'notes/deep'))).toBe(true)
  expect(readFileSync(join(dir, 'STEP.md'), 'utf8')).toBe(primary)
  await expect(
    api.saveCompanion({ ...ref, content: 'stale', revision: updated.revision }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
})

test('separates project and user definitions and requires a saved primary', async () => {
  const stage = { ...step, kind: 'stage' } as const
  const flow = { ...step, kind: 'flow', source: { kind: 'user' } } as const
  const projectFlow = { ...flow, source: step.source } as const
  await expect(
    api.saveCompanion({
      key: flow,
      path: 'notes/a.txt',
      content: 'no',
      revision: null,
    }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  for (const key of [stage, flow, projectFlow]) {
    fixture(key)
    await api.saveCompanion({
      key,
      path: 'notes.txt',
      content: `${key.source.kind}:${key.kind}`,
      revision: null,
    })
  }
  for (const key of [projectFlow, flow, stage])
    expect((await api.getCompanion({ key, path: 'notes.txt' })).content).toBe(
      `${key.source.kind}:${key.kind}`,
    )
  const orphan = { ...step, id: 'orphan' }
  const dir = fixture(orphan)
  rmSync(join(dir, 'STEP.md'))
  writeFileSync(join(dir, 'existing.txt'), 'not exposed')
  await expect(api.listCompanions(orphan)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  })
})

test('rejects revisions after external replacement or removal of the parent', async () => {
  const dir = fixture()
  const ref = { key: step, path: 'nested/notes.txt' }
  const first = await api.saveCompanion({
    ...ref,
    content: 'same bytes',
    revision: null,
  })
  const file = join(dir, ref.path)
  rmSync(file)
  writeFileSync(file, first.content)
  const replacement = await api.getCompanion(ref)
  expect(replacement.revision).not.toBe(first.revision)
  await expect(
    api.deleteCompanion({ ...ref, revision: first.revision }),
  ).rejects.toMatchObject({
    code: 'CONFLICT',
    details: { currentRevision: replacement.revision },
  })
  rmSync(join(dir, 'nested'), { recursive: true })
  await expect(
    api.saveCompanion({
      ...ref,
      content: 'no',
      revision: replacement.revision,
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(
    api.deleteCompanion({ ...ref, revision: replacement.revision }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(existsSync(join(dir, 'nested'))).toBe(false)
})

test('rejects protected path spellings on reads, creation and deletion', async () => {
  const dir = fixture()
  writeFileSync(join(dir, '.env'), 'private')
  mkdirSync(join(dir, 'nested', '.git'), { recursive: true })
  writeFileSync(join(dir, 'nested', '.git', 'config'), 'private')
  expect(await api.listCompanions(step)).toEqual([])
  for (const path of [
    '',
    '/abs',
    'C:/drive',
    'a\\b',
    './x',
    'a/../b',
    'a//b',
    'a/',
    'a/\u0001b',
    'a/\u0085b',
    'a*',
    'a[bc]',
    '@(ab)',
    'notes/.env',
    '.env',
    'nested/.git/config',
    'state/log',
    'CONFIG.yaml',
    'a.pem',
    'step.md',
    'nested/Stage.md',
    'FLOW.md/file',
    `${'a/'.repeat(16)}x`,
    'é'.repeat(128),
    '.q3studio-companion-lock',
    'nested/.Q3STUDIO-COMPANION-work',
  ]) {
    const ref = { key: step, path }
    await expect(api.getCompanion(ref)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
    await expect(
      api.saveCompanion({ ...ref, content: 'no', revision: null }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(
      api.deleteCompanion({ ...ref, revision: 'old' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  }
  expect(readFileSync(join(dir, 'STEP.md'), 'utf8')).toBe(primary)
  expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('private')
})

test('allows exact path bounds and releases the write lock on failure', async () => {
  const dir = fixture()
  const ref = { key: step, path: `${'a/'.repeat(15)}${'é'.repeat(127)}x` }
  const doc = await api.saveCompanion({
    ...ref,
    content: 'within bounds',
    revision: null,
  })
  expect(await api.listCompanions(step)).toEqual([ref.path])
  const lock = join(dir, '.q3studio-companion-lock')
  await expect(
    api.deleteCompanion({ ...ref, revision: 'stale' }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(existsSync(lock)).toBe(false)
  writeFileSync(lock, '')
  await expect(
    api.deleteCompanion({ ...ref, revision: doc.revision }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(existsSync(lock)).toBe(true)
  expect(await api.getCompanion(ref)).toEqual(doc)
  rmSync(lock)
  await api.deleteCompanion({ ...ref, revision: doc.revision })
  expect(await api.listCompanions(step)).toEqual([])
})

test('rejects Unicode line separators in paths without restricting UTF-8 content', async () => {
  const dir = fixture()
  const paths = [
    'notes/sign\u2028ing.pem',
    '.env.\u2029prod',
    'plain\u2028.txt',
    'ordinary\u2029dir/notes.txt',
  ]
  for (const path of paths) {
    const file = join(dir, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `untouched: ${path}`)
  }
  const safe = { key: step, path: 'notes/設計-café.txt' }
  const content = 'before\u2028between\u2029after'
  await api.saveCompanion({ ...safe, content, revision: null })
  expect((await api.getCompanion(safe)).content).toBe(content)
  expect(await api.listCompanions(step)).toEqual([safe.path])

  for (const path of paths) {
    const ref = { key: step, path }
    await expect(api.getCompanion(ref)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
    await expect(
      api.saveCompanion({ ...ref, content: 'replace', revision: 'opened' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(
      api.deleteCompanion({ ...ref, revision: 'opened' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(readFileSync(join(dir, path), 'utf8')).toBe(`untouched: ${path}`)
  }
  for (const path of ['new\u2028dir/notes.txt', 'notes/new\u2029file.txt']) {
    await expect(
      api.saveCompanion({ key: step, path, content: 'new', revision: null }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(existsSync(join(dir, path))).toBe(false)
  }
  expect(existsSync(join(dir, 'new\u2028dir'))).toBe(false)
})

test('excludes symlinks, hard links and directories, including linked definitions', async () => {
  const dir = fixture()
  const outside = join(root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'STEP.md'), primary)
  const target = join(outside, 'private.txt')
  writeFileSync(target, 'outside')
  symlinkSync(target, join(dir, 'soft.txt'))
  symlinkSync(outside, join(dir, 'linked'))
  linkSync(target, join(dir, 'hard.txt'))
  mkdirSync(join(dir, 'plain-dir'))
  expect(await api.listCompanions(step)).toEqual([])
  for (const path of [
    'soft.txt',
    'linked/private.txt',
    'hard.txt',
    'plain-dir',
  ]) {
    const ref = { key: step, path }
    await expect(api.getCompanion(ref)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    await expect(
      api.saveCompanion({ ...ref, content: 'no', revision: 'old' }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await expect(
      api.deleteCompanion({ ...ref, revision: 'old' }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  }
  const linked = { ...step, id: 'linked' }
  symlinkSync(outside, join(project, 'steps', linked.id))
  const primaryLinked = { ...step, id: 'linked-primary' }
  const primaryDir = fixture(primaryLinked)
  rmSync(join(primaryDir, 'STEP.md'))
  symlinkSync(join(outside, 'STEP.md'), join(primaryDir, 'STEP.md'))
  const primaryHardLinked = { ...step, id: 'hard-linked-primary' }
  const primaryHardDir = fixture(primaryHardLinked)
  rmSync(join(primaryHardDir, 'STEP.md'))
  linkSync(join(outside, 'STEP.md'), join(primaryHardDir, 'STEP.md'))
  for (const key of [linked, primaryLinked, primaryHardLinked]) {
    await expect(api.listCompanions(key)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    await expect(
      api.saveCompanion({
        key,
        path: 'new.txt',
        content: 'no',
        revision: null,
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  }
  expect(readFileSync(target, 'utf8')).toBe('outside')
  expect(existsSync(join(outside, 'new.txt'))).toBe(false)
})

test('accepts exactly 1 MiB of UTF-8 and protects binary and oversized files', async () => {
  const dir = fixture()
  writeFileSync(join(dir, 'bad-utf8'), Buffer.from([0xc3, 0x28]))
  writeFileSync(join(dir, 'nul-byte'), 'abc\0')
  writeFileSync(join(dir, 'huge'), Buffer.alloc(1024 * 1024 + 1, 97))
  const edge = await api.saveCompanion({
    key: step,
    path: 'edge',
    content: 'é'.repeat(512 * 1024),
    revision: null,
  })
  expect(Buffer.byteLength(edge.content)).toBe(1024 * 1024)
  expect(await api.listCompanions(step)).toEqual(['edge'])
  for (const path of ['bad-utf8', 'nul-byte', 'huge']) {
    const ref = { key: step, path }
    await expect(api.getCompanion(ref)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
    await expect(
      api.saveCompanion({ ...ref, content: 'no', revision: 'old' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(
      api.deleteCompanion({ ...ref, revision: 'old' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  }
  for (const content of [`${edge.content}x`, '\0', '\uD800'])
    await expect(
      api.saveCompanion({ key: step, path: 'new/x', content, revision: null }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect(existsSync(join(dir, 'new'))).toBe(false)
})

test('refuses to present a partial scan as a complete listing', async () => {
  const dir = fixture()
  for (let i = 0; i < 4096; i++)
    writeFileSync(join(dir, `.q3studio-companion-${i}`), '')
  await expect(api.listCompanions(step)).rejects.toMatchObject({
    code: 'UNAVAILABLE',
  })
})

test('reads project and user pinned sites, never writes or follows a tampered alias', async () => {
  const upstream = join(root, 'upstream')
  const dir = join(upstream, 'steps', step.id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'STEP.md'), primary)
  writeFileSync(join(dir, 'notes.txt'), 'from pin')
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: upstream, stdio: 'ignore' },
    )
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'fixture')
  fixture()
  for (const scope of ['project', 'user'] as const) {
    await api.changeSite({
      scope,
      id: 'pin',
      action: 'install',
      source: upstream,
      version: 'HEAD',
    })
    const id = scope === 'project' ? 'pin-lint' : step.id
    const key = {
      ...step,
      id,
      source: { kind: 'site', siteId: `${scope}:pin` },
    } as const
    const path = 'notes.txt'
    expect(await api.listCompanions(key)).toEqual([path])
    const doc = await api.getCompanion({ key, path })
    expect(doc).toMatchObject({
      key,
      path,
      content: 'from pin',
      readOnly: true,
    })
    const writable = { ...key, source: { kind: scope } } as const
    for (const candidate of [key, writable])
      await expect(
        api.saveCompanion({
          // Exercise the runtime boundary even when a caller bypasses types.
          key: candidate as WritableDefinitionKey,
          path,
          content: 'no',
          revision: doc.revision,
        }),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await expect(
      api.deleteCompanion({ key: writable, path, revision: doc.revision }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    const alias = join(scope === 'project' ? project : home, 'steps', id)
    rmSync(alias)
    symlinkSync(dir, alias)
    await expect(api.listCompanions(key)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
  }
})
