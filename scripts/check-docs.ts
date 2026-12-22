import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { marked, type Tokens } from 'marked'
import { parse } from 'yaml'

const errors: string[] = []
const lengths = new Map<string, number>()
const anchors = new Map<string, Set<string>>()
const links: { file: string; href: string }[] = []
const decisions = new Map<string, string>()
const plans = new Set<string>()
const referenced = new Set<string>()

function projectPath(directory: string, name: string) {
  return relative('.', resolve(directory, name)).replaceAll(sep, '/')
}

function checkPlan(file: string, tables: Tokens.Table[]) {
  const tasks = new Map<string, string[]>()
  for (const table of tables) {
    const [first, second] = table.header.map((cell) => cell.text)
    for (const row of table.rows) {
      const id = row[0]?.text.trim() ?? ''
      if (first !== 'Task' || second !== 'Depends on') continue
      if (!row[2]?.text.trim() || !row[3]?.text.trim())
        errors.push(`${file}: missing scope or evidence for ${id}`)
      const deps = row[1]?.text.trim() ?? ''
      if (!id || tasks.has(id))
        errors.push(`${file}: invalid or duplicate task ${id}`)
      tasks.set(
        id,
        deps === '-' ? [] : deps.split(',').map((value) => value.trim()),
      )
    }
  }
  if (!tasks.size) errors.push(`${file}: missing task table`)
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
      errors.push(`${file}: unknown task ${id}`)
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
      links.push({ file, href: token.href })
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
  if (file.startsWith('docs/planning/active/')) {
    plans.add(file)
    checkPlan(file, tables)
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
for (const { file, href } of links) {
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
  if (
    (file === 'docs/STATE.md' && plans.has(target)) ||
    (file === 'docs/decisions/README.md' &&
      target.startsWith('docs/decisions/'))
  )
    referenced.add(target)
}
for (const file of [...plans, ...decisions.values()]) {
  if (!referenced.has(file))
    errors.push(`${file}: missing state or index reference`)
}
if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
} else
  console.log(
    `Checked ${anchors.size} Markdown files, ${decisions.size} decisions and ${plans.size} active plan(s).`,
  )
