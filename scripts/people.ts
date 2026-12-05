// Manage who belongs to a client and in which roles.
//   npm run people -- list <client>
//   npm run people -- add <client> "<name>" <+E164 phone> <role> [role...]
//   npm run people -- remove-role <client> <+E164 phone> <role>
//   npm run people -- add-email <client> <+E164 phone> <email> [more emails...]
//     (the first becomes their main email if they have none; all are recognised as them)
// Roles: owner, approver, staff, tenant, guest, worker, customer.
// Example, switching Le Chi's approver from Jan to Mike:
//   npm run people -- add lechi "Mike" +14165551234 approver
//   npm run people -- remove-role lechi +14165559999 approver
import pg from 'pg';

const ROLES = ['owner', 'approver', 'staff', 'tenant', 'guest', 'worker', 'customer'];
const E164 = /^\+[1-9]\d{6,14}$/;
const [cmd, slug, ...rest] = process.argv.slice(2);
const fail = (msg: string): never => { console.error(msg); process.exit(1); };

if (!process.env.DATABASE_URL) fail('DATABASE_URL is not set');
if (!cmd || !slug) fail('Usage: npm run people -- list|add|remove-role <client-slug> ...');

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  const client = (await db.query<{ id: string }>('SELECT id FROM clients WHERE slug = $1', [slug])).rows[0] ?? fail(`No client ${slug}`);

  if (cmd === 'add') {
    const [name, phone, ...roles] = rest;
    if (!name || !phone || roles.length === 0) fail('Usage: add <client> "<name>" <+E164 phone> <role> [role...]');
    if (!E164.test(phone)) fail('Phone must be E.164, e.g. +14165551234');
    for (const r of roles) if (!ROLES.includes(r)) fail(`Unknown role ${r}. Roles: ${ROLES.join(', ')}`);
    await db.query('BEGIN');
    const person = await db.query<{ id: string }>(
      `INSERT INTO people (name, phone) VALUES ($1, $2)
       ON CONFLICT (phone) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [name, phone],
    );
    for (const role of roles) {
      await db.query(`INSERT INTO client_people (client_id, person_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [client.id, person.rows[0].id, role]);
    }
    await db.query(`INSERT INTO audit_log (client_id, action, detail) VALUES ($1, 'people_add', $2)`, [client.id, { name, phone, roles }]);
    await db.query('COMMIT');
    console.log(`${name} (${phone}) is now ${roles.join(', ')} for ${slug}.`);
  } else if (cmd === 'remove-role') {
    const [phone, role] = rest;
    if (!phone || !role) fail('Usage: remove-role <client> <+E164 phone> <role>');
    const res = await db.query(
      `DELETE FROM client_people cp USING people p
        WHERE cp.person_id = p.id AND cp.client_id = $1 AND p.phone = $2 AND cp.role = $3`,
      [client.id, phone, role],
    );
    if (res.rowCount === 0) fail(`${phone} does not have role ${role} for ${slug}.`);
    await db.query(`INSERT INTO audit_log (client_id, action, detail) VALUES ($1, 'people_remove_role', $2)`, [client.id, { phone, role }]);
    console.log(`Removed ${role} from ${phone} for ${slug}.`);
  } else if (cmd === 'add-email') {
    const [phone, ...emails] = rest;
    if (!phone || emails.length === 0) fail('Usage: add-email <client> <+E164 phone> <email> [more emails...]');
    const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    for (const e of emails) if (!EMAIL.test(e)) fail(`Not an email address: ${e}`);
    const lower = emails.map((e) => e.toLowerCase());
    const person = (await db.query<{ id: string; email: string | null }>(
      `SELECT p.id, p.email FROM people p JOIN client_people cp ON cp.person_id = p.id WHERE cp.client_id = $1 AND p.phone = $2 LIMIT 1`,
      [client.id, phone],
    )).rows[0] ?? fail(`No one with phone ${phone} in ${slug}`);
    const main = person.email ?? lower[0];
    const others = lower.filter((e) => e !== main.toLowerCase());
    await db.query(
      `UPDATE people SET email = $2, other_emails = ARRAY(SELECT DISTINCT unnest(other_emails || $3::text[])) WHERE id = $1`,
      [person.id, main, others],
    );
    await db.query(`INSERT INTO audit_log (client_id, action, detail) VALUES ($1, 'people_add_email', $2)`, [client.id, { phone, emails: lower }]);
    console.log(`Added ${lower.join(', ')} to ${phone} for ${slug}.`);
  } else if (cmd !== 'list') {
    fail(`Unknown command ${cmd}`);
  }

  const { rows } = await db.query(
    `SELECT p.name, p.phone, array_to_string(array_remove(p.other_emails || ARRAY[p.email], NULL), ', ') AS emails,
            string_agg(cp.role, ', ' ORDER BY cp.role) AS roles
       FROM client_people cp JOIN people p ON p.id = cp.person_id
      WHERE cp.client_id = $1 GROUP BY p.id ORDER BY p.name`,
    [client.id],
  );
  console.log(`\nPeople for ${slug}:`);
  for (const r of rows) console.log(`  ${r.name.padEnd(24)} ${String(r.phone ?? '').padEnd(14)} ${r.roles}${r.emails ? `  [${r.emails}]` : ''}`);
} finally {
  await db.end();
}
