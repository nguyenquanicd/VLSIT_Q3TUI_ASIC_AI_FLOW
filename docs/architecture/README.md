# Q3 Studio architecture guide

The [product specification](../../SPEC.md) defines observable behavior. This guide records
the engineering decisions for delivering it. It describes the target system. A module,
command or check described here may still need implementation.

| Decision | Start here |
| --- | --- |
| 01. Application lifecycle | [Project server and clients](architecture.md#project-lifecycle) |
| 02. Technology stack | [Runtime, libraries and packaging](technology-stack.md) |
| 03. Repository structure | [Module ownership](architecture.md#module-ownership) |
| 04. Client communication | [API conventions](api.md) and [HTTP, SSE and reconnect](client-server.md) |
| 05. Persistence | [Durable state and recovery](persistence.md) |
| 06. Workflow engine | [Scheduling and execution](workflow-engine.md) |
| 07. Tool runtime | [Process supervision and logs](tool-runtime.md) |
| 08. AI integration | [OpenCode and Q3 responsibilities](ai-integration.md) |
| 09. Terminal interface | [Feature ownership and state](tui.md) |
| 10. Testing and acceptance | [Verification and review](../guidelines/testing.md) |
| 11. Development conventions | [Code and delivery rules](../guidelines/conventions.md) |

## Delivery order

See [backend design](backend/README.md) for subsystem details.
The [backend plan](../planning/active/backend-delivery.md) tracks implementation of the reviewed client API.
Keep the existing TUI and fixtures available for comparison. Verify real operations
through the same client contract before switching the corresponding screen.
Record contract corrections with evidence and review product changes with the owner.

Linux and WSL 2 come first in implementation and verification. The
[platform commitment](../../spec/scope.md#supported-platforms-and-prerequisites)
also covers native Windows and macOS. Track platform results separately.
