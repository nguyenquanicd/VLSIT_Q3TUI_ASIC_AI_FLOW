import type { ResolvedArtifact, StepInstanceId } from './workflow'

function normalize(path: string) {
  return path
    .split('/')
    .filter((part) => part && part !== '.')
    .join('/')
}

export function matchesArtifact(artifact: ResolvedArtifact) {
  const glob = (pattern: string) => new Bun.Glob(normalize(pattern))
  const include = artifact.paths.map(glob)
  const exclude = artifact.excludes.map(glob)
  return (path: string) =>
    include.some((g) => g.match(path)) && !exclude.some((g) => g.match(path))
}

// A modifier chain shares one artifact ID. Supplied inputs without a
// modifying step do not claim a write, even when marked writable.
export function artifactConflict(
  artifacts: Iterable<ResolvedArtifact>,
  paths?: Iterable<string>,
  stepId?: StepInstanceId,
) {
  const writers = []
  for (const artifact of artifacts) {
    const writer =
      stepId && artifact.modifiers.includes(stepId)
        ? stepId
        : artifact.source.kind === 'output'
          ? artifact.source.stepId
          : artifact.modifiers[0]
    if (writer)
      writers.push({ artifact, writer, matches: matchesArtifact(artifact) })
  }
  if (writers.length < 2) return
  // At resolution only literal claims establish a concrete path. At runtime
  // the caller supplies actual file names, including deletions.
  const candidates =
    paths ??
    writers.flatMap(({ artifact, matches }) =>
      artifact.paths
        .filter((path) => !/[*?[{]/.test(path))
        .map(normalize)
        .filter(matches),
    )
  for (const path of candidates) {
    let first: (typeof writers)[number] | undefined
    for (const claim of writers) {
      if (!claim.matches(path)) continue
      if (first && first.artifact.id !== claim.artifact.id) {
        return {
          writer: claim.writer,
          field:
            claim.artifact.source.kind === 'output' &&
            claim.artifact.source.stepId === claim.writer
              ? 'outputs'
              : 'modifies',
          message: `${first.writer} (${first.artifact.id}) and ${claim.writer} (${claim.artifact.id}) both write ${path}.`,
        }
      }
      first = claim
    }
  }
}
