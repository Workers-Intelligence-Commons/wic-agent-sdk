# WIC Agent SDK architecture

WIC Agent SDK is the harness that runs AI agents, with the default implementations around it. Applications build on it to let people talk to agents from any client, on any machine they own, with tools, skills and MCP servers shared between all of them. This document is the target architecture of the SDK. The applications are designed apart, and Wica is the first of them.

## Who it serves

The SDK serves applications, and through them a heavy user and a casual one. The same application serves both, and each consumes only the resources they use.

The heavy user has several servers and several MCP servers, which they configure once for all their machines. They open either a desktop application, which is both an interface and an environment the agents run on, or a browser that reaches every environment online. They keep permanent agents with timers and notifications, for example one per project, one for personal paperwork and one that maintains a codebase. They give an agent an instruction and discuss it with the agent. The agent then delegates to a sub-agent, which works in an environment where it finds the code, writes it and commits it. The agents reach the user's Notion through an MCP server connected at the hub. Everything is encrypted.

The casual user has a website, connects two or three MCP servers and talks to a single agent, without delegation, for example to get a summary of their last email.

Clients come in several kinds: a browser, a desktop application built on Electron, a command line, and an editor through ACP. They share one logic.

An application built on the SDK can be self-hosted without any external service. Adapters for external services exist for whoever wants them. The first public release of Wica runs on Cloudflare and uses what Cloudflare offers, so the SDK runs on Cloudflare Workers.

## Two subjects

The harness does the agent work, and the applications decide everything else. The harness calls the model, presents the tools, parses and validates the arguments of each call, routes each call to where it runs, and handles skills, MCP, compaction and several model providers. The applications decide how conversations are stored, when they run and who talks to them.

This repository holds the harness and its default implementations. The applications live in their own repositories and depend on the published SDK.

## The harness

### One modular package

The harness is one package, with one entry point per part, so that code which does not import a part does not load it. It holds the decision logic, `send` and `replay`, the permissions with a default implementation built from rules, MCP, skills and the engine of the script mode. Launching a local MCP server over stdio depends on Node, so it has its own entry point. Its decision logic is pure TypeScript, while every side effect goes through a port whose adapter is written with Effect. An adapter written by someone else can still be a plain `async` function, and the harness wraps it itself, for example with `Effect.tryPromise`.

The harness offers two entry points that do the same thing. One is written with Effect. The other uses promises and async iterables, and returns failures as tagged values instead of throwing them, for example `{ _tag: 'ModelFailed', … }`. Tests and checks keep the two aligned.

The decision logic uses no Effect. Each port is an Effect service with a closed set of tagged failures. When a promise-based adapter throws something unexpected, the wrapper turns it into one generic tagged failure, the adapter crashed, which keeps the cause.

The harness is built on Effect 4. Its public API exposes no module that Effect marks as unstable, because those can break in a minor release.

### Contract

An application creates the harness once, then sends it inputs.

```
const harness = createHarness({
  model,         // port: streams a response, states its context size and reasoning levels
  tools,         // a fixed list, tools added later through search and call, or functions of a script
  skills,
  instructions,
  permissions,   // port: allow, deny with a reason, or pending
  limits,        // budgets: model calls, result size
  journal,       // port: the items of a conversation
  script,        // what the script mode needs, for an application that uses it
})

harness.send(conversationId, input, { stop })  →  a stream of events, then a final state
```

The inputs form a closed list:

- a message from the person;
- context injected by the application, as system or as user, with its trust level. Context may also be written without starting a turn: it then reaches the model with the next call;
- a message from another agent;
- the outcome of an earlier tool call: its result, the decision on its pending permission, or the answer to a question its tool asked;
- an interruption. It fails the calls that still wait, for a permission or an awaited outcome, and leaves running background calls running: their outcomes may still arrive, and the application cancels them if it wants;
- a request to resume unfinished work, after a wake-up, after a turn that ran out of budget or after a failed model call. A resume starts no new work: to have an agent act on a wake-up, the application sends context;
- a timeout, sent at or after the time of a deadline, which fails the calls that waited too long.

