import { Database } from 'bun:sqlite'
import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { ApiError } from '../../api/error'
import type { ProjectSession } from '../../api/project'
import { AssistantCatalog } from './assistant-catalog'
import { AssistantStore } from './assistant-store'
import { ExecutionStore } from './execution-store'
import { IntegrationStore } from './integration-store'
import { ModelStore } from './model-store'
import { ResultStore } from './result-store'
import { StepWebStore } from './step-web-store'
import { TicketStore } from './ticket-store'
import { ToolStore } from './tool-store'
import { UsageStore } from './usage-store'

const assistantClaims =
  'CREATE TABLE IF NOT EXISTS assistant_claims (key TEXT PRIMARY KEY) STRICT;'

const migrations = [
  `CREATE TABLE project_sessions (
    id TEXT PRIMARY KEY,
    started_at TEXT NOT NULL,
    ended_at TEXT
  ) STRICT;
  CREATE UNIQUE INDEX one_active_session ON project_sessions ((1))
    WHERE ended_at IS NULL;`,
  `ALTER TABLE project_sessions ADD COLUMN overrides TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(overrides) AND json_type(overrides) = 'object');
  ALTER TABLE project_sessions ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;`,
  'ALTER TABLE project_sessions ADD COLUMN event_revision INTEGER NOT NULL DEFAULT 0;',
  `CREATE TABLE executions (
    sequence INTEGER PRIMARY KEY,
    flow_key TEXT NOT NULL,
    record TEXT NOT NULL CHECK (json_valid(record)),
    id TEXT GENERATED ALWAYS AS (json_extract(record, '$.state.execution.id')) STORED NOT NULL UNIQUE,
    status TEXT GENERATED ALWAYS AS (json_extract(record, '$.state.execution.status')) STORED NOT NULL,
    version INTEGER GENERATED ALWAYS AS (json_extract(record, '$.version')) STORED NOT NULL
  ) STRICT;
  CREATE INDEX execution_history ON executions(flow_key, sequence DESC);
  CREATE UNIQUE INDEX execution_slot ON executions ((1))
    WHERE status IN ('running', 'waiting', 'blocked', 'paused', 'stale');`,
  `CREATE TABLE task_invocations (
    sequence INTEGER PRIMARY KEY,
    record TEXT NOT NULL CHECK (json_valid(record)),
    id TEXT GENERATED ALWAYS AS (json_extract(record, '$.id')) STORED NOT NULL UNIQUE,
    step_run_id TEXT GENERATED ALWAYS AS (json_extract(record, '$.stepRunId')) STORED NOT NULL,
    started_at TEXT GENERATED ALWAYS AS (json_extract(record, '$.startedAt')) STORED NOT NULL
  ) STRICT;
  CREATE INDEX step_invocations ON task_invocations(step_run_id, started_at, sequence);
  CREATE TABLE tool_calls (
    sequence INTEGER PRIMARY KEY,
    record TEXT NOT NULL CHECK (json_valid(record)),
    id TEXT GENERATED ALWAYS AS (json_extract(record, '$.id')) STORED NOT NULL UNIQUE,
    invocation_id TEXT GENERATED ALWAYS AS (json_extract(record, '$.taskInvocationId')) STORED NOT NULL
      REFERENCES task_invocations(id),
    started_at TEXT GENERATED ALWAYS AS (json_extract(record, '$.startedAt')) STORED NOT NULL
  ) STRICT;
  CREATE INDEX call_history ON tool_calls(started_at DESC, sequence DESC);
  CREATE TABLE source_trust (
    source TEXT NOT NULL,
    revision TEXT NOT NULL,
    trusted INTEGER NOT NULL CHECK (trusted IN (0, 1)),
    PRIMARY KEY (source, revision)
  ) STRICT;`,
  `CREATE TABLE step_results (
    sequence INTEGER PRIMARY KEY,
    flow_key TEXT NOT NULL,
    step_run_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    record TEXT NOT NULL CHECK (json_valid(record)),
    UNIQUE (step_run_id, revision)
  ) STRICT;
  CREATE INDEX result_history ON step_results(flow_key, sequence DESC);
  CREATE INDEX run_results ON step_results(step_run_id, sequence DESC);
  CREATE TABLE item_confirmations (
    identity TEXT PRIMARY KEY,
    confirmed_at TEXT NOT NULL,
    actor TEXT NOT NULL,
    step_run_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    FOREIGN KEY (step_run_id, revision) REFERENCES step_results(step_run_id, revision)
  ) STRICT;`,
  `CREATE TABLE integration_intent (
    slot INTEGER PRIMARY KEY CHECK (slot = 1),
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT;`,
  `CREATE TABLE ticket_threads (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    flow_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT;
  CREATE INDEX flow_threads ON ticket_threads(flow_key, created_at DESC, sequence DESC);
  CREATE TABLE ticket_entries (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES ticket_threads(id),
    PRIMARY KEY (kind, id)
  ) STRICT;
  CREATE TABLE result_ticket_links (
    step_run_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    ticket_id TEXT NOT NULL,
    blocking INTEGER NOT NULL CHECK (blocking IN (0, 1)),
    PRIMARY KEY (step_run_id, revision, ticket_id),
    FOREIGN KEY (step_run_id, revision) REFERENCES step_results(step_run_id, revision)
  ) STRICT;`,
  `CREATE TABLE usage_calls (
    sequence INTEGER PRIMARY KEY,
    record TEXT NOT NULL CHECK (json_valid(record)),
    id TEXT GENERATED ALWAYS AS (json_extract(record, '$.id')) STORED NOT NULL UNIQUE,
    session_id TEXT GENERATED ALWAYS AS (json_extract(record, '$.sessionId')) STORED NOT NULL,
    execution_id TEXT GENERATED ALWAYS AS (json_extract(record, '$.executionId')) STORED,
    owner TEXT GENERATED ALWAYS AS (json_extract(record, '$.owner')) STORED NOT NULL,
    dispatched_at TEXT GENERATED ALWAYS AS (json_extract(record, '$.dispatchedAt')) STORED NOT NULL
  ) STRICT;
  CREATE INDEX usage_session ON usage_calls(session_id, dispatched_at DESC, sequence DESC);
  CREATE INDEX usage_execution ON usage_calls(execution_id, owner);
  CREATE INDEX usage_history ON usage_calls(dispatched_at DESC, sequence DESC);
  CREATE TABLE usage_budgets (
    execution_id TEXT PRIMARY KEY,
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT;
  CREATE TABLE provider_quotas (
    connection_id TEXT PRIMARY KEY,
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT;
  CREATE TABLE model_checkpoints (id TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT;`,
  `CREATE TABLE assistant_sessions (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    model_override TEXT
  ) STRICT;
  CREATE TABLE assistant_project (
    slot INTEGER PRIMARY KEY CHECK (slot = 1),
    active_session TEXT NOT NULL REFERENCES assistant_sessions(id),
    draft TEXT NOT NULL DEFAULT ''
  ) STRICT;
  CREATE TABLE assistant_messages (
    sequence INTEGER PRIMARY KEY,
    record TEXT NOT NULL CHECK (json_valid(record)),
    id TEXT GENERATED ALWAYS AS (json_extract(record, '$.id')) STORED NOT NULL UNIQUE,
    session_id TEXT GENERATED ALWAYS AS (json_extract(record, '$.sessionId')) STORED NOT NULL
      REFERENCES assistant_sessions(id),
    created_at TEXT GENERATED ALWAYS AS (json_extract(record, '$.createdAt')) STORED NOT NULL
  ) STRICT;
  CREATE INDEX assistant_history ON assistant_messages(session_id, created_at, sequence);
  ${assistantClaims}`,
  `CREATE TABLE deferred_updates (
    flow_key TEXT PRIMARY KEY,
    revision TEXT NOT NULL
  ) STRICT;`,
  `ALTER TABLE assistant_sessions ADD COLUMN draft TEXT NOT NULL DEFAULT '';
  ALTER TABLE assistant_sessions ADD COLUMN updated_at TEXT;
  UPDATE assistant_sessions SET draft = (SELECT draft FROM assistant_project)
    WHERE id = (SELECT active_session FROM assistant_project);
  ALTER TABLE assistant_project DROP COLUMN draft;
  UPDATE assistant_sessions SET updated_at = (
    SELECT MAX(created_at) FROM assistant_messages WHERE session_id = assistant_sessions.id
  );
  CREATE INDEX assistant_prompts ON assistant_messages(session_id, created_at, sequence)
    WHERE json_extract(record, '$.role') = 'user';
  CREATE INDEX assistant_pending ON assistant_messages(session_id, json_extract(record, '$.state.status'))
    WHERE json_extract(record, '$.state.status') IN ('queued','running','held','confirmation');`,
  `CREATE TABLE step_sessions (
    flow_key TEXT NOT NULL,
    step_id TEXT NOT NULL,
    id TEXT NOT NULL UNIQUE,
    PRIMARY KEY (flow_key, step_id)
  ) STRICT;`,
  `CREATE TABLE IF NOT EXISTS tool_evidence (
    call_id TEXT PRIMARY KEY REFERENCES tool_calls(id),
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT;`,
  `CREATE TABLE IF NOT EXISTS assistant_rules (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    action TEXT NOT NULL,
    pattern TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (action, pattern)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS assistant_operation_diffs (
    operation_id TEXT PRIMARY KEY,
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT;`,
  `CREATE TABLE IF NOT EXISTS assistant_operation_outputs (
    operation_id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    truncated INTEGER NOT NULL CHECK (truncated IN (0, 1))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS assistant_agent_sessions (
    session_id TEXT NOT NULL REFERENCES assistant_sessions(id),
    connection_id TEXT NOT NULL,
    agent_session_id TEXT NOT NULL,
    seen_message_id TEXT,
    PRIMARY KEY (session_id, connection_id)
  ) STRICT;`,
  `CREATE TABLE IF NOT EXISTS execution_selections (
    flow_key TEXT PRIMARY KEY,
    step_ids TEXT NOT NULL CHECK (json_valid(step_ids) AND json_type(step_ids) = 'array')
  ) STRICT;`,
  `CREATE TABLE IF NOT EXISTS assistant_reasoning (
    session_id TEXT PRIMARY KEY REFERENCES assistant_sessions(id),
    model TEXT NOT NULL,
    variant TEXT NOT NULL
  ) STRICT;`,
  `CREATE TABLE IF NOT EXISTS assistant_catalog (
    fingerprint TEXT PRIMARY KEY,
    entries TEXT NOT NULL CHECK (json_valid(entries) AND json_type(entries) = 'array')
  ) STRICT;
  CREATE TABLE IF NOT EXISTS assistant_reasoning_preferences (
    model TEXT PRIMARY KEY,
    variant TEXT,
    revision TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS assistant_reasoning_selections (
    session_id TEXT PRIMARY KEY REFERENCES assistant_sessions(id),
    model TEXT,
    variant TEXT,
    revision TEXT NOT NULL,
    preference_revision TEXT,
    notice TEXT
  ) STRICT;
  INSERT OR IGNORE INTO assistant_reasoning_selections(session_id,model,variant,revision)
    SELECT session_id,model,variant,lower(hex(randomblob(16))) FROM assistant_reasoning;
  INSERT OR IGNORE INTO assistant_reasoning_selections(session_id,model,revision)
    SELECT id,model_override,lower(hex(randomblob(16))) FROM assistant_sessions
      WHERE model_override IS NOT NULL;
  DROP TABLE assistant_reasoning;`,
  `CREATE TABLE IF NOT EXISTS step_model_selections (
    execution_id TEXT NOT NULL REFERENCES executions(id),
    step_id TEXT NOT NULL,
    model TEXT NOT NULL,
    variant TEXT,
    PRIMARY KEY (execution_id, step_id)
  ) STRICT;`,
  `CREATE TABLE IF NOT EXISTS step_web_decisions (
    step_session_id TEXT NOT NULL REFERENCES step_sessions(id),
    execution_id TEXT NOT NULL REFERENCES executions(id),
    decision TEXT NOT NULL CHECK (decision IN ('allow', 'offline')),
    PRIMARY KEY (step_session_id, execution_id)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS step_web_approval ON step_web_decisions(step_session_id)
    WHERE decision = 'allow';`,
  `CREATE TABLE IF NOT EXISTS step_web_intents (
    invocation_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    step_run_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('search', 'fetch')),
    argument_digest TEXT NOT NULL CHECK (length(argument_digest) = 64 AND argument_digest NOT GLOB '*[^0-9a-f]*'),
    scope_digest TEXT NOT NULL CHECK (length(scope_digest) = 64 AND scope_digest NOT GLOB '*[^0-9a-f]*'),
    result TEXT CHECK (length(CAST(result AS BLOB)) BETWEEN 1 AND 262144),
    error_code TEXT CHECK (error_code IN ('blocked', 'cancelled', 'timeout', 'unavailable',
      'invalid_response', 'rate_limited', 'redirect_limit')),
    CHECK (result IS NULL OR error_code IS NULL),
    PRIMARY KEY (invocation_id, request_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS step_web_attempts (
    invocation_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 4),
    route TEXT NOT NULL CHECK (route IN ('tavily', 'tinyfish', 'fetch')),
    token TEXT NOT NULL UNIQUE,
    outcome TEXT CHECK (outcome IN ('succeeded', 'failed')
      OR (outcome = 'rate_limited' AND route IN ('tavily', 'tinyfish'))
      OR (outcome = 'redirect' AND route = 'fetch')),
    PRIMARY KEY (invocation_id, request_id, ordinal),
    FOREIGN KEY (invocation_id, request_id) REFERENCES step_web_intents(invocation_id, request_id)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS one_step_web_provider_attempt
    ON step_web_attempts(invocation_id, request_id, route) WHERE route != 'fetch';
  CREATE UNIQUE INDEX IF NOT EXISTS one_pending_step_web_attempt
    ON step_web_attempts(invocation_id, request_id) WHERE outcome IS NULL;`,
]

