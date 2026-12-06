# Client onboarding playbook

> The living version is in the console under **Playbook → Onboarding** (`/console/playbook/onboarding`), where steps are edited, reordered and logged. Improve it there; this file keeps the original reference.

From first call to a live agent. Steps 1–6 are done by hand for now (Jan plus a Claude conversation). Step 7 runs on the platform.

## 1. Before the call: pre-call email
Send this a day ahead so the call covers what we need:

> Looking forward to our call. To make the most of it, have a think about:
> 1. What messages or emails eat most of your week, and who sends them?
> 2. Who are the people involved (tenants, guests, customers, staff, vendors)?
> 3. What should never be answered without you (money, complaints, anything legal)?
> 4. Which tools do you already use (booking system, accounting, email)?
> 5. Who on your side will be our one point of contact?
>
> We'll record the call so nothing gets lost. The recording and notes are used only to set up your assistant, and you can ask us to delete them anytime.

## 2. Discovery call (about 30 minutes, recorded)
Say the consent line at the start: "We record so we don't miss anything; it's only used to build your assistant."

1. **The business:** what they do, size, locations or properties, hours.
2. **The people:** who contacts them, how (text, email, WhatsApp), and how often.
3. **The pain:** the three most repetitive conversations. Get real examples.
4. **The boundaries:** money, damage, legal matters and complaints always go to a human (the platform enforces this). What else must never be automated?
5. **Decisions:** what needs their OK (late checkout, quotes, refunds), and who gives it.
6. **Tools:** booking or PMS, accounting, email setup.
7. **The point of contact:** one person, with their phone and email. They become the approver at go-live.
8. **Close:** explain the next step. "Our assistant will text you a few questions to get set up. It takes about 10 minutes."

## 3–6. Brief, scope and build
1. Download the **full Meet transcript**, not only the Gemini summary, which drops detail.
2. Paste it into Claude with [prompts/client-brief.md](prompts/client-brief.md). You get back the brief, the recommended agent and scope, scope questions, the onboarding questions, and draft knowledge and config.
3. If scope is unclear, send the client **only** the scope questions. Everything else waits for onboarding.
4. Don't commit transcripts, and don't store them in the DB.

### Build checklist
- [ ] Client row: slug, legal name, timezone
- [ ] Agent: template, slug (`{client}.{agent}`), persona name, status `onboarding`
- [ ] Config: tone, rules, approval roles; knowledge from the brief (`npm run profile -- import`)
- [ ] Channels: Twilio number labelled `{client}.{agent}`, email `persona@agents.rallycrew.ai` (globally unique)
- [ ] Point of contact added as **staff** (`npm run people -- add`), not owner yet
- [ ] `questions.md` with the client-specific questions (see `npm run onboard -- questions` for the built-in ones)
- [ ] Test it yourself with `try-agent`

## 7. Onboarding (by text or email)
```
npm run onboard -- start <client> --person <phone|email> --via sms|email --questions questions.md
```
This is the only command that contacts the client. The agent introduces itself and asks the questions a few at a time. The client can stop and pick up anytime. While the agent is in `onboarding` status it answers only the person being onboarded and owners/approvers; everyone else's messages are held and audited.

- Check progress with `npm run onboard -- status <client>`.
- When the questions are covered, the agent sends a recap. Once the client confirms, everything goes to you (the approver) as **one YES/NO text**. Nothing is saved before that.
- On YES, facts become a new knowledge version (it can be rolled back with `npm run profile -- rollback`) and contacts are added to the client. The client gets "All set".
- On NO, nothing is saved. Ask the client for corrections in the same thread.
- To stop: `npm run onboard -- cancel <client> --person <addr>`.

## 8. Go-live
After you've reviewed the knowledge (`npm run profile -- show <client>`):
```
npm run onboard -- golive <client> --person <phone|email>
```
This sets the agent to `active` and makes the point of contact owner + approver. It sends nothing; tell the client yourself. From then on the agent keeps learning: when the owner or staff tell it something new, it offers to remember it, and approvers confirm by text.

## Debug labels
`DEBUG_LABELS_FOR` (comma-separated phones and emails) shows `[Kira → guest]` labels to Jan only. Clients never see them. Keep `DEBUG_LABELS` off in prod.
