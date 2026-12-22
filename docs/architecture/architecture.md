# Application architecture

Ship one `q3studio` executable. The CLI handles project discovery and dispatches the
requested mode. A TUI and its project server run in separate processes so a terminal
can close while a long tool or model call continues.

## Project lifecycle

1. Resolve the project using [workspace discovery](../../spec/workspace.md#discovery-and-initialization).
   Connect to its local server or start it automatically. Concurrent opens of the same
   resolved project must converge on one server before either can schedule work.
2. The server opens durable state, reconciles interrupted work and assigns access under
   the [client ownership rules](../../spec/application.md#local-clients-and-execution-ownership).
   The first client manages the project. Additional clients observe it read-only.
3. On disconnect, release the client's access. The next client opening the project can
   acquire management. Existing observers stay read-only. Detaching does not end the
   project session or cancel execution.
4. With no clients, continue running tools, model calls and eligible follow-up work.
   If remaining work needs only human input, persist the wait and allow idle shutdown.
   Keep the server alive for outstanding work that must resume automatically.
5. On idle shutdown, flush state and close resources. Reopening restores the session.
   Only the explicit End Session operation clears session overrides and closes its
   cost interval. Follow the [session close sequence](api.md#projects-and-sessions)
   to pause confirmed work and notify all attached clients before disconnecting.
   The idle timeout remains an implementation choice.

## Module ownership

Use one package, one dependency lockfile and one release build.

| Path | Responsibility |
| --- | --- |
| `src/cli/` | Parse commands, launch the client or server and report startup failures. |
| `src/api/` | Shared contracts, runtime validation and the client interface. |
| `src/server/application/` | Authorize operations and assemble project views. |
| `src/server/engine/` | Schedule work, enforce execution rules and recover interrupted runs. |
| `src/server/definitions/` | Parse, validate and resolve workflow definitions. |
| `src/server/workspace/` | Manage project files, sites, configuration, Git and worktrees. |
| `src/server/runtime/` | Run tools, trusted extensions and model requests. |
| `src/server/assistant/` | Manage conversations, context and delegated operations. |
| `src/server/persistence/` | Store records, migrations, transactions and checkpoints. |
| `src/tui/` | Compose terminal screens and manage interaction state. |
| `src/sdk/` | Publish the contract available to step extensions. |

Clients use the API for project operations. The CLI can launch the server entry point.
Keep API contracts independent of server modules, storage types and UI types. The
server has no TUI dependency. The SDK exposes only supported extension capabilities.
Create directories as their responsibilities are implemented.
