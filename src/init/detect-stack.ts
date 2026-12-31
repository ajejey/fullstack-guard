/**
 * init/detect-stack.ts
 *
 * Says what `init` can and can't read in a project, from its package.json, so
 * nobody finds out later that their database layer isn't covered.
 */

import * as fs from "fs";
import * as path from "path";

/** Packages whose code fullstack-guard reads, and well-known ones it doesn't yet. */
const READ: Record<string, string> = {
  mongoose: "Mongoose models", prisma: "Prisma schema fields", "@prisma/client": "Prisma schema fields", next: "Next.js pages and API routes", express: "Express routes",
  react: "React components", zod: "Zod schemas",
};
const NOT_READ: Record<string, string> = {
  "drizzle-orm": "Drizzle", typeorm: "TypeORM", sequelize: "Sequelize", kysely: "Kysely", mongodb: "the plain MongoDB driver",
  fastify: "Fastify", hono: "Hono", "@nestjs/core": "NestJS", koa: "Koa", "@trpc/server": "tRPC", graphql: "GraphQL",
  vue: "Vue", svelte: "Svelte", "@angular/core": "Angular", joi: "Joi", yup: "Yup", valibot: "Valibot",
};

export interface DetectedStack { read: string[]; notRead: string[] }

export function detectStack(projectRoot: string): DetectedStack {
  let names: string[] = [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf-8"));
    names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  } catch { /* no package.json here, as at the top of some monorepos */ }
  const pick = (from: Record<string, string>) => [...new Set(names.filter((n) => Object.hasOwn(from, n)).map((n) => from[n]))];
  const read = pick(READ);
  const notRead = pick(NOT_READ);
  // Mongoose brings the driver along: that is no gap.
  return { read, notRead: read.includes(READ.mongoose) ? notRead.filter((n) => n !== NOT_READ.mongodb) : notRead };
}

export function describeSupport({ read, notRead }: DetectedStack): string[] {
  const lines = [`Reads here: ${["TypeScript and JavaScript", ...read].join(", ")}`];
  if (notRead.length > 0) {
    lines.push(`Not read yet: ${notRead.join(", ")}. Calls into ${notRead.length === 1 ? "it" : "them"} are followed as ordinary code, without models, fields or routes.`);
  }
  return lines;
}