The application can stop a call to `send` while it runs, through a signal it gives with the input. The work in progress ends. A model response that was streaming is written as far as it had streamed, marked as stopped, without its tool calls, so none of them runs. The model receives it in later requests as a reply that was stopped. The calls that wait then fail as on an interruption, and the call ends with its final state.

Every input carries the current time. A message, context or a message from another agent may also carry an idempotency key: given again under the same key, whatever its time, it is written once, so that a sender that retries delivers it once.

The output is a stream of the items written and the text as it streams. It ends with a final state that says what the harness waits for:

- nothing, the task is done;
- the outcome of given tool calls, a decision on their permission or an answer to their question;
- a call back, because the work is not finished;
- a deadline, after which the application sends a timeout input;
- a decision from the application, because the last response of the turn and its results alone exceed the model's context (context exceeded).

The application reads the final state and decides what happens next, for example a wake-up, a notification or nothing.

The harness holds nothing in memory between two calls to `send`, because a tool call or a permission can wait for hours and a Cloudflare Worker keeps nothing between two requests. Each call therefore rebuilds the state from the journal, does its work, writes and ends.

### Deterministic and replayable

The state of a conversation is a pure function of its journal. Replaying the journal gives the same state, without calling the model or any tool again, because their results are in the journal. The harness exposes this function, `replay(journal) → state`, for introspection and to check that storage holds everything.

The harness never reads the clock. Instead, time enters with each input, and a deadline leaves in the final state. Identifiers are computed from content.

A model is not guaranteed to give the same answer twice. So determinism covers the state rebuilt from the journal, not a new model call.

This design is event sourcing, and the closest prior work is durable execution, as in Temporal, Restate and DBOS. In their terms, a model call and a tool run are activities whose results are recorded.

### Concurrency

The journal accepts a write only if the item the write names as the last one is still the last one. When someone else wrote in between, the write fails with a conflict, and the turn that lost stops without writing. The journal port therefore needs three or four operations. An application can also guarantee that one turn runs at a time, which a Durable Object does by itself.

### Tools

Every tool call is asynchronous, and it ends in one of two ways. An awaited call returns its result, and the agent waits for it however long it takes. A background call returns a receipt at once, the agent goes on with its turn, and the outcome arrives later as an input appended to the conversation. A tool definition declares which ways the tool supports, and when it supports both, the model chooses at each call. The application writes the tool definitions, so it decides what the model can choose.

When an awaited call lasts longer than a call to `send`, the harness writes its state and ends, and the outcome resumes it as an input. That is how the harness stays without memory, and it changes nothing in how a call is reasoned about.

A tool run happens at least once. The harness writes the outcome of a call after its tool returns, so when that write fails, for example on a journal conflict or a Worker stopped in the middle, a later `send` runs the call again under the same call identifier. The call identifier is the idempotency key: a tool whose effect must not happen twice recognizes a call identifier it already ran and returns what it returned then.

A tool on a remote environment, a tool that an editor runs through ACP, a question to the person and a delegation to a sub-agent are all tool calls whose outcome arrives as an input, so the harness treats them the same way. The harness draws no line between tools that run on a server and tools that run on a client, and no tool talks to the person through a channel of its own.

A tool may need an answer before it can finish, as when an MCP server asks the person a question while its tool runs (MCP elicitation). The run then returns the question instead of a result. The harness writes it into the journal, and the call waits, like a call whose permission is pending, under the same wait limit. The application brings the question to whoever answers, and the answer arrives as an input. The harness writes it and runs the call again with the question and its answer, without checking its permission again. The question holds what the tool chooses, and a state that the tool alone reads back.

The `./mcp` entry point asks this way when the application allows it. A server of the MCP revision 2026-07-28 asks by answering the call with `input_required`, and the entry point sends the answer on a new call, with the state the server gave, so the answer reaches the server over any connection, even after the process that held the first one ended. An older server asks through a request on the open connection while its call still runs, so its answer reaches it only while the application keeps that connection open; otherwise the call fails, and the model sees that failure as its result.

A call that waits has a deadline. The wait limit, which the application sets, applies to a call waiting for a permission decision and to an awaited call waiting for its outcome. A background call that is running has its own deadline, which its tool declares, or none. Past its deadline, a call fails, and the model sees that failure as its outcome.

