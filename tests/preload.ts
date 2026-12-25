// Loaded by bunfig.toml before any test file.
import { afterAll } from 'bun:test'
import { removeTestUserHome, testUserHome } from './fixtures/home'

// Lets a test tell that this file ran, not only an import of the fixture.
process.env.Q3_TEST_PRELOAD = testUserHome

// Without `env`, Bun gives a child the environment this process started with,
// which lacks the private home. Pass the current one instead.
type Spawn = (first: object, options?: { env?: unknown }) => unknown
for (const name of ['spawn', 'spawnSync'] as const) {
  const original = Bun[name] as unknown as Spawn
  const spawn: Spawn = (first, options) =>
    Array.isArray(first)
      ? original(first, { ...options, env: options?.env ?? process.env })
      : original({
          ...first,
          env: (first as { env?: unknown }).env ?? process.env,
        })
  Object.assign(Bun, { [name]: spawn })
}

// Runs once, after the last test file. The variable stays set.
afterAll(removeTestUserHome)
