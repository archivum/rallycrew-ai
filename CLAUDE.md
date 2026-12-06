# Rally Crew AI Platform

Rally Crew AI (rallycrew.ai) builds custom AI agents for small businesses. It's operated by Archivum Multimedia Inc. (Ontario, Canada). Agents talk to a client's tenants, guests, customers and staff over SMS, WhatsApp and email, and keep the owner in the loop through approval texts.

This repo is the multi-tenant platform that runs every client's agents.

## Stack
- TypeScript (Node 22), Fastify
- Postgres (Railway), plain SQL migrations in `db/migrations/`
- Anthropic SDK (`@anthropic-ai/sdk`). The model is set by the `ANTHROPIC_MODEL` env var.
- Twilio for SMS and WhatsApp (one parent account, one subaccount per client)
- Cloudflare Email Routing (inbound, through a Worker that POSTs to us) and Cloudflare Email Sending (outbound)
- Deployed on Railway from GitHub `main`

## Rules
- Never commit secrets. All keys come from env vars (see `.env.example`).
- Every row and every log line carries a `client_id`. Data isolation is enforced in queries (and with Postgres RLS later).
- Agents are config, not code: a few templates times many configurations. Never fork code per client.
- Every channel sits behind one interface: `sendMessage({ channel, to, body })`. Swapping a provider means swapping one adapter.
- Every outbound action is written to an `audit_log` table.
- Agents feel genuine: a persona name and a realistic photo, no AI labels or disclaimers, and they never volunteer that they're AI. They never lie about it: asked sincerely whether they're a person or an AI, they say they're an AI assistant.
- Anything involving money, damage, refunds, legal matters or complaints is escalated to a human and never answered by the agent.
- Quiet hours for outbound messages to end users: 9pm to 8am in the client's timezone.
- Validate Twilio webhook signatures and the shared secret on the email webhook.

## Naming convention
`{client-slug}.{agent-slug}`, for example `lechi.pm`, `clearpath.invoicing`, `firmname.intake`. Use it for Twilio subaccounts and number labels, DB slugs, log tags and Anthropic request metadata.

Customer-facing email addresses use the agent's persona name instead (`kira@agents.rallycrew.ai`), since guests see them. Addresses are globally unique, so the platform rejects a second client claiming the same one.

## Data model (db/migrations/001_init.sql)
- `clients`: id, slug, legal_name, timezone, status
- `people`: id, name, phone, email (one person can belong to many clients)
- `client_people`: client_id, person_id, role (`owner`, `approver`, `staff`, `tenant`, `guest`, `worker`, `customer`), metadata jsonb
- `agents`: id, client_id, slug, template (`property_manager`, `invoicing`, `intake`), config jsonb (rules, tone, escalation list), knowledge text, status
- `channels`: id, agent_id, type (`sms`, `whatsapp`, `email`), address (E.164 number or email), provider, provider_ref
- `connections`: id, client_id, provider (`ownerrez`, `hospitable`, `quickbooks`, `gmail_forward`), encrypted_credentials, status
- `conversations`: id, agent_id, channel_id, counterpart (phone or email), person_id nullable, last_message_at
- `messages`: id, conversation_id, direction (`in`, `out`), body, provider_message_id, created_at
- `approvals`: id, agent_id, approver_person_id, code (short, e.g. `A7`), action_type, payload jsonb, status (`pending`, `approved`, `rejected`, `expired`), created_at, decided_at
- `audit_log`: id, client_id, agent_id, action, detail jsonb, created_at

## Agent loop
1. An inbound message arrives (Twilio webhook or email webhook).
2. Look up the channel by its `To` address, which gives the agent and the client.
3. If the sender is an approver with pending approvals and the message matches `YES <code>`, `NO <code>` or `EDIT <code> <text>`, handle the approval and stop.
4. Load or create the conversation, then load the last ~20 messages and the agent config and knowledge.
5. Call Claude with a system prompt built from the template, config and knowledge. Tools:
   - `reply(text)`: answer the sender on the same channel
   - `escalate_to_owner(summary)`: text the owner, and tell the sender a person will follow up
   - `request_approval(action_type, summary, payload)`: create an approval and text the approver: "A7: <summary>. Reply YES A7 / NO A7 / EDIT A7 <changes>"
   - `send_message(channel, to, body)`: only for approved actions or the agent's own outbound workflows
6. Execute tool calls, store messages, write the audit log.