A tool carries annotations, such as destructive or open world, which the permissions port reads. A tool also carries free metadata, for example where it comes from (plain, MCP, delegation). The application sets that metadata, and the harness carries it without reading it.

A conversation offers tools in three modes, which the application chooses when it creates the conversation. In the first mode, the application declares a fixed tool list, and that list is immutable for the life of the conversation. In the second mode, tools can be added later, by the application or by the model according to the context. The harness then presents two fixed tools, one that searches for a tool and returns its description, and one that calls a tool by name with its arguments. In the third mode, every tool is a function that a script calls, as the section Tools as functions of a script says. The tool list sent to the model stays the same in every mode, so the prompt cache holds with every provider.

When the tools come from several sources, such as the application, MCP servers and skills, a source that cannot be listed is left out in the open and script modes, and the harness reports it as a port failure while the others are presented. In the fixed mode, the list read when the conversation opens is kept for its whole life, so a source that cannot be listed then fails the opening: nothing is written, and the next input tries again.

In the open mode, the harness lists the tools once the model has answered, to check the input of each call and to know whether its tool runs awaited or in the background. When that listing fails, the response is still written, and both are settled before the permission of the call is asked. A call that does not fit then gets its error without a permission being asked, and the journal keeps the way of the tool with the permission.

Some providers can load tools on demand natively, for example Anthropic with `defer_loading` and its tool search tool. Using that mechanism lives only in the adapter of that provider, which translates the two fixed tools into it. The harness knows at most one boolean about it.

### Tools as functions of a script

In the script mode, the model sees two tools and nothing else. `list_functions` lists the functions the conversation has, and `run_script` runs a JavaScript script that calls them. A script can call many functions, keep what matters of their results and return only that, so the intermediate results do not fill the model's context. The mode suits a conversation with many tools. The fixed mode is the default.

The application gives the same tool definitions as in the other modes. Every tool, those of MCP servers and skills included, is a function described from its definition. In the private mode, `say` is a function too.

`list_functions` returns every function in short form, narrows the list by words, and gives the whole definition of the functions it is asked for by name. What it returns is a tool result, so the list can change without changing what was already sent.

Each function a script calls is a tool call of its own. The harness writes it into the journal with its own identifier and the call of the script it belongs to. Its input is checked against its tool's schema as the tool is at that moment, and it goes through the permissions port, it can wait for a decision, ask a question or get its outcome as an input, like any other call. The check of an input runs in the application, so its time is bounded by the size of what the script sends, and an input too long to be checked is refused. Only the data that a costly rule of the schema reads counts for that, so valid data is not refused for what lies beside it. Only a pattern that the author of a tool wrote, and that takes far longer than the length of what it reads, can still last. The permissions port decides on the tool that is called. `list_functions` and `run_script` have no effect of their own, so they do not go through it. The model sees only the result of the script. When a script fails or is interrupted, that result names the calls that may have taken effect, because their effects remain. An awaited call and a background call look the same to a script, which waits for the outcome of both. The script itself runs awaited or in the background, as the model chooses, like a call of any tool that allows both. In the background, the model gets a receipt at once and goes on, even while a function of the script waits for a permission, and what the script returns arrives later as an outcome. An interruption leaves such a script alone when it only waits for calls that already run.

A script that waits for its calls stops running. The harness then keeps nothing but the journal, which holds the script, its calls in the order it made them and their results in the order it received them. That is enough to continue the script: it runs again from its start, each call it made before gets its recorded result instead of being made again, and it goes on from there. This gives the same script state only if the script finds the same world, so its clock gives the time of the script's call and then that of each result it receives, and its random numbers are derived from the identifiers of the conversation and the call. They are therefore predictable. A script that makes another call than the recorded one stops, and the model is told.

The journal also holds that a run of the script begins, before it begins. A run that has a beginning and no end was cut short: the platform stopped it for its processor time, the program ended, or another input took over. An input that brings nothing, such as one delivered twice, does not take over: the harness answers with a deadline, and the script is cut short only if a timeout comes after it. The harness does not run the script again, because what stopped it could stop it each time and leave the conversation without an answer. The script ends as failed, with the calls it had made, and the model goes on. A script that waits is not in this case, since its run ended when it began to wait.

