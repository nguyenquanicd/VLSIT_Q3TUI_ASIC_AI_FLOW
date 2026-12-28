import { expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { companionByteLimit } from '../../src/api/definition-companion'
import { connectProject } from '../../src/api/transport/project-client'
import { openTestProject } from '../fixtures/project'

const linux = test.skipIf(process.platform !== 'linux')
const key = {
  kind: 'step',
  id: 'example',
  source: { kind: 'project' },
} as const
const ref = { key, path: 'notes/a + %#é.txt' }

async function createDefinition({
  client,
}: Awaited<ReturnType<typeof openTestProject>>) {
  return client.workflow.createDefinition({
    key,
    content: await client.workflow.getDefinitionTemplate(key.kind),
  })
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 150; i++) {
    if (condition()) return
    await Bun.sleep(20)
  }
  throw Error('Workflow event did not arrive.')
}

linux('companion CRUD emits workflow events to observers', async () => {
  await using project = await openTestProject()
  const primary = await createDefinition(project)
  const workflow = project.client.workflow
  const observer = await project.connect()
  expect(observer.info.access).toBe('read_only')
  const before = await observer.getSnapshot()
  const revisions: number[] = []
  observer.subscribe((event) => {
    if (event.type === 'project.changed' && event.areas.includes('workflow'))
      revisions.push(event.revision)
  })
  expect(await observer.workflow.listCompanions(key)).toEqual([])

  const original = { ...ref, revision: null, content: '\uFEFFFirst 🧪\r\n' }
  await expect(observer.workflow.saveCompanion(original)).rejects.toMatchObject(
    { code: 'PERMISSION_DENIED' },
  )
  const first = await workflow.saveCompanion(original)
  expect(first).toMatchObject({
    ...ref,
    content: original.content,
    readOnly: false,
  })
  await until(() => revisions.length === 1)
  expect(await observer.workflow.listCompanions(key)).toEqual([ref.path])
  expect(await observer.workflow.getCompanion(ref)).toEqual({
    ...first,
    readOnly: true,
  })

  await expect(workflow.saveCompanion(original)).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  const updated = await workflow.saveCompanion({
    ...ref,
    content: 'é'.repeat(companionByteLimit / 2),
    revision: first.revision,
  })
  expect(updated.revision).not.toBe(first.revision)
  await until(() => revisions.length === 2)
  const stale = {
    code: 'CONFLICT',
    details: { currentRevision: updated.revision },
  }
  await expect(
    workflow.saveCompanion({ ...original, revision: first.revision }),
  ).rejects.toMatchObject(stale)
  await expect(
    workflow.deleteCompanion({ ...ref, revision: first.revision }),
  ).rejects.toMatchObject(stale)
  await expect(
    observer.workflow.deleteCompanion({ ...ref, revision: updated.revision }),
  ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  expect(await workflow.getCompanion(ref)).toEqual(updated)
  const saved = await readFile(join(dirname(primary.path), ref.path), 'utf8')
  expect(saved).toBe(updated.content)

  await workflow.deleteCompanion({ ...ref, revision: updated.revision })
  await until(() => revisions.length === 3)
  expect(revisions).toEqual([1, 2, 3].map((n) => before.revision + n))
  expect(await observer.workflow.listCompanions(key)).toEqual([])
  await expect(observer.workflow.getCompanion(ref)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  })
  expect(await workflow.getDefinition(key)).toEqual(primary)
})

linux('real socket rejects invalid companion requests', async () => {
  await using project = await openTestProject()
  await createDefinition(project)
  await project.client.close()
  const unix = join(project.root, 'companion-requests.sock')
  let headers: Headers | undefined
  const proxy = Bun.serve({
    unix,
    fetch(request) {
      if (new URL(request.url).pathname === '/workflow/listCompanions')
        headers = request.headers
      return fetch(request, { unix: project.socket })
    },
  })
  try {
    const client = await connectProject(unix)
    try {
      expect(client.info.access).toBe('manager')
      expect(await client.workflow.listCompanions(key)).toEqual([])
      if (!headers) throw Error('Missing authenticated request.')
      const auth = new Headers(headers)
      auth.set('content-type', 'application/json')
      async function reject(
        method: 'GET' | 'POST',
        name: string,
        input: unknown,
        status: number,
        code: string,
      ) {
        const url = new URL(`http://localhost/workflow/${name}`)
        const json = JSON.stringify(input)
        if (method === 'GET') url.searchParams.set('input', json)
        const response = await fetch(url, {
          unix: project.socket,
          headers: auth,
          method,
          body: method === 'POST' ? json : undefined,
        })
        expect(response.status).toBe(status)
        expect(await response.json()).toMatchObject({ code })
      }
      const save = { ...ref, content: '', revision: null }
      for (const [method, name, input] of [
        ['POST', 'listCompanions', key],
        ['POST', 'getCompanion', ref],
        ['GET', 'saveCompanion', save],
        ['GET', 'deleteCompanion', { ...ref, revision: 'opaque' }],
      ] as const)
        await reject(method, name, input, 404, 'NOT_FOUND')
      for (const input of [
        { ...key, path: ref.path },
        { ...key, id: '../example' },
        { ...key, source: { ...key.source, siteId: 'unexpected' } },
        { ...key, source: { kind: 'site' } },
        { ...key, kind: 'task' },
      ])
        await reject('GET', 'listCompanions', input, 400, 'VALIDATION_ERROR')
      for (const path of [
        '',
        '/checks.txt',
        'notes//checks.txt',
        'notes/./checks.txt',
        'notes/../checks.txt',
        'notes\\checks.txt',
        'notes/\tchecks.txt',
        'notes/*.txt',
        'notes/.env',
        'notes/sTeP.Md',
      ]) {
        await reject(
          'GET',
          'getCompanion',
          { key, path },
          400,
          'VALIDATION_ERROR',
        )
      }
      for (const input of [
        { ...save, revision: undefined },
        { ...save, revision: ' ' },
        { ...save, content: 2 },
        { ...save, content: 'binary\0' },
        { ...save, content: '\ud800' },
        { ...save, content: `${'é'.repeat(companionByteLimit / 2)}x` },
        { ...save, recursive: true },
      ])
        await reject('POST', 'saveCompanion', input, 400, 'VALIDATION_ERROR')
      for (const input of [
        { ...ref, revision: null },
        { ...ref, revision: 'opaque', recursive: true },
      ])
        await reject('POST', 'deleteCompanion', input, 400, 'VALIDATION_ERROR')
      const siteKey = {
        ...key,
        source: { kind: 'site', siteId: 'project:lab' },
      }
      await reject(
        'POST',
        'saveCompanion',
        { ...save, key: siteKey },
        403,
        'PERMISSION_DENIED',
      )
      await reject(
        'POST',
        'deleteCompanion',
        { ...ref, key: siteKey, revision: 'opaque' },
        403,
        'PERMISSION_DENIED',
      )
      expect(await client.workflow.listCompanions(key)).toEqual([])
    } finally {
      await client.close()
    }
  } finally {
    await proxy.stop(true)
  }
})

linux('client rejects malformed or mismatched companion replies', async () => {
  await using project = await openTestProject()
  const unix = join(project.root, 'companion-replies.sock')
  const document = { ...ref, content: '', revision: 'r1', readOnly: false }
  let reply: unknown
  let status = 200
  const requests: { route: string; input: unknown }[] = []
  const proxy = Bun.serve({
    unix,
    async fetch(request) {
      const url = new URL(request.url)
      if (
        !url.pathname.endsWith('Companion') &&
        !url.pathname.endsWith('Companions')
      )
        return fetch(request, { unix: project.socket })
      requests.push({
        route: `${request.method} ${url.pathname}`,
        input:
          request.method === 'POST'
            ? await request.json()
            : JSON.parse(url.searchParams.get('input') ?? 'null'),
      })
      return status === 204
        ? new Response(null, { status })
        : Response.json(reply, { status })
    },
  })
  try {
    const { workflow, close } = await connectProject(unix)
    try {
      const paths = ['A.txt', ref.path]
      const save = { ...ref, content: '', revision: null }
      const remove = { ...ref, revision: 'r1' }
      reply = paths
      expect(await workflow.listCompanions(key)).toEqual(paths)
      reply = document
      expect(await workflow.getCompanion(ref)).toEqual(document)
      expect(await workflow.saveCompanion(save)).toEqual(document)
      status = 204
      expect(await workflow.deleteCompanion(remove)).toBeUndefined()
      expect(requests).toEqual([
        { route: 'GET /workflow/listCompanions', input: key },
        { route: 'GET /workflow/getCompanion', input: ref },
        { route: 'POST /workflow/saveCompanion', input: save },
        { route: 'POST /workflow/deleteCompanion', input: remove },
      ])

      status = 200
      const unavailable = { code: 'UNAVAILABLE' }
      for (const value of [
        { paths },
        [ref.path, 'A.txt'],
        ['A.txt', 'A.txt'],
        ['../outside.txt'],
        ['FLOW.md'],
        [null],
      ]) {
        reply = value
        await expect(workflow.listCompanions(key)).rejects.toMatchObject(
          unavailable,
        )
      }
      for (const value of [
        null,
        { ...document, revision: ' ' },
        { ...document, content: null },
        { ...document, content: 'x\0' },
        { ...document, content: '\ud800' },
        { ...document, content: 'x'.repeat(companionByteLimit + 1) },
        { ...document, readOnly: 'false' },
        { ...document, path: 'different.txt' },
        { ...document, key: { ...key, kind: 'flow' } },
        { ...document, key: { ...key, id: 'different' } },
        { ...document, key: { ...key, source: { kind: 'user' } } },
        {
          ...document,
          key: { ...key, source: { ...key.source, siteId: 'lab' } },
        },
        { ...document, extra: true },
      ]) {
        reply = value
        await expect(workflow.getCompanion(ref)).rejects.toMatchObject(
          unavailable,
        )
      }
      for (const value of [
        { ...document, content: 'not what was saved' },
        { ...document, readOnly: true },
      ]) {
        reply = value
        await expect(workflow.saveCompanion(save)).rejects.toMatchObject(
          unavailable,
        )
      }
      reply = {}
      await expect(workflow.deleteCompanion(remove)).rejects.toMatchObject(
        unavailable,
      )
    } finally {
      await close()
    }
  } finally {
    await proxy.stop(true)
  }
})
