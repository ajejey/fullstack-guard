// Runs one of fullstack-guard's hooks from the copy of the package that npx
// fetched for the server. The server writes down where that is when it starts,
// so a hook costs one node start instead of one npx start. Before the server
// has run once there is nothing to run, and this stays quiet.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const hook = process.argv[2];
if (['prompt-hook', 'postedit-hook', 'compact-hook'].includes(hook) && process.env.CLAUDE_PLUGIN_DATA) {
  try {
    const dist = fs.readFileSync(path.join(process.env.CLAUDE_PLUGIN_DATA, 'installed-at'), 'utf-8').trim();
    const file = path.join(dist, 'init', `${hook}.js`);
    if (fs.existsSync(file)) await import(pathToFileURL(file).href);
  } catch { /* not there yet */ }
}