Running again from the start costs time, so an engine can also give an image of the waiting script, from which it continues directly. An application that wants this gives a place to keep images. The journal holds the hash of the image, so an image that was changed, lost or replaced by an older one is not used, and the script runs again from its start. An image made by another version of the engine is not used either. The images can therefore be lost at any time without harm.

### Script engine

The engine is an inner part of the script mode: the SDK does not offer it on its own, and a script runs only as a call of a conversation. It has its own entry points in the harness, one for each place it can run, so an application that does not use the script mode does not load it.

A script is untrusted: a model wrote it, perhaps under the influence of what it read. The engine gives it the JavaScript language and the functions, and nothing else: no network, no files, no modules, no timers and no access to the program that runs it. Everything that goes in and comes out is JSON.

The engine limits the time a script computes, its memory, the number of its calls, the size of their inputs and results, and the size of what it returns. Passing a limit ends the script with a reason that the model can act on, and an error says at which line of the script it happened when the engine knows it.

The engine is QuickJS compiled to WebAssembly. It runs on every platform the SDK runs on, and its state is one block of memory, which is what makes an image possible.

The engine runs in the application's own isolate, which is the only way on Cloudflare Workers and in a browser, or in a process of its own, for one run, without the application's environment. That process is killed when the time is over. If the application itself dies, the process still ends by itself shortly after its limit.

An ordinary script never fails because of this protection, and that comes before holding a hostile one. The suite of the engine holds a set of ordinary scripts, which read, sort, group and search large answers, and all of them pass at the default limits in every place.

Where the engine has a process of its own, killing that process is the limit, and nothing else slows or refuses what a script does. In an isolate, nothing outside the engine can end the script alone. The engine looks at the limit on time between the steps of a script, and a call of a function of the language, such as a search in a text or a sort, is one step for it, however much it reads. So there a script pays for such a call, at a price near its measured cost and for what it reads or returns, and a script that cannot pay ends. A long search is done in steps.

The language is the same in every place, so that a script gives the same result in all of them. Three things are left out of it: big numbers, code made from a text, and memory shared between threads. With the first two, a few characters could compute for a long time in one step.

In an isolate, some things stay without a limit of the engine. The first is what operators do on large data, such as the comparison or the copy of long texts and arrays, because an operator cannot be made to pay. The second is some functions of the language that do not pay when they get large data, for example `Math.abs`, `isNaN` or `Object.is` with a long text, `has` of a map with a long text, `apply` with a large array, and a pattern with a back-reference. With a clock, the engine looks at it every few steps, so a loop of either ends soon after the limit, and only a source that holds many of them one after the other lasts for as long as it is written. Without a clock, such a loop can compute for minutes: on Cloudflare Workers, the clock stands still while a program computes, so the engine counts steps instead of time. The third is a step already begun, which nothing interrupts. Only the platform's limit on processor time ends these, together with the request they belong to, so an application on Workers sets that limit.

### Free text and `say`

A conversation sets what the assistant's free text is. In the direct mode, free text is shown to the person. In the private mode, free text is a private thought, and only what the agent passes to the `say` tool reaches the person. The private mode serves autonomous agents, which think in free text and speak only when they decide to. The harness provides `say` itself, and only to conversations in the private mode. A call to `say` does not go through the permissions port: what it says is already in the journal, and the application decides what reaches the person. In the private mode, a fixed tool list may not hold a tool of its own named `say`, and the conversation is refused when it opens.

### Metadata

Every item carries free metadata in `meta`. It belongs to the application. It is never sent to the model, and the harness neither reads nor writes it. The harness keeps its own state in typed fields instead.

### Prompt cache

Outside compaction, what was already sent to a provider never changes, because the harness only appends. For the length of a conversation:

- the instructions and the tool list stay the same, because they open every request;
- injected context goes at the end, as a message, never into the instructions;
- the instructions hold no date;
- opaque reasoning data from a provider goes back to it unchanged;
- metadata can change at any time, because it is never sent.

Compaction is the only deliberate break of the cache, so the harness compacts rarely and in large ranges.

A test checks this rule: in every conversation, request n + 1 starts with request n, except right after a compaction.

### Model responses

A model adapter streams a response and reports the tokens the provider counted for it: input, output, cache read and cache write. Every adapter reports them, and the harness writes them into the journal with the response, so an application reads what a conversation cost from its journal alone.

