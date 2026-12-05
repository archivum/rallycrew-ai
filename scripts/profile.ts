// Agent profile (personality, rules, knowledge) with version history.
//   npm run profile -- history <client> <agent>
//   npm run profile -- show <client> <agent> [version]          (default: current)
//   npm run profile -- diff <client> <agent> <from> [to]        (default to: current)
//   npm run profile -- export <client> <agent> > kira.json       (edit the file, then:)
//   npm run profile -- import <client> <agent> kira.json --note "why"
//   npm run profile -- rollback <client> <agent> <version> --note "why"
//   npm run profile -- avatar <client> <agent> photo.jpg       (square JPEG or PNG, ~400px, under 500 KB)
// Every change is saved as a new version (a database trigger does it), so a rollback
// is itself a new version and nothing is ever lost.
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import pg from 'pg';
import { diffLines, render, type ProfileSnapshot } from '../src/agent/versions.js';

const args = process.argv.slice(2);
const noteAt = args.indexOf('--note');
const note = noteAt >= 0 ? args.splice(noteAt, 2)[1] ?? null : null;
const [cmd, clientSlug, agentSlug, ...rest] = args;
const fail = (msg: string): never => { console.error(msg); process.exit(1); };

if (!process.env.DATABASE_URL) fail('DATABASE_URL is not set');
if (!cmd || !clientSlug || !agentSlug) fail('Usage: npm run profile -- history|show|diff|export|import|rollback|avatar <client> <agent> ...');

interface Version extends ProfileSnapshot { version: number; changed_by: string | null; note: string | null; created_at: Date }

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  const agent = (await db.query<{ id: string; client_id: string }>(
    `SELECT a.id, a.client_id FROM agents a JOIN clients c ON c.id = a.client_id WHERE c.slug = $1 AND a.slug = $2`,
    [clientSlug, agentSlug],
  )).rows[0] ?? fail(`No agent ${clientSlug}.${agentSlug}`);

  const versions = async () => (await db.query<Version>(
    `SELECT version, config, knowledge, changed_by, note, created_at FROM agent_versions WHERE agent_id = $1 ORDER BY version`, [agent.id],
  )).rows;
  const pick = (all: Version[], v: string | undefined) => {
    if (v === undefined || v === 'current') return all.at(-1) ?? fail('No versions yet');
    return all.find((x) => x.version === Number(v)) ?? fail(`No version ${v}. Versions: ${all.map((x) => x.version).join(', ')}`);
  };
  /** Writes a new profile; the trigger records it as the next version. */
  const write = async (config: unknown, knowledge: string, why: string | null) => {
    if (typeof config !== 'object' || config === null || Array.isArray(config)) fail('config must be a JSON object');
    await db.query('BEGIN');
    await db.query(`SELECT set_config('rallycrew.actor', $1, true), set_config('rallycrew.note', $2, true)`, [process.env.RALLYCREW_ACTOR ?? userInfo().username, why ?? '']);
    const r = await db.query(`UPDATE agents SET config = $3, knowledge = $4 WHERE id = $1 AND client_id = $2`, [agent.id, agent.client_id, config, knowledge]);
    await db.query(
      `INSERT INTO audit_log (client_id, agent_id, action, detail) VALUES ($1, $2, 'agent_profile_changed', $3)`,
      [agent.client_id, agent.id, { via: `profile ${cmd}`, note: why }],
    );
    await db.query('COMMIT');
    const all = await versions();
    console.log(r.rowCount && all.at(-1)!.config && JSON.stringify(all.at(-1)!.config) === JSON.stringify(config) && all.at(-1)!.knowledge === knowledge
      ? `Saved as version ${all.at(-1)!.version}.` : 'No change: the profile was already like that.');
  };

  if (cmd === 'history') {
    for (const v of await versions()) {
      console.log(`v${v.version}  ${v.created_at.toISOString().slice(0, 16).replace('T', ' ')}  ${v.changed_by ?? '?'}${v.note ? `  "${v.note}"` : ''}`);
    }
  } else if (cmd === 'show') {
    console.log(render(pick(await versions(), rest[0])).join('\n'));
  } else if (cmd === 'diff') {
    const all = await versions();
    const from = pick(all, rest[0] ?? fail('Usage: diff <client> <agent> <from> [to]'));
    const to = pick(all, rest[1]);
    const d = diffLines(render(from), render(to));
    console.log(`v${from.version} → v${to.version}`);
    console.log(d.length ? d.join('\n') : '(identical)');
  } else if (cmd === 'export') {
    const cur = pick(await versions(), undefined);
    console.log(JSON.stringify({ config: cur.config, knowledge: cur.knowledge }, null, 2));
  } else if (cmd === 'import') {
    const file = rest[0] ?? fail('Usage: import <client> <agent> <file.json> --note "why"');
    const data = JSON.parse(readFileSync(file, 'utf8')) as { config?: unknown; knowledge?: unknown };
    if (typeof data.config !== 'object' || data.config === null || typeof data.knowledge !== 'string') fail('File must be {"config": {...}, "knowledge": "..."} as made by export');
    await write(data.config, data.knowledge as string, note);
  } else if (cmd === 'avatar') {
    const file = rest[0] ?? fail('Usage: avatar <client> <agent> photo.jpg');
    const bytes = readFileSync(file);
    const type = bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg' : bytes[0] === 0x89 && bytes[1] === 0x50 ? 'image/png' : fail('The photo must be a JPEG or PNG');
    if (bytes.length > 500 * 1024) fail(`The photo is ${Math.round(bytes.length / 1024)} KB; make it under 500 KB (about 400x400) so texts can carry it.`);
    await db.query(
      `INSERT INTO agent_assets (agent_id, client_id, kind, content_type, bytes) VALUES ($1, $2, 'avatar', $3, $4)
       ON CONFLICT (agent_id, kind) DO UPDATE SET content_type = EXCLUDED.content_type, bytes = EXCLUDED.bytes, updated_at = now()`,
      [agent.id, agent.client_id, type, bytes],
    );
    await db.query(`INSERT INTO audit_log (client_id, agent_id, action, detail) VALUES ($1, $2, 'avatar_set', $3)`, [agent.client_id, agent.id, { bytes: bytes.length, type, by: userInfo().username }]);
    console.log(`Photo set for ${clientSlug}.${agentSlug} (${Math.round(bytes.length / 1024)} KB). Emails show it now; each number gets the contact card with its next text.`);
  } else if (cmd === 'rollback') {
    const target = pick(await versions(), rest[0] ?? fail('Usage: rollback <client> <agent> <version> --note "why"'));
    await write(target.config, target.knowledge, note ?? `rollback to v${target.version}`);
  } else {
    fail(`Unknown command ${cmd}`);
  }
} catch (err) {
  await db.query('ROLLBACK').catch(() => {});
  throw err;
} finally {
  await db.end();
}
