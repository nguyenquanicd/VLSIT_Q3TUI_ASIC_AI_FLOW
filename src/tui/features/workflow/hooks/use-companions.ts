import { useEffect, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { DefinitionKey } from '../../../../api/workflow'

type FileList =
  | { status: 'loading' }
  | { status: 'failed'; error: string }
  | { status: 'ready'; paths: string[] }

export function companionError(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export function useCompanions(key: DefinitionKey) {
  const { workflow } = useProject()
  const [list, setList] = useState<FileList>({ status: 'loading' })
  // Definition summaries can refresh independently of the open dialog.
  const [target, setTarget] = useState(key)
  useEffect(() => {
    const request = new AbortController()
    void workflow.listCompanions(target, { signal: request.signal }).then(
      (paths) => {
        if (!request.signal.aborted) setList({ status: 'ready', paths })
      },
      (error) => {
        if (!request.signal.aborted)
          setList({ status: 'failed', error: companionError(error) })
      },
    )
    return () => request.abort()
  }, [workflow, target])

  function updatePath(path: string, exists: boolean) {
    setList((previous) => {
      if (previous.status !== 'ready') return previous
      const paths = previous.paths.filter((entry) => entry !== path)
      if (exists) paths.push(path)
      return { status: 'ready', paths: paths.sort() }
    })
  }

  return {
    list,
    reload() {
      setList({ status: 'loading' })
      setTarget((previous) => ({ ...previous }))
    },
    updatePath,
  }
}
