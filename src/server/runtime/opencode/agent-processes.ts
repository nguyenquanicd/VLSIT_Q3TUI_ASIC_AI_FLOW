import { readdirSync, readFileSync } from 'node:fs'

const read = (path: string) => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

const signal = (pid: number, name: 'SIGSTOP' | 'SIGKILL') => {
  try {
    process.kill(pid, name)
  } catch {
    // It has already ended.
  }
}

/** Linux processes, with what ties each to the one that started it. */
function processes(directory: string) {
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch {
    return []
  }
  return entries.flatMap((entry) => {
    const pid = Number(entry)
    if (!Number.isInteger(pid) || pid === process.pid) return []
    // The name, in parentheses, may itself hold spaces.
    const stat = read(`/proc/${pid}/stat`)
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return [
      {
        pid,
        links: [fields[1], fields[2], fields[3]].map(Number),
        owned: read(`/proc/${pid}/environ`).includes(`${directory}/`),
      },
    ]
  })
}

/**
 * End a worker and everything it started: its descendants, their process groups
 * and sessions, and any process given the worker's own directory, as the SDK's
 * detached helper is. Each is stopped before the next look, so that none can
 * start another unseen.
 */
export function killTree(root: number, directory: string) {
  const found = new Set([root])
  for (let grew = true; grew; ) {
    grew = false
    for (const pid of found) signal(pid, 'SIGSTOP')
    for (const { pid, links, owned } of processes(directory))
      if (!found.has(pid) && (owned || links.some((id) => found.has(id)))) {
        found.add(pid)
        grew = true
      }
  }
  for (const pid of found) signal(pid, 'SIGKILL')
}
