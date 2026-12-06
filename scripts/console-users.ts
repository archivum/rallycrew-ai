// Who can sign in to /console.
//   npm run console -- list
//   npm run console -- add <email> --client <slug>   (sees only that client)
//   npm run console -- add <email> --operator        (sees every client)
//   npm run console -- remove <email>
// CONSOLE_ADMINS emails are always operators and need no row.
import pg from 'pg';
import { createPgConsoleRepo } from '../src/console/repo.js';

const args = process.argv.slice(2);
const [cmd = 'list', email] = args;
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const usage = 'Usage: npm run console -- list | add <email> (--client <slug> | --operator) | remove <email>';

if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set'); process.exit(1); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const repo = createPgConsoleRepo(pool);
try {
  if (cmd === 'list') {
    const rows = await repo.listConsoleUsers();
    if (!rows.length) console.log('No console users (CONSOLE_ADMINS still have access).');
    for (const r of rows) console.log(`${r.email.padEnd(36)} ${r.role === 'operator' ? 'operator (all clients)' : `client: ${r.clientSlug}`}`);
  } else if (cmd === 'add' && email && /^[^\s@]+@[^\s@]+$/.test(email) && (flag('--client') || args.includes('--operator'))) {
    const slug = args.includes('--operator') ? null : flag('--client')!;
    const res = await repo.upsertConsoleUser(email, slug);
    if (res === 'no-client') { console.error(`No client with slug "${slug}".`); process.exitCode = 1; }
    else console.log(`${email.toLowerCase()} can now sign in to /console (${slug ? `client: ${slug}` : 'operator'}).`);
  } else if (cmd === 'remove' && email) {
    console.log((await repo.removeConsoleUser(email)) ? 'Removed. Their current session ends on their next page load.' : 'No such console user.');
  } else {
    console.error(usage);
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
