import { createRequire } from "module";

/** One place for the version: package.json. */
export const VERSION: string = (createRequire(import.meta.url)("../package.json") as { version: string }).version;
