import { createStrictContext } from '@tui/lib/ui/create-context'
import type { ProjectClient } from '../../../../api/client'

export const [ProjectProvider, useProject] =
  createStrictContext<ProjectClient>('Project')
