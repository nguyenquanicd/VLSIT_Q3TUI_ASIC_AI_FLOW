import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { marked, type Tokens } from 'marked'
import { parse } from 'yaml'

const errors: string[] = []
const lengths = new Map<string, number>()
const anchors = new Map<string, Set<string>>()
const links: { file: string; href: string; image: boolean }[] = []
const decisions = new Map<string, string>()
const plans = new Map<string, string>()
const referenced = new Set<string>()
const planIndex = 'docs/planning/README.md'
const reviewIndex = 'docs/verification/README.md'
const state = 'docs/STATE.md'
const taskColumns = [
  'Task',
  'Depends on',
  'Owner',
  'Scope',
  'Acceptance criteria',
  'Status',
]

function projectPath(directory: string, name: string) {
  return relative('.', resolve(directory, name)).replaceAll(sep, '/')
}

function countCells(line: string) {
  const row = line.trim()
  let cells = 1
  // Marked pads short rows and drops extra cells. Count source delimiters,
  // ignoring escaped pipes and optional leading/trailing pipes.
  for (const match of row.matchAll(/\\.|(\|)/g)) {
    if (match[1] && match.index > 0 && match.index < row.length - 1) cells++
  }
  return cells
}

function checkPlan(file: string, sprint: string, tables: Tokens.Table[]) {
  const [table] = tables
  if (
    tables.length !== 1 ||
    !table ||
    table.header.length !== taskColumns.length ||
    table.header.some((cell, index) => cell.text !== taskColumns[index])
  ) {
    errors.push(`${file}: expected one task table: ${taskColumns.join(' | ')}`)
    return
  }
  if (!table.rows.length) errors.push(`${file}: empty sprint task table`)
  const rawRows = table.raw.trimEnd().split(/\r?\n/).slice(2)
  const taskId = new RegExp(`^${sprint}-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$`)
  const tasks = new Map<string, string[]>()
  for (const [index, row] of table.rows.entries()) {
    const id = row[0]?.text.trim() ?? ''
    const deps = row[1]?.text.trim() ?? ''
    if (
      countCells(rawRows[index] ?? '') !== taskColumns.length ||
      row.some((cell) => !cell.text.trim())
    )
      errors.push(
        `${file}: task row ${index + 1} must have six nonempty fields`,
      )
    if (!taskId.test(id)) {
      errors.push(`${file}: invalid task ID ${id || '(empty)'} for ${sprint}`)
      continue
    }
    if (tasks.has(id)) {
      errors.push(`${file}: duplicate task ${id}`)
      continue
    }
    tasks.set(
      id,
      deps === '-' ? [] : deps.split(',').map((value) => value.trim()),
    )
  }
  const visiting = new Set<string>()
  const done = new Set<string>()
  function visit(id: string) {
    if (done.has(id)) return
    if (visiting.has(id)) {
      errors.push(`${file}: dependency cycle at ${id}`)
      return
    }
    const deps = tasks.get(id)
    if (!deps) {
      errors.push(`${file}: unknown task ${id || '(empty)'}`)
      return
    }
    visiting.add(id)
    for (const dep of deps) visit(dep)
    visiting.delete(id)
    done.add(id)
  }
  for (const id of tasks.keys()) visit(id)
}

function inspect(file: string) {
  let source = readFileSync(file, 'utf8')
  lengths.set(file, source.replace(/\n$/, '').split('\n').length)
  if (
    file.startsWith('docs/decisions/') &&
    file !== 'docs/decisions/README.md'
  ) {
    const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(source)
    const data = parse(header?.[1] ?? '') as Record<string, unknown> | null
    const id = String(data?.id)
    if (!/^ADR-\d{4}$/.test(id) || !file.startsWith(`docs/decisions/${id}-`))
      errors.push(`${file}: invalid decision ID`)
    if (decisions.has(id)) errors.push(`${file}: duplicate decision ${id}`)
    decisions.set(id, file)
    if (
      !['proposed', 'accepted', 'superseded', 'rejected'].includes(
        String(data?.status),
      )
    )
      errors.push(`${file}: invalid decision status`)
    source = source.slice(header?.[0].length ?? 0)
  }
  const headings = new Set<string>()
  const tables: Tokens.Table[] = []
  marked.walkTokens(marked.lexer(source), (token) => {
    if (token.type === 'link' || token.type === 'image')
      links.push({ file, href: token.href, image: token.type === 'image' })
    if (token.type === 'table') tables.push(token as Tokens.Table)
    if (token.type === 'heading') {
      const base = token.text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_ -]/gu, '')
        .replaceAll(' ', '-')
      let slug = base
      for (let n = 1; headings.has(slug); n++) slug = `${base}-${n}`
      headings.add(slug)
    }
  })
  anchors.set(file, headings)
  if (dirname(file) === 'docs/planning' && file !== planIndex) {
    const sprint =
      /^docs\/planning\/(S\d{2})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.exec(file)?.[1]
    if (!sprint) {
      errors.push(
        `${file}: invalid sprint plan filename (expected SNN-slug.md)`,
      )
      return
    }
    if (plans.has(sprint)) errors.push(`${file}: duplicate sprint ID ${sprint}`)
    plans.set(sprint, file)
    checkPlan(file, sprint, tables)
  }
}

for (const root of ['.', 'docs', 'spec']) {
  for (const entry of readdirSync(root, {
    recursive: root !== '.',
    withFileTypes: true,
  })) {
    if (entry.isFile() && entry.name.endsWith('.md'))
      inspect(projectPath(entry.parentPath, entry.name))
  }
}
function validFragment(target: string, fragment: string) {
  const lines = /^L(\d+)(?:-L(\d+))?$/.exec(fragment)
  if (!lines) return anchors.get(target)?.has(fragment)
  const start = Number(lines[1])
  const end = Number(lines[2] ?? start)
  return start >= 1 && end >= start && end <= (lengths.get(target) ?? 0)
}
const linkTargets = new Map<string, Set<string>>()
for (const { file, href, image } of links) {
  if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(href)) continue
  const [path, fragment] = href.split('#')
  const target = path
    ? projectPath(dirname(file), decodeURIComponent(path))
    : file
  if (!existsSync(target)) errors.push(`${file}: missing target ${href}`)
  else if (
    fragment &&
    target.endsWith('.md') &&
    anchors.has(target) &&
    !validFragment(target, decodeURIComponent(fragment))
  )
    errors.push(`${file}: invalid fragment ${href}`)
  if (!image) {
    const targets = linkTargets.get(file) ?? new Set<string>()
    targets.add(target)
    linkTargets.set(file, targets)
  }
  if (
    file === 'docs/decisions/README.md' &&
    target.startsWith('docs/decisions/')
  )
    referenced.add(target)
}
for (const file of decisions.values()) {
  if (!referenced.has(file)) errors.push(`${file}: missing index reference`)
}
function requireLink(from: string, to: string) {
  if (!linkTargets.get(from)?.has(to))
    errors.push(`${from}: missing link to ${to}`)
}
if (!plans.size) errors.push('docs/planning: no sprint plans found')
for (const [sprint, plan] of plans) {
  const review = `docs/verification/reviews/${sprint}.md`
  requireLink(planIndex, plan)
  requireLink(reviewIndex, review)
  requireLink(plan, review)
  requireLink(review, plan)
}
if (![...plans.values()].some((plan) => linkTargets.get(state)?.has(plan)))
  errors.push(`${state}: missing link to a sprint plan`)
if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
} else
  console.log(
    `Checked ${anchors.size} Markdown files, ${decisions.size} decisions and ${plans.size} sprint plan(s).`,
  )
