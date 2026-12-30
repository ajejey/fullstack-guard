import * as crypto from "crypto";

/** Apart from the indexer, so the server can compare files without loading a parser. */
export function hashSource(text: string | Buffer): string {
  return crypto.createHash("sha1").update(text).digest("hex");
}
