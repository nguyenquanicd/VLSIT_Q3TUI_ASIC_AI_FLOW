import type { FlowKey } from '../common'
import {
  dependentsOf,
  inspect,
  overlay,
  previewFlow,
  previewStage,
  previewStep,
} from '../definition-preview'
import type {
  DefinitionDocument,
  DefinitionDraft,
  DefinitionKey,
  FlowSummary,
  ResolvedFlow,
  Site,
  WorkflowApi,
} from '../workflow'
import { fail, need, type State, same } from './state'

export function summaries(s: State): FlowSummary[] {
  return s.fixture.definitions.flatMap(({ key, displayName, readOnly }) =>
    key.kind === 'flow'
      ? [{ key: { ...key, kind: 'flow' as const }, displayName, readOnly }]
      : [],
  )
}
export function resolve(s: State, key: FlowKey): ResolvedFlow {
  const file = need(
    s.fixture.definitions.find(
      (d) => d.key.kind === 'flow' && same(d.key, key),
    ),
  )
  const result = flowPreview(s, file)
  if (!result.resolved)
    fail('VALIDATION_ERROR', result.diagnostics[0]?.message ?? 'Invalid flow')
  return result.resolved
}
function flowPreview(
  s: State,
  file: DefinitionDocument,
  drafts: DefinitionDraft[] = [],
) {
  const base =
    s.fixture.examples.find((f) => same(f.key, file.key)) ?? s.fixture.resolved
  const files = [...s.fixture.definitions]
  for (const draft of drafts) {
    if (
      !files.some(
        (d) => d.key.kind === draft.key.kind && same(d.key, draft.key),
      )
    )
      files.push(draftDocument(draft))
  }
  return previewFlow(file, { ...base, key: file.key }, files, drafts)
}
function draftDocument(draft: DefinitionDraft): DefinitionDocument {
  const { key } = draft
  return {
    ...draft,
    path: `draft:${key.source.kind}/${key.kind}s/${key.id}/${key.kind.toUpperCase()}.md`,
    revision: '',
    displayName: key.id,
    readOnly: false,
  }
}
function affected(flow: ResolvedFlow, key: DefinitionKey) {
  return flow.stages.flatMap((stage) =>
    stage.steps
      .filter((step) => {
        if (key.kind === 'flow') return same(flow.key, key)
        return same(
          key.kind === 'stage' ? stage.definition : step.definition,
          key,
        )
      })
      .map((step) => step.id),
  )
}
const siteLists = new WeakMap<State, Site[]>()
export function workflow(s: State): WorkflowApi {
  function invalidatePlans(key: DefinitionKey) {
    for (const [id, plan] of s.previews) {
      if (affected({ ...s.fixture.resolved, key: plan.flow }, key).length)
        s.previews.delete(id)
    }
  }
  const find = (key: DefinitionKey) =>
    s.fixture.definitions.find(
      (d) => d.key.kind === key.kind && same(d.key, key),
    )
  const stepIds = (drafts: DefinitionDraft[] = []) =>
    new Set(
      [...s.fixture.definitions, ...drafts]
        .filter((f) => f.key.kind === 'step')
        .map((f) => f.key.id),
    )
  function draftFile(
    key: DefinitionKey,
    drafts: DefinitionDraft[] = [],
  ): DefinitionDocument {
    const doc = find(key)
    if (doc) return overlay(doc, drafts)
    const draft = need(
      drafts.find((d) => d.key.kind === key.kind && same(d.key, key)),
    )
    return draftDocument(draft)
  }
  function validate(d: DefinitionDraft) {
    const doc = draftFile(d.key, [d])
    const result =
      d.key.kind === 'stage'
        ? previewStage(doc, stepIds())
        : d.key.kind === 'step'
          ? previewStep(doc, s.fixture.stepDeclarations.get(doc.path))
          : flowPreview(s, doc)
    return { valid: result.resolved !== null, diagnostics: result.diagnostics }
  }
  function save(d: DefinitionDraft, existing?: DefinitionDocument) {
    const { key, content } = d
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(key.id))
      fail('VALIDATION_ERROR', 'Invalid ID')
    if (key.source.kind === 'site') fail('PERMISSION_DENIED', 'Site definition')
    if (!validate(d).valid) fail('VALIDATION_ERROR', 'Invalid definition')
    if (!existing && find(key)) fail('CONFLICT', 'ID already exists')
    const root = key.source.kind === 'user' ? '/home/demo' : s.root
    const doc: DefinitionDocument = {
      key,
      content,
      path:
        root +
        '/.q3studio/' +
        key.kind +
        's/' +
        key.id +
        '/' +
        key.kind.toUpperCase() +
        '.md',
      revision: s.id('definition'),
      displayName:
        inspect(d, (fields) => String(fields.display_name ?? key.id))
          .resolved ?? key.id,
      readOnly: false,
    }
    const changed = existing && existing.content !== content
    if (existing) Object.assign(existing, doc)
    else s.fixture.definitions.push(doc)
    if (changed) invalidatePlans(key)
    const affectedSteps =
      changed && s.current
        ? affected(need(s.recorded.get(s.current.execution.id)), key)
        : []
    if (affectedSteps.length && s.current) {
      s.update = {
        flow: s.current.execution.flow,
        revision: doc.revision,
        affectedSteps,
      }
      if (s.current.execution.status === 'paused')
        Object.assign(s.current.execution, {
          status: 'stale',
          reason: 'Definition changed',
        })
    }
    s.change('workflow', 'execution')
    return doc
  }
  const dependents = (key: DefinitionKey) =>
    dependentsOf(s.fixture.definitions, key)
  const sites: Site[] = siteLists.get(s) ?? []
  if (!siteLists.has(s))
    for (const doc of s.fixture.definitions) {
      if (doc.key.source.kind !== 'site') continue
      const id = doc.key.source.siteId
      let site = sites.find((item) => item.id === id)
      if (!site) {
        site = {
          scope: 'project',
          id,
          source: 'fixture',
          version: 'demo',
          commit: '0'.repeat(40),
          status: 'installed',
          links: [],
        }
        sites.push(site)
      }
      site.links.push({
        kind: doc.key.kind,
        name: doc.key.id,
        alias: doc.key.id,
      })
    }
  siteLists.set(s, sites)
  return {
    listSites: async () => structuredClone(sites),
    changeSite: async (change) => {
      const current = sites.find(
        (item) => item.scope === change.scope && item.id === change.id,
      )
      if (change.action === 'install') {
        if (current) fail('CONFLICT', 'Site already installed.')
        sites.push({
          scope: change.scope,
          id: change.id,
          source: change.source,
          version: change.version,
          commit: '1'.repeat(40),
          status: 'installed',
          links: [],
        })
      } else {
        if (!current || current.commit !== change.commit)
          fail('CONFLICT', 'Site changed.')
        if (change.action === 'uninstall') {
          sites.splice(sites.indexOf(current), 1)
          const siteId =
            current.source === 'fixture'
              ? current.id
              : `${current.scope}:${current.id}`
          s.fixture.definitions = s.fixture.definitions.filter(
            (d) =>
              d.key.source.kind !== 'site' || d.key.source.siteId !== siteId,
          )
        } else {
          if (change.action === 'update') {
            current.version = change.version
            current.commit = s.id('site')
          }
          current.status = 'installed'
        }
      }
      s.change('workflow')
    },
    listFlows: async () => summaries(s),
    listDefinitions: async (kind) =>
      s.fixture.definitions
        .filter((d) => d.key.kind === kind)
        .map(({ key, displayName, readOnly }) => ({
          key,
          displayName,
          readOnly,
        })),
    selectFlow: async (key) => {
      resolve(s, key)
      if (
        s.current &&
        ['running', 'waiting', 'blocked'].includes(
          s.current.execution.status,
        ) &&
        !same(key, s.current.execution.flow)
      )
        fail('CONFLICT', 'Pause before switching')
      s.selected = key
      s.change('workflow')
    },
    resolveFlow: async (key) => resolve(s, key),
    getDefinitionTemplate: async (kind) => {
      const ref = s.fixture.definitions.find(
        (d) => d.key.kind === (kind === 'flow' ? 'stage' : 'step'),
      )?.key.id
      const body =
        kind === 'step'
          ? 'tasks:\n  - draft:\n      type: llm\n      output_format: markdown'
          : `${kind === 'flow' ? 'stages' : 'steps'}:\n  - ${ref ?? (kind === 'flow' ? 'stage_id' : 'step_id')}`
      return `---\nschema_version: 1\nversion: "1.0.0"\ndescription: New ${kind}\n${body}\n---\n`
    },
    getDefinition: async (key) => need(find(key)),
    createDefinition: async (d) => save(d),
    saveDefinition: async (d) => {
      const doc = need(find(d.key))
      if (doc.revision !== d.revision) fail('CONFLICT', 'Definition changed')
      return save(d, doc)
    },
    duplicateDefinition: async (d) =>
      save({ key: d.destination, content: need(find(d.source)).content }),
    deleteDefinition: async (key) => {
      const doc = need(find(key))
      if (dependents(key).length) fail('BLOCKED', 'Definition has dependents')
      invalidatePlans(key)
      s.fixture.definitions = s.fixture.definitions.filter((d) => d !== doc)
      if (key.kind === 'flow' && s.selected && same(key, s.selected))
        s.selected = null
      s.change('workflow')
    },
    getDefinitionDependents: async (key) => dependents(key),
    validateDefinition: async (d) => validate(d),
    previewStage: async ({ stage, drafts }) =>
      previewStage(draftFile(stage, drafts), stepIds(drafts)),
    previewStep: async ({ step, drafts }) => {
      const doc = draftFile(step, drafts)
      return previewStep(doc, s.fixture.stepDeclarations.get(doc.path))
    },
    previewFlow: async ({ flow, drafts }) =>
      flowPreview(s, draftFile({ ...flow, kind: 'flow' }, drafts), drafts),
  }
}
