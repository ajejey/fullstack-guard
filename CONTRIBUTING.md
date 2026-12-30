# Contributing

Bug reports, ideas and pull requests are all welcome. For anything larger than a fix, open an issue first, so nobody builds something twice.

## Set up

```bash
git clone https://github.com/ajejey/fullstack-guard.git
cd fullstack-guard
npm install
npm test
```

You need Node.js 22.13 or newer. The tests take a few seconds.

To ask a tool something without an AI in between:

```bash
node scripts/try-tool.mjs test/fixtures/shop explore '{"question":"Order.status"}'
```

Any project can take the place of `test/fixtures/shop`. The project is only read.

## How the code is laid out

| Folder | What it does |
| --- | --- |
| `src/server.ts` | The MCP server. Stays small: it answers from the index and watches files |
| `src/engine/` | The helper process that does all the parsing, and the code that starts and stops it |
| `src/graph/` | The map from component to route to model, the field tracer, and `explore` |
| `src/morph/extractors/` | One file per framework: reads models, routes, components, types and validations |
| `src/analyzer/` | Works out contract gaps from what the extractors found |
| `src/tsserver/` | The tools that ask TypeScript's own language server |
| `src/init/` | `fullstack-guard init` and the Claude Code hooks |
| `src/db/` | The SQLite index |
| `plugin/` | The Claude Code plugin |
| `test/fixtures/shop/` | The small app the tests ask questions about |

## Rules that keep it honest

- **Certain or marked.** A link that was followed through imports and types is certain. Anything worked out from names has `sure: false` and is printed with `(inferred)` or `~`.
- **No type checker in the index.** `getType()`, `getSymbol()` and `isExported()` from ts-morph load the whole program and cost gigabytes on a large app. Extractors read syntax only.
- **Every fix gets a test.** Add the smallest piece of code that shows the problem to `test/fixtures/shop`, or write it inside the test.
- **Changed what an extractor stores?** Raise `INDEX_VERSION` in `src/db/schema.ts`, so existing indexes are read again.

## Adding a framework or database

Prisma, Drizzle, tRPC, Hono, Fastify, Vue and Svelte are the ones people will miss first.

1. Add an extractor in `src/morph/extractors/`. `mongoose.ts` is the example for a database, `routes-express.ts` for routes, `zod.ts` for validation.
2. Call it from `src/morph/indexer.ts`.
3. Teach `src/graph/parse-file.ts` what a read and a write look like (`prisma.order.create()`), so paths end at the model.
4. Add a small example to `test/fixtures/` and ask `explore` about it in a test.
5. Move the name to the "Read" column in the README, and in `src/init/detect-stack.ts`.

## Pull requests

Keep them to one thing. Say what was wrong and how you checked that it isn't any more. `npm test` has to pass.
