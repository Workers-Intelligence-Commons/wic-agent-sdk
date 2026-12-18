# Working in WIC Agent SDK

WIC Agent SDK is the agent harness and its default implementations, published for any application to build on. Wica is the first such application, and it lives in another repository. Anything only one application needs stays out: when a feature seems to need a session, a client, a transport, a timer or a stored conversation, it belongs to the application, and the SDK offers at most a port or a tool definition for it.

`specs/architecture.md` is the source of truth for the design. When the code and the spec disagree, the spec wins. A change that would contradict the spec goes to the owner first, and the spec changes before the code.

## Commands

- `bun install`, `bun run <script>`, `bun test`. Bun is the only tool: no npm, vite, vitest, eslint or prettier, by the owner's choice.
- `bun run ready` runs `typecheck`, `lint` (oxlint), `fmt:check` (oxfmt), `test` and `boundaries`, and fails if any of them fails. Run it before saying a change is done.
- `bun run fmt` formats the files in place.

## Rules for every package

Each rule holds for all code under `packages/`, tests aside, unless it says otherwise.

- Code outside a file named `node.ts` uses only web-standard APIs, because the SDK runs on Cloudflare Workers and in browsers. `boundaries` refuses Node built-ins there, and the root `tsconfig.json` gives those files only the web globals. What needs Node goes behind a `node` entry point of its package.
- The harness never reads the clock and never draws randomness: time arrives with each input, and identifiers are computed from content. This is what makes `replay(journal)` give the same state every time. `lint` refuses `Date.now`, `performance.now`, `Math.random`, `crypto.randomUUID` and `crypto.getRandomValues` outside `node.ts`. It cannot see `new Date()` without an argument, so search what you wrote for `Date`: outside tests, each hit must be a value that came in with an input.
- The harness holds nothing in memory between two calls to `send`, because a tool call or a permission can wait for hours and a Worker keeps nothing between requests. Test: if a module-level or instance-level value outlives one `send` and changes what the next `send` does, it breaks the rule.
- The SDK has no notion of client, session, transport, environment, the person as a channel, or a conversation that is running or stopped. Those belong to the applications.
- Outside compaction, what was sent to a model provider never changes: the harness only appends, so the provider's prompt cache holds.
- The SDK ships no tool that acts on a machine (files, terminal, shell). An application gives the harness the tools it acts through.
- Authentication never happens in the SDK. An adapter that reaches the network receives a `fetch` function from the application, which adds the credentials. The one exception is `multi-provider`, which receives a function that returns a provider's credential at each call and puts it where that provider's API expects it; the credential never reaches the harness. No package signs in, refreshes or stores a credential.
- Effect 4 is the effect system. The pure decision logic uses no Effect. Every port is an Effect service with a closed set of tagged failures. The harness offers an Effect entry point and a promise entry point, and the promise one returns failures as tagged values instead of throwing. The public API exposes no module that Effect marks unstable, because those can break in a minor release: `boundaries` lets package sources import only the root `effect` module.
- TypeScript is strict. Each package exports its `.ts` sources directly; there is no build step.
- Code and comments are in English. A comment says what the code cannot show, and never how the code came to be.

## Package tiers

`harness` depends on no other package of the repository. `multi-provider`, `question-tools` and `testing` depend only on `harness`. `lineage` and `acp` depend only on `harness` and `question-tools`. `boundaries` enforces this, along with the absence of cycles.

The tiers keep `harness` usable alone: an application that wants only the harness loads nothing else, and an adapter or default implementation can be replaced without touching it. `testing` uses only the public API of `harness`, so the conformance tests check what an outside port author sees.

Inside `harness`, each part has its own entry point (for example `./mcp`, `./skills`, `./permissions`) so that code which does not import a part does not load it. Keep a part reachable only through its entry point.