## Milestones (build in order and stop after each for review)
1. **SMS echo:** Fastify server, `/health`, `/webhooks/twilio/sms` (signature validated), migrations runner, seed script. Texting the test number gets an echo back. Deploy to Railway.
2. **Agent reply:** replace the echo with the agent loop using `reply` and `escalate_to_owner`. Seed a demo agent `lechi.pm` (Le Chi Property Manager) with sample knowledge.
3. **Approvals:** `request_approval` plus the YES/NO/EDIT parsing, with expiry after 48h.
4. **Email channel:** `/webhooks/email` (shared secret) and a Cloudflare Worker in `workers/email/` that forwards parsed mail. Outbound email adapter.
5. **Utility bill pipeline (lechi.pm):** Enbridge/Alectra bill emails forwarded in, then extract the total, split 50/50, draft emails to both Bold St tenants, request approval from Michael, and send on YES. Flag a bill that hasn't arrived by its usual date.
6. **WhatsApp adapter** (Twilio), using the same number as SMS.
7. **Invoicing agent (clearpath.invoicing):** QuickBooks OAuth, comparable-job pricing suggestions, Bez approval queue.

## Console (/console)
A phone-friendly web view of every conversation, served by the same Fastify server (`src/console/`).
- Sign-in by single-use emailed link (15 min), then a signed httpOnly cookie (30 days). Only `CONSOLE_ADMINS` emails and `console_users` rows get a link. Opening the link shows a button; only the POST signs in, so mail scanners can't use it up.
- Every console query is scoped: operators see all clients, a `client` user only their own.
- Client users see their company's name (`clients.display_name`, else `legal_name`) and no Rally Crew internals: no agent slugs, costs, onboarding progress or delivery problems. They land on their own client page. Manage access with `npm run console`.
- Structure is platform → client → agent. Conversations are never merged across clients, and there are no client filter chips (they don't scale): clients are found by search and sort.
  - Overview (`/console`): needs attention grouped by client, 7-day KPIs, money (fees, spend this month, projection, margin), top clients.
  - Clients (`/console/clients`): search, sort (activity, attention, cost, margin, name), 25 per page.
  - Client (`/console/clients/:slug`): Conversations (badges for escalated, pending, flagged, held, learned, CC), Agents, Costs (operators only), People.
  - Agent (`/console/clients/:slug/agents/:agent`): profile, skills (from template tools and config), knowledge by section, growth (versions and learned facts), last 30 days.
  - Conversation (`/console/c/:id`): messages plus audit events inline, via `audit_log.conversation_id`; the list beside it holds that client's conversations only.
- Playbook (`/console/playbook/:book`, operators only): Rally Crew's own processes as a timeline, Onboarding first. Steps (`playbook_steps`, platform-wide, no client_id) are edited, moved, added and deleted in the console; every change goes to `playbook_changes`.
- Feedback on an agent's message: 🚩 Flag (to the `feedback` table, read with `npm run feedback`) or 🧠 Teach (applied to knowledge at once as a new version).
- Daily digest after 8am Toronto to `DIGEST_TO`, from the sweeper, once a day (`digests_sent`), skipped on quiet days.
- Sign-in links and the digest go through the system sender, never with the oversight BCC.

## Costs (src/costs/)
- Every Claude call is recorded in `usage_events` with its cost at the time: call sites pass a `UsageContext` (client, agent, conversation, purpose) as `createMessage`'s second argument. Prices are in `src/costs/prices.ts`; update them there when they change.
- Texts are estimated from `messages` (segments × rate, demo history excluded) until the sweeper's 6-hourly sync brings in each client's actual Twilio bill from its subaccount (`provider_costs`). A Twilio account shared by several clients is never split by guessing.
- Fixed platform costs (`platform_costs`) are split evenly between active clients. Fees (`client_fees`) are monthly, CAD by default; costs are converted from USD with `settings.usd_cad`.
- Suggested fee = a month at the last 30 days' pace ÷ (1 − `clients.target_margin`, default 0.80). It covers platform costs, not Jan's time.

## Env vars (.env.example)
```
DATABASE_URL=
PORT=3000
PUBLIC_BASE_URL=            # e.g. https://rallycrew-platform.up.railway.app
ANTHROPIC_API_KEY=
ANTHROPIC_MODEL=claude-sonnet-5-5
TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
EMAIL_WEBHOOK_SECRET=
SEED_TEST_NUMBER=           # Twilio test number, E.164
SEED_OWNER_PHONE=           # Jan's cell, E.164 (acts as owner/approver in demo)
CONSOLE_SECRET=             # signs console cookies; unset disables /console
CONSOLE_ADMINS=             # emails with full console access
DIGEST_TO=                  # daily digest recipients
```

## Commands
- `npm run dev`: local server with tsx watch
- `npm run migrate`: apply SQL migrations
- `npm run seed`: create the demo client, agent and channel
- `npm run build && npm start`: production
- `npm test`: unit tests (approval parsing, routing)
- `npm run feedback -- list | resolve <id>`: console feedback
- `npm run console -- list | add <email> (--client <slug> | --operator) | remove <email>`: console access
- `npm run costs -- report | fee <slug> <amount> [--usd] [--from YYYY-MM-DD] | margin <slug> <0.8> | fixed list|add|end | fx <rate> | sync`: fees, fixed costs, exchange rate, Twilio sync