function restoreSession(db: Database): ProjectSession {
  const version = db
    .query<{ user_version: number }, []>('PRAGMA user_version')
    .get()?.user_version
  if (version === undefined || version < 0 || version > migrations.length)
    throw new Error(`Unsupported project schema version: ${version}`)

  // Early v10 databases already have conversation history but no delegation claims.
  if (version === 10) db.run(assistantClaims)

  for (const [index, sql] of migrations.entries()) {
    if (index < version) continue
    db.run(sql)
    db.run(`PRAGMA user_version = ${index + 1}`)
  }

  const active = db
    .query<ProjectSession, []>(
      'SELECT id, started_at AS startedAt FROM project_sessions WHERE ended_at IS NULL',
    )
    .get()
  if (active) return active

  const session = {
    id: crypto.randomUUID(),
    startedAt: new Date().toISOString(),
  }
  db.run('INSERT INTO project_sessions (id, started_at) VALUES (?, ?)', [
    session.id,
    session.startedAt,
  ])
  return session
}

export class ProjectState {
  readonly assistant: AssistantStore
  readonly assistantCatalog: AssistantCatalog
  readonly executions: ExecutionStore
  readonly integration: IntegrationStore
  readonly models: ModelStore
  readonly results: ResultStore
  readonly stepWeb: StepWebStore
  readonly tickets: TicketStore
  readonly tools: ToolStore
  readonly usage: UsageStore

