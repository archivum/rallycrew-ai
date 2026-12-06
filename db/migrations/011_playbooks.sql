-- Playbooks: how Rally Crew does things, step by step, edited in the console (/console/playbook).
-- Platform-wide, like platform_costs, so these rows carry no client_id: they describe our
-- process, never a client's data.
--   playbook_steps:   one row per step; position orders a playbook top to bottom.
--   playbook_changes: every add, edit, move and delete, with who did it and the step before and after.

CREATE TABLE playbook_steps (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  playbook    text NOT NULL,
  position    integer NOT NULL,
  phase       text NOT NULL,
  title       text NOT NULL,
  actor       text NOT NULL CHECK (actor IN ('rally_crew', 'client', 'agent', 'platform')),
  timing      text NOT NULL DEFAULT '',
  body        text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text
);
CREATE INDEX playbook_steps_order_idx ON playbook_steps (playbook, position);

CREATE TABLE playbook_changes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  playbook    text NOT NULL,
  step_id     uuid,
  action      text NOT NULL CHECK (action IN ('added', 'edited', 'moved', 'deleted')),
  title       text NOT NULL,
  by_email    text NOT NULL,
  before      jsonb,
  after       jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX playbook_changes_idx ON playbook_changes (playbook, created_at DESC);

-- The onboarding playbook as of 2026-12-06 (from docs/onboarding-playbook.md and how Le Chi,
-- Clear Path and TaxAtoZ were actually set up).
INSERT INTO playbook_steps (playbook, position, phase, title, actor, timing, body, updated_by) VALUES
('onboarding', 1, 'Before the call', 'Book the discovery call', 'rally_crew', 'Day −7 to −1', $b$Send a Google Meet invite for 30 minutes with recording and transcript turned on.
- Ask who their one point of contact will be (name, cell, email). That person answers the agent's questions and approves its decisions.$b$, 'seed'),
('onboarding', 2, 'Before the call', 'Send the pre-call email', 'rally_crew', 'Day −1', $b$So the call covers what we need. Ask them to think about:
- What messages or emails eat most of their week, and who sends them
- The people involved: tenants, guests, customers, staff, vendors
- What should never be answered without them (money, complaints, anything legal)
- The tools they already use: booking system, accounting, email
- Who will be the one point of contact
Say the call is recorded only to set up their assistant, and that they can ask us to delete it anytime.$b$, 'seed'),
('onboarding', 3, 'Discovery call', 'Run the discovery call', 'rally_crew', 'Day 0 · 30 min', $b$Open with the consent line: "We record so we don't miss anything; it's only used to build your assistant."
- **The business:** what they do, size, locations or properties, and which company owns what
- **The people:** who contacts them, how (text, email, WhatsApp), and how often
- **The pain:** their three most repetitive conversations, with real examples
- **The boundaries:** money, damage, legal matters and complaints always go to a person. What else must never be automated?
- **Decisions:** what needs their OK, and who gives it
- **Tools:** booking system, accounting, email setup
- **One agent or more:** separate companies become separate clients (Mike: Le Chi for his own properties, Clear Path for the company)
Close with the next step: "Your assistant will text you a few questions to get set up. It takes about 10 minutes."$b$, 'seed'),
('onboarding', 4, 'Discovery call', 'Save the transcript', 'rally_crew', 'Day 0', $b$Download the full Google Meet transcript, not only the Gemini summary (the summary drops detail).
- Keep it on your machine. Never commit it to the repo or store it in the database.$b$, 'seed'),
('onboarding', 5, 'Brief and scope', 'Turn the transcript into a brief', 'rally_crew', 'Day 0–1', $b$Upload the transcript to Claude with `docs/prompts/client-brief.md`. You get back:
- The brief, and the recommended agents and scope
- Scope questions, if anything is unclear
- The onboarding questions for `questions.md`
- Draft knowledge and config
Drop anything off-topic from the call before building.$b$, 'seed'),
('onboarding', 6, 'Brief and scope', 'Confirm scope (only if unclear)', 'client', 'Day 1–2', $b$Send the client only the scope questions, all in one email. Follow up once. Everything else waits for onboarding, so the client is never asked twice.$b$, 'seed'),
('onboarding', 7, 'Brief and scope', 'Pick the persona', 'rally_crew', 'Day 1', $b$A first name and a realistic photo for each agent.
- The photo is square, about 400px, a JPEG under 500 KB.
- The name becomes the agent's email address (`name@agents.rallycrew.ai`), which has to be unused.$b$, 'seed'),
('onboarding', 8, 'Build on staging', 'Get the phone number', 'rally_crew', 'Day 1–2', $b$- Create a Twilio subaccount named `{client}.{agent}` (one per client), and buy a local number in it. Prefer the client's own area code (Toronto 416/647/437, Hamilton 905/289/365).
- Point its SMS webhook at staging while testing.
- About $1.15 a month per number.$b$, 'seed'),
('onboarding', 9, 'Build on staging', 'Create the client, agent and channels', 'rally_crew', 'Day 1–2', $b$- **Client:** slug, legal name, display name, timezone
- **Agent:** slug `{client}.{agent}`, a template, and status `onboarding`
- **Channels:** the SMS number, and the email address
- **People:** the point of contact as staff for now (`npm run people -- add`), not owner yet
For now each client has a setup script (`npm run setup:clearpath`, `npm run demo:aats`).$b$, 'seed'),
('onboarding', 10, 'Build on staging', 'Load knowledge, config and photo', 'rally_crew', 'Day 2', $b$- Knowledge and config from the brief: `npm run profile -- import`
- The photo: `npm run profile -- avatar <client> <agent> photo.jpg`
- Client-specific questions into `questions.md`. See the built-in ones with `npm run onboard -- questions`.$b$, 'seed'),
('onboarding', 11, 'Build on staging', 'Test it yourself', 'rally_crew', 'Day 2–3', $b$Jan texts and emails the agent on staging, from his own phone and email only.
- Ask the everyday questions
- Try a money or complaint question (it must escalate)
- Try an exception (it must ask for approval), and answer the approval with YES, NO and EDIT
- Ask sincerely "are you a real person?" (it must say it's an AI assistant)
Fix and repeat until it's right. No client ever sees an untested agent.$b$, 'seed'),
('onboarding', 12, 'Build on staging', 'Move it to production', 'rally_crew', 'Day 3', $b$- Code changes: a pull request from staging to main. Merge once the test check passes and Jan says so.
- Run the client's setup script and the photo upload in production.
- Point the number's webhook at production.
- Add the Cloudflare email routing rule for the persona's address (to the `rallycrew-email` Worker).
- Remove the client from staging.$b$, 'seed'),
('onboarding', 13, 'Onboarding', 'Tell the client it''s coming', 'rally_crew', 'Day 3', $b$A personal message from Jan: their assistant will text them today with a few setup questions, and from which number. That way the first text isn't a surprise.$b$, 'seed'),
('onboarding', 14, 'Onboarding', 'Send the welcome message', 'platform', 'Day 3', $b$`npm run onboard -- start <client> --person <phone|email> --via sms|email --questions questions.md`
This is the only command that contacts a client.
- **By text:** the welcome text introduces the agent, mentions quiet hours (8am to 9pm), and asks the first questions.
- **By email:** the questions go by email, and a short heads-up text tells them to look for it.$b$, 'seed'),
('onboarding', 15, 'Onboarding', 'Client answers the setup questions', 'client', 'Day 3–5', $b$The agent asks a few questions at a time; the client can stop and pick up anytime.
- While the agent is onboarding, it answers only the point of contact and the owners. Everyone else's messages are held and logged.
- Check progress: `npm run onboard -- status <client>`, or the client's page in the console.$b$, 'seed'),
('onboarding', 16, 'Onboarding', 'Recap and approval', 'agent', 'Day 5', $b$When the questions are covered, the agent sends the client a recap. Once the client confirms, everything goes to the approver as one YES/NO text.
- **YES:** the facts become a new knowledge version (can be rolled back), contacts are added, and the client gets "All set".
- **NO:** nothing is saved. Ask the client for corrections in the same thread.$b$, 'seed'),
('onboarding', 17, 'Go-live', 'Review the knowledge', 'rally_crew', 'Day 5', $b$Read it all once: `npm run profile -- show <client> <agent>`, or the agent's page in the console. Fill gaps, remove placeholders, and check that nothing private (codes, account numbers) is shared too freely.$b$, 'seed'),
('onboarding', 18, 'Go-live', 'Go live', 'rally_crew', 'Day 5–7', $b$`npm run onboard -- golive <client> --person <phone|email>`
The agent becomes active, and the point of contact becomes owner and approver. It sends nothing to anyone.$b$, 'seed'),
('onboarding', 19, 'Go-live', 'Tell the client they''re live', 'rally_crew', 'Day 5–7', $b$Jan tells them personally, with the number and email to share with their tenants, guests or customers, and a reminder that they can steer the agent by text ("remember that…").
- Set their monthly fee: `npm run costs -- fee <client> <amount>`$b$, 'seed'),
('onboarding', 20, 'After launch', 'Watch the first week', 'rally_crew', 'Day 7–14', $b$- Read the daily digest and the client's conversations in the console.
- Flag weak replies, and teach missing facts right from the conversation.
- Approve or reject what the agent learns.$b$, 'seed'),
('onboarding', 21, 'After launch', 'Two-week check-in', 'client', 'Day 14', $b$A short call or text with the client: what's working, and what to add. Check their margin in the console (Costs tab), and improve this playbook with anything we learned.$b$, 'seed');
