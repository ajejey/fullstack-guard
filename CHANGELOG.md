# Changelog

## 0.2.0

The first public version.

- **`explore`**: one question gives the source, the path from page to database, and what depends on it. It takes a plain question, a function, a component, a file, a route or a `Model.field`.
- **Fields inside loops are found.** `orders.flatMap((o) => o.items.map((line) => line.sizeId))` counts as a use of `OrderItem.sizeId`, whatever the variables are called.
- **`impact_of_change`** lists every line that uses a field you rename or remove.
- **Far less memory.** Parsing moved to a helper process that exits when idle. A session that kept 140 to 310 MB, and passed 2 GB at every start, now keeps about 100 MB. Starting again reads only the files that changed.
- **`find_symbol`, `find_symbol_references` and `codebase_map` no longer start the TypeScript server.** On a 1,900 file app that took 20 seconds and 3.2 GB, and it missed uses. They now answer in well under a second once the map is read, and found 3,795 of 3,796 uses.
- **Several sessions on one project** split the work of reading it.
- **Nothing to compile.** The index uses the SQLite that comes with Node.js.
- **Fewer false gaps.** A model without any validation schema is reported once, not once per field, and fields inside nested Zod objects count.
- `fullstack-guard init` writes settings a team can share, and leaves files it can't read alone.
- `fullstack-guard check` for CI and pre-push hooks.
- A Claude Code plugin.
