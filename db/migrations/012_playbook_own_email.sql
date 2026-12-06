-- Onboarding playbook: offer the client's own email domain once the agent is live and settled
-- (Jan, 2026-12-06). Added after "Two-week check-in", or at the end if that step was renamed;
-- edits already made in the console are left alone.
WITH anchor AS (
  SELECT coalesce(
    (SELECT position FROM playbook_steps WHERE playbook = 'onboarding' AND title = 'Two-week check-in' LIMIT 1),
    (SELECT max(position) FROM playbook_steps WHERE playbook = 'onboarding'),
    0
  ) AS pos
), shifted AS (
  UPDATE playbook_steps SET position = position + 1
   WHERE playbook = 'onboarding' AND position > (SELECT pos FROM anchor)
  RETURNING id
), added AS (
  INSERT INTO playbook_steps (playbook, position, phase, title, actor, timing, body, updated_by)
  SELECT 'onboarding', pos + 1, 'After launch', 'Offer their own email address', 'rally_crew', 'Day 14+', $b$An upgrade once the agent is live and working well, offered at or after the check-in, never before. The agent then emails as `kira@theirdomain.com` instead of our address.
- **The client (or their IT, about 15 minutes):** a forwarding alias on their domain to the agent's current address (a free group or alias in Google Workspace or Microsoft 365), plus 3–4 DNS records we send them (SPF, DKIM, DMARC) so the mail doesn't land in spam.
- **Us:** verify their domain with our sending service, set the agent's public address, and send a test email to Jan before switching.
- Ask once, in one email with everything they need. If they'd rather not, the agent keeps its current address.$b$, 'seed'
  FROM anchor
  RETURNING id, position
)
INSERT INTO playbook_changes (playbook, step_id, action, title, by_email, after)
SELECT 'onboarding', id, 'added', 'Offer their own email address', 'seed', jsonb_build_object('position', position) FROM added;
