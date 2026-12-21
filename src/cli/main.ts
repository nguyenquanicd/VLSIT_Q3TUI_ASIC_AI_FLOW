import { ApiError } from '../api/error'
import { launcher } from './launcher'

const help = `Q3 Studio

  q3studio init [path]   Initialize a project in the specified directory or here.
  q3studio --open-tui    Open the project containing the current directory.`

export async function main(args: string[]) {
  const [command, path] = args
  if (
    !args.length ||
    (args.length === 1 && ['-h', '--help'].includes(command ?? ''))
  ) {
    console.log(help)
    return
  }
  if (command === 'init' && args.length <= 2) {
    const info = await launcher.initializeProject(path ?? process.cwd())
    console.log(`Initialized Q3 Studio in ${info.path}`)
    return
  }
  if (command === '--open-tui' && args.length === 1) {
    const client = await launcher.openProject(process.cwd())
    try {
      const { openTui } = await import('../tui/start')
      await openTui(client)
    } finally {
      await client.close()
    }
    return
  }
  if (command === '--internal-server' && path && args.length === 2) {
    const { serverMain } = await import('../server/main')
    await serverMain(path)
    return
  }
  if (
    command &&
    [
      '--internal-supervise',
      '--internal-addon',
      '--internal-model',
      '--internal-accounts',
      '--internal-subscription',
    ].includes(command)
  ) {
    const { serverMain } = await import('../server/main')
    await serverMain(command)
    return
  }
  throw new ApiError('VALIDATION_ERROR', help)
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
    // The renderer and client have shut down. Native handles can keep Bun alive.
    if (process.argv[2] === '--open-tui') process.exit(0)
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : 'Could not open Q3 Studio.',
    )
    if (error instanceof ApiError && error.code === 'NOT_FOUND')
      console.error(
        'Run q3studio init in the intended project directory first.',
      )
    process.exitCode = 1
  }
}
