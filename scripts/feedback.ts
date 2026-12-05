// Feedback left in the console (🚩 flags and 🧠 teaches), so product fixes reach the team.
//   npm run feedback -- list              (open first, newest first)
//   npm run feedback -- resolve <id>      (mark a flag as dealt with)
import pg from 'pg';
import { createPgConsoleRepo } from '../src/console/repo.js';

const [cmd = 'list', id] = process.argv.slice(2);
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set'); process.exit(1); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const repo = createPgConsoleRepo(pool);
try {
  if (cmd === 'list') {
    const rows = await repo.openFeedback();
    if (!rows.length) console.log('No feedback yet.');
    for (const r of rows) {
      console.log(`${r.status === 'open' ? '●' : '○'} ${r.id}  ${r.kind === 'flag' ? '🚩' : '🧠'} ${r.slug}  ${new Date(r.created_at).toISOString().slice(0, 16)}  by ${r.author}`);
      console.log(`    note: ${r.note}`);
      if (r.body) console.log(`    on ${r.direction === 'out' ? 'agent' : 'inbound'} message: ${String(r.body).replace(/\s+/g, ' ').slice(0, 200)}`);
    }
  } else if (cmd === 'resolve' && id) {
    console.log((await repo.resolveFeedback(id)) ? 'Resolved.' : 'No open feedback with that id.');
  } else {
    console.error('Usage: npm run feedback -- list | resolve <id>');
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
