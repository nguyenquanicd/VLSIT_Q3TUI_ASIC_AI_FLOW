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
    const { openTui } = await import('../tui/start')
    const client = await launcher.openProject(process.cwd())
    await openTui(client, launcher)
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
      '--internal-agent',
      '--internal-accounts',
      '--internal-subscription',
    ].includes(command)
  ) {
    const { serverMain } = await import('../server/main')
    await serverMain(command)
    return
  }
  if (
    command === '--internal-step-search' &&
    args.length === 1 &&
    process.send
  ) {
    const { serverMain } = await import('../server/main')
    await serverMain(command)
    return
  }
  throw new ApiError('VALIDATION_ERROR', help)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const opensTui = args.length === 1 && args[0] === '--open-tui'
  try {
    await main(args)
    // The renderer and client have shut down. Native handles can keep Bun alive.
    if (opensTui) process.exit(0)
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : 'Could not open Q3 Studio.',
    )
    if (error instanceof ApiError && error.code === 'NOT_FOUND')
      console.error(
        'Run q3studio init in the intended project directory first.',
      )
    process.exitCode = 1
    if (opensTui) {
      // Startup can load native handles before a renderer exists. Let any
      // diagnostics drain after main has unwound, then exit as on normal close.
      await new Promise<void>((done) => process.stderr.write('', () => done()))
      process.exit(1)
    }
  }
}
