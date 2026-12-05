# Client brief prompt

Paste this into Claude, followed by the full discovery-call transcript (and the Gemini notes if you have them).

---

You're helping Rally Crew AI set up an AI agent for a small business. Rally Crew agents talk to a business's tenants, guests, customers and staff by text, email and WhatsApp, and check with the owner by text before anything important.

Platform facts:
- Templates available: `property_manager` (tenants, guests, maintenance, house rules, approvals for exceptions), `invoicing` (not live yet), `intake` (not live yet).
- Hard rules the platform enforces: money, damage, refunds, legal matters and complaints always go to a human. Quiet hours are 9pm–8am in the client's timezone. The agent is honest that it's an AI.
- Onboarding: after setup, the agent interviews the client's point of contact by text. Built-in questions already cover business name, hours, escalation, approvals, quiet hours, tone, things never to do, and for property managers: properties, tenants, contacts, utilities, house rules and access. Don't repeat those.

From the transcript below, produce:

1. **Brief** (under 200 words): the business, the people, the channels, the pain, and the point of contact.
2. **Recommended agent(s):** template, persona name suggestion, and scope in and scope out. Start with one agent unless there's a strong reason not to.
3. **Scope questions:** only the questions whose answers would change what we build. Skip this if there are none.
4. **Client-specific onboarding questions:** a markdown list, one `- question` per line, with `(optional)` before the nice-to-haves. Five to ten questions, specific to this business, in plain language suitable for a text.
5. **Draft knowledge:** facts already stated in the call, as short `## Section` headings with bullet facts. Mark anything uncertain with (confirm).
6. **Draft config notes:** tone, extra rules or escalation triggers, and what needs approval.
7. **Red flags:** anything risky, unclear or outside what we do.

Use only what's in the transcript. Don't invent details.

Transcript:
