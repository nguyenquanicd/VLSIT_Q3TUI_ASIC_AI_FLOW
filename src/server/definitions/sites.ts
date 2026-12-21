import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { parseDocument, stringify } from 'yaml'
import { ApiError } from '../../api/error'
import type {
  Site,
  SiteChange,
  SiteScope,
  WorkflowApi,
} from '../../api/workflow'
import { updateSiteIgnores } from '../workspace/project'

type Link = Site['links'][number]
type Registration = Pick<Site, 'id' | 'source' | 'version' | 'commit' | 'links'>
const kinds = ['flow', 'stage', 'step'] as const
const marker = '.q3studio-site'
const fullCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i
const registryLimit = 1024 * 1024
const run = promisify(execFile)

function invalid(message = 'Invalid site registration.'): never {
  throw new ApiError('VALIDATION_ERROR', message)
}
function conflict(message: string): never {
  throw new ApiError('CONFLICT', message)
}
function failure(error: unknown): never {
  if (error instanceof ApiError) throw error
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'EEXIST' || code === 'ENOTEMPTY')
    conflict('A site path is already occupied.')
  if (code === 'EPERM' || code === 'EACCES' || code === 'EROFS')
    throw new ApiError('PERMISSION_DENIED', 'Site access denied.')
  throw new ApiError('UNAVAILABLE', 'Cannot access the site or registry.')
}
function fields(value: unknown, keys: string[]) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((k) => Object.hasOwn(value, k))
  )
    invalid()
}
function identifier(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,254}$/.test(value) ||
    value.endsWith('.') ||
    /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(value)
  )
    invalid('Invalid site or definition ID.')
}
function version(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_./+-]{0,254}$/.test(value) ||
    value.includes('..') ||
    value
      .split('/')
      .some(
        (part) =>
          !part ||
          part.startsWith('.') ||
          part.endsWith('.') ||
          part.endsWith('.lock'),
      )
  )
    invalid('Expected a Git branch, tag or commit.')
}
function commit(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
  )
    invalid('Expected a pinned Git commit.')
}
function source(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.trim() !== value ||
    /[\p{Cc}]/u.test(value)
  )
    invalid('Invalid Git source.')
  if (isAbsolute(value) && !/^[\\/]{2}/.test(value)) return
  if (
    !/^(?:(?:https:\/\/|ssh:\/\/(?:git@)?)[\w][\w.-]*(?::\d+)?\/|git@[\w][\w.-]*:)[\w~][\w.~+/-]*$/.test(
      value,
    )
  )
    invalid(
      'Use an absolute Git repository path or a credential-free HTTPS or SSH remote.',
    )
}
function validate(change: SiteChange) {
  if (change?.scope !== 'user' && change?.scope !== 'project')
    invalid('Invalid site scope.')
  identifier(change.id)
  const keys = ['action', 'scope', 'id']
  switch (change.action) {
    case 'install':
      fields(change, [...keys, 'source', 'version'])
      source(change.source)
      version(change.version)
      break
    case 'update':
      fields(change, [...keys, 'commit', 'version'])
      version(change.version)
      commit(change.commit)
      break
    case 'restore':
    case 'uninstall':
      fields(change, [...keys, 'commit'])
      commit(change.commit)
      break
    default:
      invalid('Invalid site action.')
  }
}

function entry(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })
}
function directory(path: string) {
  const info = entry(path)
  if (info && !info.isDirectory())
    conflict('A site parent is not a local directory.')
  return !!info
}
// Staging spans asynchronous Git calls. Never clean up or publish through a
// path that has been replaced while a fetch was in flight.
function guardDirectory(path: string) {
  const original = lstatSync(path)
  return () => {
    const current = entry(path)
    if (
      !current?.isDirectory() ||
      current.dev !== original.dev ||
      current.ino !== original.ino
    )
      conflict('The site staging directory changed.')
  }
}
function registry(base: string) {
  if (!directory(base)) return
  const path = join(base, 'sites.yaml')
  const info = entry(path)
  if (!info) return
  if (!info.isFile() || info.nlink !== 1 || info.size > registryLimit)
    invalid('Unsafe sites.yaml file.')
  return readFileSync(path, 'utf8')
}
function key(link: Link) {
  return `${link.kind}/${link.name}`
}
function parse(raw: string | undefined): Registration[] {
  if (raw === undefined) return []
  try {
    const doc = parseDocument(raw, { prettyErrors: false, stringKeys: true })
    if (doc.errors.length || doc.warnings.length) invalid()
    const data = doc.toJS({ maxAliasCount: 0 })
    fields(data, ['sites'])
    if (!Array.isArray(data.sites)) invalid()
    const ids = new Set<string>()
    const aliases = new Set<string>()
    const rows: Registration[] = data.sites
    for (const row of rows) {
      fields(row, ['id', 'source', 'version', 'commit', 'links'])
      identifier(row.id)
      source(row.source)
      version(row.version)
      commit(row.commit)
      if (
        fullCommit.test(row.version) &&
        row.version.toLowerCase() !== row.commit
      )
        invalid()
      if (ids.has(row.id) || !Array.isArray(row.links) || !row.links.length)
        invalid()
      ids.add(row.id)
      const names = new Set<string>()
      for (const link of row.links) {
        fields(link, ['kind', 'name', 'alias'])
        identifier(link.name)
        identifier(link.alias)
        const alias = `${link.kind}/${link.alias}`
        if (
          !kinds.includes(link.kind) ||
          names.has(key(link)) ||
          aliases.has(alias) ||
          (link.alias !== link.name && link.alias !== `${row.id}-${link.name}`)
        )
          invalid()
        names.add(key(link))
        aliases.add(alias)
      }
    }
    return rows
  } catch {
    invalid(
      'Invalid sites.yaml. Check site IDs, Git sources, pins and link assignments.',
    )
  }
}

function location(base: string, link: Link) {
  return join(base, `${link.kind}s`, link.alias)
}
function target(id: string, link: Link) {
  return join('..', 'sites', id, `${link.kind}s`, link.name)
}
function linked(base: string, id: string, link: Link) {
  const path = location(base, link)
  if (!directory(dirname(path))) return false
  const info = entry(path)
  if (!info) return false
  if (!info.isSymbolicLink() || readlinkSync(path) !== target(id, link))
    conflict(`Site link is occupied: ${link.kind}s/${link.alias}`)
  return true
}

// Never replace a directory just because a shared registry names it. Bind the
// local ownership marker to the pinned tree, including extra or edited files.
function fingerprint(path: string, row: Registration) {
  const hash = createHash('sha256').update(
    JSON.stringify([
      row.id,
      row.source,
      row.commit,
      row.links.map((link) => [link.kind, link.name, link.alias]),
    ]),
  )
  function visit(dir: string) {
    for (const name of readdirSync(dir).sort()) {
      if (dir === path && name === marker) continue
      const file = join(dir, name)
      const stat = lstatSync(file)
      hash.update(JSON.stringify([relative(path, file), stat.mode]))
      if (stat.isDirectory()) visit(file)
      else if (stat.isFile() && stat.nlink === 1)
        hash.update(createHash('sha256').update(readFileSync(file)).digest())
      else conflict('Unsafe file in the installed site.')
    }
  }
  visit(path)
  return hash.digest('hex')
}
function installed(base: string, row: Registration) {
  const parent = join(base, 'sites')
  const path = join(parent, row.id)
  if (!directory(parent) || !directory(path)) return false
  const file = join(path, marker)
  const info = entry(file)
  if (
    !info?.isFile() ||
    info.nlink !== 1 ||
    info.size !== 64 ||
    readFileSync(file, 'utf8') !== fingerprint(path, row)
  )
    conflict('The site directory is unmanaged or has local changes.')
  return true
}
function describe(base: string, scope: SiteScope, row: Registration): Site {
  try {
    const present = installed(base, row)
    const complete = row.links
      .map((link) => linked(base, row.id, link))
      .every(Boolean)
    if (!present || !complete)
      return {
        ...row,
        scope,
        status: 'missing',
        reason: 'Restore the pinned site and its links.',
      }
    return { ...row, scope, status: 'installed' }
  } catch (error) {
    return {
      ...row,
      scope,
      status: 'invalid',
      reason:
        error instanceof ApiError
          ? error.message
          : 'Cannot verify the local site.',
    }
  }
}
export function registeredSites(base: string, scope: SiteScope): Site[] {
  try {
    return parse(registry(base)).map((row) => describe(base, scope, row))
  } catch (error) {
    failure(error)
  }
}

// Use an isolated repository. Never check out a source repository directly or
// copy its config, hooks, object alternates or submodules into the site.
async function download(
  stage: string,
  remote: string,
  ref: string,
  guard: () => void,
) {
  const repo = join(stage, 'git')
  const tree = join(stage, 'tree')
  mkdirSync(repo)
  mkdirSync(tree)
  const checkRepo = guardDirectory(repo)
  const checkTree = guardDirectory(tree)
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
    ),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CEILING_DIRECTORIES: stage,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: isAbsolute(remote) ? 'file' : 'https:ssh',
    GIT_SSH_COMMAND:
      'ssh -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=yes',
  }
  async function git(...args: string[]) {
    guard()
    checkRepo()
    checkTree()
    try {
      const { stdout } = await run(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.autocrlf=false',
          '-c',
          'gc.auto=0',
          '-c',
          'maintenance.auto=false',
          '-c',
          'fetch.fsckObjects=true',
          '-c',
          'http.followRedirects=false',
          ...args,
        ],
        { cwd: repo, env, timeout: 120000, maxBuffer: 16 * 1024 * 1024 },
      )
      return stdout.replace(/\r?\n$/, '')
    } catch {
      throw new ApiError(
        'UNAVAILABLE',
        'Cannot retrieve the requested Git site revision.',
      )
    }
  }
  await git(
    'init',
    '--bare',
    '--template=',
    ...(fullCommit.test(ref) && ref.length === 64
      ? ['--object-format=sha256']
      : []),
    '.',
  )
  await git(
    'fetch',
    '--no-tags',
    '--depth=1',
    '--no-recurse-submodules',
    '--',
    remote,
    ref,
  )
  const pin = await git('rev-parse', '--verify', 'FETCH_HEAD^{commit}')
  commit(pin)
  if (fullCommit.test(ref) && pin !== ref.toLowerCase())
    conflict('The downloaded commit does not match the requested revision.')
  const files = await git('ls-tree', '-rz', pin)
  for (const file of files.split('\0')) {
    if (!file) continue
    const name = file.slice(file.indexOf('\t') + 1)
    if (
      !/^100(?:644|755) blob [a-f0-9]+\t/.test(file) ||
      /[\\:\p{Cc}]/u.test(name) ||
      name
        .split('/')
        .some(
          (part) =>
            !part ||
            /[. ]$/.test(part) ||
            part.toLowerCase() === '.git' ||
            part.toLowerCase() === marker,
        )
    )
      invalid('Sites must contain ordinary files without links or submodules.')
  }
  await git(`--work-tree=${tree}`, 'read-tree', '-m', '-u', pin)
  guard()
  checkTree()
  return pin
}

function definitions(path: string) {
  const links: Link[] = []
  for (const kind of kinds) {
    const dir = join(path, `${kind}s`)
    if (!directory(dir)) continue
    for (const name of readdirSync(dir).sort()) {
      const folder = join(dir, name)
      if (
        !entry(folder)?.isDirectory() ||
        !entry(join(folder, `${kind.toUpperCase()}.md`))?.isFile()
      )
        continue
      identifier(name)
      links.push({ kind, name, alias: name })
    }
  }
  if (!links.length)
    invalid('No flow, stage or step definitions found in the site.')
  return links
}

function assign(base: string, rows: Registration[], id: string, links: Link[]) {
  const prior = new Map(
    rows
      .find((row) => row.id === id)
      ?.links.map((link) => [key(link), link.alias]),
  )
  const used = new Set(
    rows.flatMap((row) =>
      row.links.map((link) => `${link.kind}/${link.alias}`),
    ),
  )
  for (const link of links) {
    const retained = prior.get(key(link))
    if (retained) {
      link.alias = retained
      continue
    }
    directory(dirname(location(base, link)))
    const taken = () =>
      used.has(`${link.kind}/${link.alias}`) || !!entry(location(base, link))
    if (taken()) {
      link.alias = `${id}-${link.name}`
      identifier(link.alias)
      if (taken()) conflict(`The site alias is already occupied: ${link.alias}`)
    }
    used.add(`${link.kind}/${link.alias}`)
  }
}

type Removal = (
  site: Site,
  removed: Site['links'],
  replacement?: { tree: string; links: Site['links'] },
) => void

async function change(
  base: string,
  request: SiteChange,
  checkRemoval: Removal,
) {
  const { action, scope, id } = request
  const raw = registry(base)
  const rows = parse(raw)
  const old = rows.find((row) => row.id === id)
  if (action === 'install') {
    if (old) conflict('Site is already registered.')
  } else {
    if (!old) throw new ApiError('NOT_FOUND', 'Site is not registered.')
    if (old.commit !== request.commit)
      conflict('Site revision changed. Refresh the site list.')
  }
  const parent = join(base, 'sites')
  if (!directory(base)) mkdirSync(base, { recursive: true, mode: 0o700 })
  if (!directory(parent)) mkdirSync(parent, { mode: 0o700 })
  const dir = join(parent, id)
  const lock = join(parent, '.lock')
  mkdirSync(lock, { mode: 0o700 })
  const checkParent = guardDirectory(parent)
  const checkLock = guardDirectory(lock)
  const undo: (() => void)[] = []
  let stage: string | undefined
  let guard = checkParent
  let retain = false
  try {
    if (registry(base) !== raw) conflict('Site registry changed.')
    const present = old ? installed(base, old) : false
    if (!old && entry(dir)) conflict('Site directory is already occupied.')
    if (old) for (const link of old.links) linked(base, id, link)
    stage = mkdtempSync(join(parent, '.stage-'))
    const checkStage = guardDirectory(stage)
    guard = () => {
      checkParent()
      checkLock()
      checkStage()
    }
    const tree = join(stage, 'tree')
    let next: Registration | undefined
    if (action === 'restore' && present) next = old
    else if (action !== 'uninstall') {
      const remote =
        request.action === 'install'
          ? request.source
          : (old?.source ?? invalid())
      const selected =
        'version' in request ? request.version : (old?.version ?? invalid())
      const pin = await download(
        stage,
        remote,
        action === 'restore' ? request.commit : selected,
        guard,
      )
      const links = definitions(tree)
      if (action === 'restore') {
        if (
          !old ||
          old.links.length !== links.length ||
          !links.every((link) =>
            old.links.some((item) => key(link) === key(item)),
          )
        )
          conflict('The pinned definitions do not match sites.yaml.')
        next = old
      } else {
        assign(base, rows, id, links)
        next = { id, source: remote, version: selected, commit: pin, links }
      }
      writeFileSync(join(tree, marker), fingerprint(tree, next), {
        flag: 'wx',
        mode: 0o600,
      })
    }
    const updated = rows.filter((row) => row !== old)
    if (next) updated.splice(old ? rows.indexOf(old) : updated.length, 0, next)
    const registryFile = join(stage, 'sites.yaml')
    if (action !== 'restore') {
      const content = stringify({ sites: updated })
      if (Buffer.byteLength(content) > registryLimit)
        invalid('Site registry is too large.')
      writeFileSync(registryFile, content, {
        flag: 'wx',
        mode: entry(join(base, 'sites.yaml'))?.mode ?? 0o600,
      })
    }
    const removed =
      old?.links.filter(
        (link) => !next?.links.some((item) => key(item) === key(link)),
      ) ?? []
    if (old && removed.length)
      checkRemoval(
        describe(base, scope, old),
        removed,
        next && { tree, links: next.links },
      )

    // No awaits during publication. Recheck every mutable destination after
    // the fetch and dependency check. The registry rename commits the change.
    guard()
    if (
      registry(base) !== raw ||
      !directory(parent) ||
      (old ? installed(base, old) !== present : !!entry(dir))
    )
      conflict('The site changed while preparing the request.')
    if (old) for (const link of old.links) linked(base, id, link)
    const move = (from: string, to: string) => {
      if (entry(to)) conflict('Site destination is occupied.')
      renameSync(from, to)
      undo.push(() => {
        if (entry(from)) conflict('Site rollback destination is occupied.')
        renameSync(to, from)
      })
    }
    for (const link of removed) {
      if (linked(base, id, link))
        move(location(base, link), join(stage, randomUUID()))
    }
    if (action !== 'restore' && present) move(dir, join(stage, 'previous'))
    if (next && !(action === 'restore' && present)) move(tree, dir)
    for (const link of next?.links ?? []) {
      const path = location(base, link)
      const folder = dirname(path)
      if (!directory(folder)) {
        mkdirSync(folder)
        undo.push(() => rmdirSync(folder))
      }
      if (
        old?.links.some((item) => key(item) === key(link)) &&
        linked(base, id, link)
      )
        continue
      symlinkSync(target(id, link), path, 'dir')
      undo.push(() => {
        if (linked(base, id, link)) unlinkSync(path)
      })
    }
    if (scope === 'project') {
      const scoped = (row: Registration) => ({ ...row, scope })
      updateSiteIgnores(base, updated.map(scoped))
      undo.push(() => updateSiteIgnores(base, rows.map(scoped)))
    }
    if (registry(base) !== raw)
      conflict('Site registry changed during publication.')
    if (action !== 'restore') renameSync(registryFile, join(base, 'sites.yaml'))
  } catch (error) {
    for (const rollback of undo.reverse()) {
      try {
        rollback()
      } catch {
        retain = true
      }
    }
    if (retain)
      conflict(
        'Incomplete site rollback. Inspect the staging directory under sites/.',
      )
    throw error
  } finally {
    try {
      if (stage && !retain) {
        guard()
        rmSync(stage, { recursive: true, force: true })
      }
    } finally {
      checkParent()
      checkLock()
      rmdirSync(lock)
    }
  }
}

export function sites(
  roots: Record<SiteScope, string>,
  checkRemoval: Removal,
): Pick<WorkflowApi, 'listSites' | 'changeSite'> {
  return {
    async listSites(options) {
      options?.signal?.throwIfAborted()
      return [
        ...registeredSites(roots.project, 'project'),
        ...registeredSites(roots.user, 'user'),
      ]
    },
    async changeSite(request) {
      validate(request)
      try {
        await change(
          resolve(roots[request.scope]),
          { ...request },
          checkRemoval,
        )
      } catch (error) {
        failure(error)
      }
    },
  }
}