  private constructor(
    readonly root: string,
    private readonly db: Database,
    private current: ProjectSession,
  ) {
    this.assistant = new AssistantStore(db)
    this.assistantCatalog = new AssistantCatalog(db)
    this.executions = new ExecutionStore(db)
    this.integration = new IntegrationStore(db)
    this.models = new ModelStore(db)
    this.results = new ResultStore(db)
    this.stepWeb = new StepWebStore(db)
    this.tickets = new TicketStore(db)
    this.tools = new ToolStore(db)
    this.usage = new UsageStore(db)
  }

  static open(root: string): ProjectState {
    const marker = join(root, '.q3studio')
    const directory = join(marker, 'state')
    const filename = join(directory, 'project.sqlite')
    for (const path of [marker, directory]) {
      const item = lstatSync(path, { throwIfNoEntry: false })
      if (item && !item.isDirectory())
        throw new ApiError(
          'PERMISSION_DENIED',
          'Expected a local state directory.',
        )
      mkdirSync(path, { recursive: true, mode: 0o700 })
    }
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const item = lstatSync(filename + suffix, { throwIfNoEntry: false })
      if (item && (!item.isFile() || item.nlink !== 1))
        throw new ApiError(
          'PERMISSION_DENIED',
          'Expected a private state file.',
        )
    }
    const db = new Database(filename, {
      create: true,
      strict: true,
    })
    try {
      db.run('PRAGMA busy_timeout = 5000')
      db.run('PRAGMA foreign_keys = ON')
      return db
        .transaction(() => {
          const state = new ProjectState(root, db, restoreSession(db))
          if (!db.query('SELECT 1 FROM assistant_project').get())
            state.assistant.create()
          return state
        })
        .immediate()
    } catch (error) {
      db.close()
      throw error
    }
  }

  get session(): ProjectSession {
    return { ...this.current }
  }

  startSession(): ProjectSession {
    this.current = this.db
      .transaction(() => restoreSession(this.db))
      .immediate()
    return this.session
  }

  get eventRevision() {
    const row = this.db
      .query<{ revision: number }, [string]>(
        'SELECT event_revision AS revision FROM project_sessions WHERE id = ?',
      )
      .get(this.current.id)
    if (!row) throw new ApiError('CONFLICT', 'Session changed')
    return row.revision
  }

  advanceEvent() {
    const row = this.db
      .query<{ revision: number }, [string]>(
        'UPDATE project_sessions SET event_revision = event_revision + 1 WHERE id = ? AND ended_at IS NULL RETURNING event_revision AS revision',
      )
      .get(this.current.id)
    if (!row) throw new ApiError('CONFLICT', 'Session changed')
    return row.revision
  }

  readSessionOverrides(): {
    revision: string
    values: Record<string, unknown>
  } {
    const row = this.db
      .query<{ revision: string; overrides: string }, [string]>(
        `SELECT CAST(revision AS TEXT) AS revision, overrides FROM project_sessions
       WHERE id = ? AND ended_at IS NULL`,
      )
      .get(this.current.id)
    if (!row) throw new ApiError('CONFLICT', 'Session changed')
    return { revision: row.revision, values: JSON.parse(row.overrides) }
  }

  /** Replace the session layer after settings validation. */
  writeSessionOverrides(
    sessionId: string,
    revision: string,
    values: Record<string, unknown>,
  ): void {
    if (sessionId !== this.current.id)
      throw new ApiError('CONFLICT', 'Session changed')
    const result = this.db.run(
      `UPDATE project_sessions SET overrides = ?, revision = revision + 1
       WHERE id = ? AND ended_at IS NULL AND CAST(revision AS TEXT) = ?`,
      [JSON.stringify(values), sessionId, revision],
    )
    if (!result.changes)
      throw new ApiError('CONFLICT', 'Session or settings changed')
  }

  endSession(sessionId: string): void {
    if (sessionId !== this.current.id)
      throw new ApiError('CONFLICT', 'Session changed')
    this.db
      .transaction(() => {
        const result = this.db.run(
          `UPDATE project_sessions SET ended_at = ?, overrides = '{}', event_revision = event_revision + 1
         WHERE id = ? AND ended_at IS NULL`,
          [new Date().toISOString(), sessionId],
        )
        if (!result.changes) throw new ApiError('CONFLICT', 'Session changed')
      })
      .immediate()
  }

  close(): void {
    this.db.close()
  }
}
