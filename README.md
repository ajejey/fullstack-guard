# fullstack-guard: show your AI coding tool how your whole TypeScript app connects

[![Tests](https://github.com/ajejey/fullstack-guard/actions/workflows/test.yml/badge.svg)](https://github.com/ajejey/fullstack-guard/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An [MCP](https://modelcontextprotocol.io) server for Claude Code, Codex, GitHub Copilot, Grok Build (formerly Cursor) and any other AI tool that speaks MCP. It follows a TypeScript app from the button in a React component, through the request and the API route, to the database model, and back. Your AI asks one question and gets the code, the path through the layers, and everything a change would affect, instead of opening twenty files to work it out.

It runs on your computer. There is no account, no telemetry, no AI model inside, and it makes no network calls.

## What an answer looks like

> **explore:** `PATCH /api/orders/:id`

```text
HOW IT CONNECTS
  OrdersPage  app/orders/page.tsx:3
    -> renders <OrderList> on line 4  [components/OrderList.tsx:6]
    -> hands over OrderList > finish on line 22  [components/OrderList.tsx:13]
    -> requests PATCH /api/orders/:id on line 14  [app/api/orders/[id]/route.ts:4]
    -> writes Order.findByIdAndUpdate() on line 7  [lib/models/Order.ts:31]

THE CODE
  PATCH /api/orders/:id  app/api/orders/[id]/route.ts:4-9
  4  export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  ...

WHAT DEPENDS ON PATCH /api/orders/:id  (app/api/orders/[id]/route.ts:4)
  Directly, 1 place in 1 file:
    components/OrderList.tsx: OrderList > finish line 14, requests it
  Reached from 1 page or route: /orders
  No test mentions it.
```

> **explore:** `OrderItem.sizeId`

```text
FIELD OrderItem.sizeId
  Schema: String  (lib/models/Order.ts)
  Types: IOrderItem (lib/models/Order.ts), OrderItem (types/index.ts)
  Read or written on 3 lines in 3 files (1 certain, 2 likely, marked ~):
    components/OrderList.tsx: 17  in OrderList
    lib/models/Order.ts: ~20 (set)
    lib/validation.ts: ~4 (set)
```

Line 17 there is `orders.flatMap((o) => o.items.map((line) => line.sizeId))`. A text search for `OrderItem` doesn't find it.

Both answers are real output for the small app in [`test/fixtures/shop`](test/fixtures/shop).

## Install

You need [Node.js](https://nodejs.org) 22.13 or newer. Nothing is compiled during the install.

### In a project (recommended)

```bash
npm install -D github:ajejey/fullstack-guard
npx fullstack-guard init
```

`init` adds the server to `.mcp.json`, three hooks to `.claude/settings.json`, a short section to `CLAUDE.md` or `AGENTS.md`, and the index folder to `.gitignore`. It only adds, it skips any file it can't read safely, and none of it contains a path from your computer, so you can commit it for your team. Restart your AI tool afterwards.

### As a Claude Code plugin

```text
/plugin marketplace add ajejey/fullstack-guard
/plugin install fullstack-guard@fullstack-guard
```

### In Codex, GitHub Copilot, Grok Build and others

| Tool | Where the server goes |
| --- | --- |
| Codex | Run `codex mcp add fullstack-guard --env PROJECT_ROOT=/full/path/to/your/project -- npx -y github:ajejey/fullstack-guard` |
| GitHub Copilot in VS Code | The JSON below, in `.mcp.json` at the top of your project |
| Grok Build (formerly Cursor) | The JSON below, in `.cursor/mcp.json`; it kept that name |
| Any other tool | The JSON below, in its MCP settings |

```json
{
  "mcpServers": {
    "fullstack-guard": {
      "command": "npx",
      "args": ["-y", "github:ajejey/fullstack-guard"],
      "env": { "PROJECT_ROOT": "/full/path/to/your/project" }
    }
  }
}
```

The first run downloads and builds the package, which takes about 25 seconds, and some tools stop waiting before that. Run `npx -y github:ajejey/fullstack-guard --version` once first and it is ready.

These places come from each tool's own documentation. Day to day, fullstack-guard has been used in Claude Code only, so reports from the others are welcome.

## What it reads

| Layer | Read | Not yet |
| --- | --- | --- |
| Database | Mongoose, Prisma schema models and fields | Prisma client calls/relations, Drizzle, TypeORM |
| API | Next.js App Router routes, Express | Next.js Pages API routes, Fastify, Hono, NestJS, tRPC |
| Frontend | React | Vue, Svelte, Angular |
| Validation | Zod | Joi, Yup, Valibot |
| Code | TypeScript and JavaScript | other languages |

Prisma support reads declared model names, field types, optionality and list fields from `.prisma` files in source folders, at the root or under `prisma/`. It does not resolve relations, trace client calls, infer defaults, read enum members or validate schemas. Model names must be unique across the indexed project.

With something from the right-hand column, you still get functions, components, callers and types. You don't get the models, fields or routes of that layer. [Adding one](CONTRIBUTING.md#adding-a-framework-or-database) is the most useful contribution you can make.

## The tools

Most of the time an AI needs only the first one.

| Ask | Tool |
| --- | --- |
| How does this work, who uses it, what does a change affect? Takes a question, a function, a component, a file, a route or a `Model.field`. | `explore` |
| Which fields does this model have, and where is each one used? | `describe_model` |
| I'm adding, renaming or removing a field. What has to change with it? | `impact_of_change` |
| Which fields does a layer miss, for example saved by the schema but dropped by validation? | `check_contracts` |
| Where does one field go, layer by layer? | `get_field_lifecycle` |
| Is this component's every prop, button and request connected? | `verify_implementation` |
| Where is this defined, and where is it used? | `find_symbol`, `find_symbol_references` |
| What is in this project? | `codebase_map` |
| What did this session change? (after the conversation was compacted) | `get_session_state` |

There are 18 more. Two cover the index (`get_project_context`, `verify_integrity`). The other 16 ask TypeScript's own language server: the type of something, the errors in a file, the edits for a safe rename. That server starts only when one of them is used. All 28 only read: none writes to your files. To offer fewer, set `FSG_TOOLS=explore,describe_model,check_contracts` in the server's `env`.

In Claude Code, the hooks also mention the models and routes a prompt names, and point out what depends on a schema or a route right after it was edited. To turn the edit hook off, set `FSG_POST_EDIT_OFF=1`.

## Stop a broken data contract before it is pushed

```bash
npx fullstack-guard check --update-baseline   # once: accept what is there today
npx fullstack-guard check                     # in CI or a pre-push hook
```

`check` exits with 1 when a new gap appears: a field that the schema has and the layer that should carry it doesn't.

## How accurate is it?

Measured on a production Next.js and Mongoose app with about 1,900 source files, by comparing every answer with the TypeScript compiler's:

| | Found | Right when marked certain |
| --- | --- | --- |
| Which function calls which | 99.5% of 27,536 | 99.8% |
| Where a function, type or constant is used | 3,795 of 3,796 | all of them |
| Where a model's field is read or written | about 95% | about 98% |

Whatever was worked out from names, and not followed through the code, is marked `(inferred)` or `~`. Measure your own project with [`scripts/measure-accuracy.mjs`](scripts/measure-accuracy.mjs) and [`scripts/measure-references.mjs`](scripts/measure-references.mjs).

What it can't see:

- calls decided while the program runs, such as `handlers[name]()`
- fields copied with `{ ...order }`: the copy counts as one use, not one per field
- questions in plain words are matched by the words in them. They usually land, but naming a route, function or field always works better

## How much memory and time does it take?

On the same app:

| | |
| --- | --- |
| First start ever | about 25 to 35 seconds, in the background |
| Starts after that | under a second when nothing changed |
| Memory while idle | about 100 MB for each open session |
| Memory while answering | about 400 MB more, given back after 2 idle minutes |
| Highest during the first start | about 900 MB more, given back afterwards |
| With the TypeScript tools in use | what TypeScript itself needs: 3.2 GB on this app, given back after 5 idle minutes |

Reading code happens in a helper process that exits when it is done. Several sessions on the same project share one index and split the work. If memory is tight, leave the 16 TypeScript tools out with `FSG_TOOLS`.

## How it compares

[CodeGraph](https://github.com/colbymchenry/codegraph) is a much bigger project that covers many languages. If your code isn't mostly TypeScript, use that. fullstack-guard is narrower on purpose. It knows what a Mongoose field, a Zod schema and a Next.js route are, so it can follow one *field* through all of them and tell you which layer is missing it.

Your editor's TypeScript server is exact about types, but it stops at `fetch("/api/orders")`: to it, that is only a string. Here it is a link to the route.

## Settings

All optional, as environment variables of the server.

| Variable | What it does |
| --- | --- |
| `PROJECT_ROOT` | The project to read. Default: the nearest folder with a `tsconfig.json` or `package.json` |
| `FSG_TOOLS` | Offer only these tools, separated by commas |
| `FSG_DATA_DIR` | Where the index is kept. Default: `.fullstack-guard` in the project |
| `FSG_HELPER_IDLE_SEC` | How long the helper process waits before it exits. Default: 120 |
| `FSG_TSSERVER_IDLE_MIN` | How long the TypeScript server waits before it stops. Default: 5 |
| `FSG_GATES_OFF=1` | Turns off the edit hook and `check` |

## Status

Version 0.2, and new to the public. It has been used every day on one large production app, and tried on five smaller ones. The tests run on Windows, macOS and Linux. Expect rough edges in project layouts it hasn't met: [open an issue](https://github.com/ajejey/fullstack-guard/issues/new/choose) with a small example, and it can become a test.

## Contributing

Pull requests and forks are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how the code is laid out and how to add a framework.

## License

[MIT](LICENSE)
