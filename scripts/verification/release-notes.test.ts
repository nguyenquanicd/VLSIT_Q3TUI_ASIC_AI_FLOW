import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseNotes } from '../ci/release-notes'

const tag = 'v2.4.1'
const heading = '## [2.4.1] - 2028-02-29'

test('extracts only the matching dated section without rewriting its Markdown', () => {
  const body = [
    '### Changes',
    '',
    '- **Fix** the naïve timing display.  ',
    '  Follow-up with a [reference][details].',
    '',
    '| Column | Value |',
    '| --- | --- |',
    '| `α` | ✅ |',
    '',
    '> ## [2.4.1] - 2028-02-29',
    '',
    '````markdown',
    '```',
    '## [2.4.1] - 2028-02-29',
    '## Unreleased',
    '````',
    '',
    '~~~markdown',
    '## [2.3.0] - 2027-01-01',
    '~~~',
    '',
    '<!--',
    '## [2.4.1] - 2028-02-29',
    '-->',
    '',
    '[details]: https://example.invalid/details',
  ].join('\n')
  const changelog = [
    '# Changelog',
    '## Unreleased',
    'Future only',
    '## [2.4.10] - 2028-03-01',
    'Newer only',
    heading,
    '',
    body,
    '',
    '## [2.4.0] - 2027-11-05',
    'Older only',
  ].join('\n')
  expect(releaseNotes(tag, changelog)).toBe(`${body}\n`)
  expect(releaseNotes(tag, changelog.replaceAll('\n', '\r\n'))).toBe(
    `${body}\n`,
  )
  expect(releaseNotes(tag, `${heading}\n\n- Last section`)).toBe(
    '- Last section\n',
  )
  expect(releaseNotes(tag, `${heading}\n- keep line break  `)).toBe(
    '- keep line break  \n',
  )
  expect(
    releaseNotes(tag, `${heading}\n\n- Fix\n\n##[2.4.0] - 2027-01-01\n- Older`),
  ).toBe('- Fix\n')
  expect(
    releaseNotes(tag, `${heading}\n\n- Fix\n\nUnreleased\n----------\nLater`),
  ).toBe('- Fix\n')
})

test('ignores apparent headings outside the Markdown section structure', () => {
  const changelog = [
    '## Unreleased',
    '',
    '```',
    heading,
    '```',
    '',
    `> ${heading}`,
    '',
    `    ${heading}`,
    '',
    '<!--',
    heading,
    '-->',
  ].join('\n')
  expect(() => releaseNotes(tag, changelog)).toThrow('No changelog section')
})

test('rejects unstable or inexact tag strings', () => {
  for (const invalid of [
    '2.4.1',
    'V2.4.1',
    'v02.4.1',
    'v2.04.1',
    'v2.4.01',
    'v2.4',
    'v2.4.1.0',
    'v2.4.1-rc.1',
    'v2.4.1+build',
    'refs/tags/v2.4.1',
    `${tag}\n`,
  ])
    expect(() => releaseNotes(invalid, `${heading}\n- Fix`)).toThrow(
      'Expected a stable',
    )
})

test('rejects malformed, duplicate, or absent real version headings', () => {
  for (const invalid of [
    '### [2.4.1] - 2028-02-29',
    '##[2.4.1] - 2028-02-29',
    '##  [2.4.1] - 2028-02-29',
    '## [2.4.1] - 2028-2-29',
    '## [2.4.1] – 2028-02-29',
    '## [2.4.1]',
    '## 2.4.1 - 2028-02-29',
    '## [v2.4.1] - 2028-02-29',
    '## [2.4.1] - 2028-02-29 ##',
    '## [2.4.1] - 2027-02-29',
    '## [2.4.1] - 2028-04-31',
    '## [2.4.1] - 2028-13-01',
    '## [2.4.1] - 0000-01-01',
  ]) {
    expect(() => releaseNotes(tag, `${invalid}\n\n- Note`)).toThrow(
      'Invalid changelog heading or date',
    )
    expect(() =>
      releaseNotes(tag, `${heading}\n\n- Note\n\n${invalid}\n\n- Duplicate`),
    ).toThrow('Invalid changelog heading or date')
  }
  expect(() =>
    releaseNotes(tag, `${heading}\n\n- One\n\n${heading}\n\n- Two`),
  ).toThrow('Duplicate changelog section')
  expect(() =>
    releaseNotes(tag, '## Unreleased\n\n- Work\n\n## [2.4.10] - 2028-03-01'),
  ).toThrow('No changelog section')
})

test('requires actual notes rather than headings, placeholders or adjacent entries', () => {
  for (const body of [
    '',
    '  \n\t',
    '### Changes\n\n#### Fixes',
    '### Changes\n\n<!-- Fill in later -->\n\n---',
    '> ### Changes\n\n- ### Fixes',
    '[notes]: https://example.invalid/notes',
    '```\n\n```',
  ])
    expect(() =>
      releaseNotes(tag, `${heading}\n\n${body}\n\n## Unreleased\n- Other`),
    ).toThrow('No release notes')
  expect(releaseNotes(tag, `${heading}\n\n~~~text\nExample\n~~~\n`)).toBe(
    '~~~text\nExample\n~~~\n',
  )
})

test('CLI writes UTF-8 body once and fails closed on unusable input or output', () => {
  const script = fileURLToPath(
    new URL('../ci/release-notes.ts', import.meta.url),
  )
  const root = mkdtempSync(join(tmpdir(), 'q3-release-notes-'))
  try {
    const changelog = join(root, 'change log.md')
    const output = join(root, 'release notes.md')
    const run = (...args: string[]) =>
      Bun.spawnSync([process.execPath, script, ...args], { cwd: root })
    writeFileSync(changelog, `${heading}\n\n- Support 中文 and 🛠️.\n`)
    const success = run(tag, changelog, output)
    expect(success.exitCode).toBe(0)
    expect(readFileSync(output, 'utf8')).toBe('- Support 中文 and 🛠️.\n')
    writeFileSync(changelog, `${heading}\n\n- Changed\n`)
    expect(run(tag, changelog, output).exitCode).toBe(1)
    expect(readFileSync(output, 'utf8')).toBe('- Support 中文 and 🛠️.\n')

    rmSync(output)
    expect(run(tag, changelog, output, 'extra').exitCode).toBe(1)
    expect(run(tag, join(root, 'missing.md'), output).exitCode).toBe(1)
    expect(
      run(tag, changelog, join(root, 'missing', 'notes.md')).exitCode,
    ).toBe(1)
    expect(existsSync(output)).toBe(false)
    writeFileSync(changelog, new Uint8Array([0xc3, 0x28]))
    expect(run(tag, changelog, output).exitCode).toBe(1)
    expect(existsSync(output)).toBe(false)
    writeFileSync(changelog, `${heading}\n\n### Empty\n`)
    expect(run(tag, changelog, output).exitCode).toBe(1)
    expect(existsSync(output)).toBe(false)
    writeFileSync(changelog, `${heading}\n\n- Valid note\n`)
    const linkTarget = join(root, 'uncreated.md')
    symlinkSync(linkTarget, output)
    expect(run(tag, changelog, output).exitCode).toBe(1)
    expect(existsSync(linkTarget)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