A model failure is structured. It carries the provider's status and error code when the provider gives them, and says whether the same request may succeed later, so the application tells a rate limit from a bad request without reading a message. The journal keeps that structure with the failed call, so a replay tells them apart too. A response that the provider cut short, at its output token limit or by a content filter, is a failure of its own and never a normal end. None of its parts reaches the harness, so a truncated tool call never runs.

### Compaction and context size

The harness knows the context size of the model it calls, from the model port, and compacts before the request exceeds it. It summarizes what came before the input that opened the current turn. When the turn itself grows past the limit through its calls, the earlier steps of the turn are summarized too, and only the last response stays whole, with its results. The turn ends with the context exceeded final state only when that last response and its results alone exceed the context, and the application decides what follows, for example an interruption or a larger model. Compaction changes what is sent to the model but never deletes from the journal. An agent can therefore look back at what came before a compaction, through a tool the application provides that reads the journal.

### Authentication

The harness and its adapters never sign in: credentials come from the application. An adapter that reaches the network, a model adapter or an MCP connection, receives a `fetch` function from the application. That function adds the key, refreshes and replays an OAuth token, signs the request, or uses a client certificate.

The multi-provider model adapter receives more than a `fetch`, because its description of each provider says where the credential goes, such as a header of its own. So the application gives that adapter a function that returns the provider's credential at the moment of each call. That credential is a key or a token, with the headers the provider asks for besides. The adapter puts the credential where the provider's API expects it. The credential never goes through the harness core.

Signing in, refreshing, redirections and consent belong to the application, whatever the method. The application registers its own clients with the providers whose sign-in it offers, runs those sign-ins, keeps the credentials they return and refreshes them. No package of the SDK signs in, refreshes or stores a credential.

### Model providers

The multi-provider adapter reaches the providers it describes through four model APIs, each written once: Chat Completions, Responses (which covers Open Responses), Anthropic Messages and Gemini. Each implementation turns the journal into the API's request, and turns the streamed answer back into the items, the text, the tool calls, the reasoning and the token counts the harness writes. A bug fixed in one implementation is fixed for every provider that speaks that API.

A provider is a description in data, which the adapter holds or the application gives, for example for a model server that a person runs: its base address, the API each of its models speaks, where its credential goes, the headers it adds, the differences it has from the API it speaks, and where its list of models is. A provider that needs more than data adds a small function, which reads the context of the call. The application gives that context with each call, for example the identifier of the conversation, which a provider can ask for in a session header.

The adapter also checks a credential with one light call, and lists the models a credential reaches, so an application can refuse a wrong key at once and show the models a person may pick.

The adapter holds only the ways of reaching a provider that a provider's terms open to every application, or to every application of a kind the terms name, such as open-source applications that run where their user is, or coding agents. Each provider's description cites the page of the terms that allows its way, and the date that page was read. A way open only to a kind of application carries that condition, and stays off until the application turns it on, declaring that it meets the condition. A way that a provider approved for some applications by name stays out of the SDK, and the application that holds the approval describes it itself. The SDK does no work for a use that breaks a provider's terms.

### Permissions

Every tool call goes through the permissions port before it runs, except those of the harness's own `say`, `list_functions` and `run_script`. The port answers allow, deny with a reason, or pending. A denial goes back to the model as the result of the call, with its reason. A pending permission follows the way of its call. An awaited call waits for the decision. A background call returns a receipt that says the call waits for permission, and the decision arrives later as an input. The harness does not know who decides: the person, a rule, or the parent agent. It records where the decision came from.

The port decides from the call and its context: the tool, its annotations, its metadata, its input, the conversation that calls it and the trust of what triggered the turn. The trust of a turn is that of the input that started it: a message from the person counts as the owner's, context and a message from another agent bring their own, and the outcome of a call brings the trust of whoever produced it when it names one. The decision logic knows no rule. The harness's `./permissions` entry point provides a default implementation built from rules, and an application can replace it.

The harness has no notion of a conversation being running or stopped. A conversation exists for the harness only during a call to `send`. Whether a conversation is active or stopped is the application's state.

### Protocols

