# WIC Agent SDK

WIC Agent SDK runs AI agents inside any application. Its harness calls the model, presents the tools, checks each tool call against the permissions and records everything in a journal the application stores. It keeps nothing in memory between two calls, so it runs as well in a Cloudflare Worker or a browser as on a server. The application decides where conversations are stored, when they run and who talks to them.

## Packages

All packages are published under the `@workers-intelligence-commons` scope.

| Package          | What it does                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `harness`        | The agent work: `send`, `replay`, permissions, MCP, skills, and the codecs to provider formats.                                       |
| `model-pi`       | Model adapter for hosted providers, on the pi-ai library.                                                                             |
| `model-compat`   | Model adapter for Open Responses services.                                                                                            |
| `question-tools` | The `ask_user` tool, which asks the person a question.                                                                                |
| `testing`        | Fake models, fake tools, and conformance tests for every port.                                                                        |
| `lineage`        | A supervision tree of conversations: tools to create, stop, message and ask a conversation, with its permission rules and its budget. |
| `acp`            | Exposes a harness, in the same process or behind a remote hub, as an ACP agent that an editor launches.                               |

The design is in [specs/architecture.md](specs/architecture.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