The harness and its adapters support the protocols built around agents in recent years. Each one covers one boundary.

| Boundary           | Protocols                                                               |
| ------------------ | ----------------------------------------------------------------------- |
| Harness and tools  | MCP, with OAuth 2.1 and dynamic client registration for its credentials |
| Harness and models | Open Responses, and each provider's API                                 |
| Clients and agents | ACP for editors, AG-UI for web interfaces                               |
| Agents and agents  | A2A                                                                     |
| Instructions       | Agent Skills, AGENTS.md                                                 |

### MCP extensions

An extension of MCP adds to the protocol something that a server and an application both have to support, for example MCP Apps, through which a server gives a page to show with one of its tools. The SDK aims to support every official extension, so that an application does not speak the protocol of an extension itself. The extensions that add a way to sign in to a server are the exception, because signing in belongs to the application, whatever the method, as the section Authentication says.

Some of what an extension asks needs a screen, the person, a store or a clock, which belong to the application. The SDK hands that part over as typed values and takes the answer the same way. It announces an extension to a server only when the application says that it does its part.

For MCP Apps, the SDK reads the page from the server and checks the addresses it declares. It keeps the data that a tool result holds for the page beside the parts the model reads, and the model never receives it. The SDK hides from the model the tools that a server offers to its pages only. A page can call only the tools of the server connection it came from, and the SDK refuses it those that the server does not offer to pages.

The SDK also reads and writes the messages exchanged with the page, over the channel that the application gives it. The application draws the page, isolates it, and decides whether a call that the page asks for may run.

## Packages

The packages sit on tiers. A package of a lower tier never depends on one of a higher tier.

The SDK is published under the Apache-2.0 license.

| Package                     | Role                                                                                                                             |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Harness**                 |                                                                                                                                  |
| `harness`                   | The agent work: decision, `send`, `replay`, permissions, MCP, skills, `say`.                                                     |
| `multi-provider`            | Model adapter for the providers it describes as data, through Chat Completions, Responses, Anthropic Messages and Gemini.        |
| `question-tools`            | The `ask_user` tool, which asks the person a question.                                                                           |
| `testing`                   | Fake models, fake tools, and conformance tests for every port. It uses only the public API of `harness`.                         |
| **Default implementations** |                                                                                                                                  |
| `lineage`                   | The supervision tree: tools to create, stop, message and ask a conversation, its permission rules and its budget.                |
| `acp`                       | Exposes any source of sessions, a harness in the same process or a remote hub's client, as an ACP agent that an editor launches. |

The SDK ships no tool that acts on a machine, such as files or a terminal. The process in which the engine of the script mode can run only isolates it, and gives a script no way to act. A harness built with the SDK acts on the world only through the tools the application gives it.

### ACP

The `acp` package ships no tool either. The application names which of its own tools the editor carries out, and `acp` routes their calls to the editor's file and terminal methods: for the length of a session, the editor is one more machine the application's tools act on. `acp` reaches the conversations through a small interface, which sends an input and rebuilds a conversation's state, so a harness in the same process and a client of a remote hub both fit behind it. It tells the model the editor's working folder through context that waits for the next model call.

### Lineage

Lineage is not part of the harness. The `lineage` package provides it, as a default implementation that applications can use. It relates conversations as a supervision tree, where a parent can stop its children and stopping a parent stops its whole subtree. Conversations in a tree can send each other messages and ask each other questions.

The package works through tools and permissions only. Creating a child, stopping a conversation, sending it a message and asking it a question are tools, and a question or a delegation can run as an awaited or a background call, like any other tool. A child's identifier comes from its parent and the call that created it, so the parent can reach a child created in the background at once, by that call's identifier. Its permission rules decide who may call them on whom, for example that a conversation cannot stop its sibling or its parent, because the application knows which conversation is a child of which. A message from another agent enters the target conversation as an input whose origin is that agent, with the trust given to it. The package keeps a budget per tree, and its rules deny messages between agents once the budget is spent, so that agents that answer each other cannot loop without end. Each call that sends spends under its own key, so a call that runs again is charged exactly once. An application may also set a maximum depth of the tree, below which no conversation creates children; there is none by default.

## Open questions

- What Effect 4 costs in bundle size on Workers, to be measured on a real build.
