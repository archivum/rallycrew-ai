// Outbound wiring shared by the server and admin scripts, so a message sent from
// `npm run onboard` goes out exactly as one sent by the server would.
import type { Config } from './config.js';
import { createSendMessage, withDebugLabels, withOversightCopy, type SendMessage } from './channels/index.js';
import { createTwilioSender } from './channels/twilio.js';
import { createCloudflareEmailSender } from './channels/cloudflare-email.js';
import { withPersona } from './channels/persona.js';
import type { Store } from './store/types.js';

/** Labels go on first (outermost), so the photo signature wraps the labelled text. */
export function buildSendMessage(config: Config, store: Store, env: NodeJS.ProcessEnv = process.env): SendMessage {
  const only = (env.DEBUG_LABELS_FOR ?? '').split(',').map((a) => a.trim()).filter(Boolean);
  const adapters = createSendMessage({
    sms: createTwilioSender(config.twilioAccountSid, config.twilioAuthToken),
    ...(config.cloudflareAccountId && config.cloudflareEmailToken
      ? { email: createCloudflareEmailSender(config.cloudflareAccountId, config.cloudflareEmailToken) }
      : {}),
  });
  return withDebugLabels(
    withPersona(withOversightCopy(adapters, (env.EMAIL_OVERSIGHT_BCC ?? '').split(',')), { store, baseUrl: config.publicBaseUrl.replace(/\/$/, '') }),
    env.DEBUG_LABELS === 'true',
    only,
  );
}

/** Platform email (console sign-in links, the digest): no persona, no oversight copy. Null without Cloudflare. */
export function buildSystemEmail(config: Config): SendMessage | null {
  if (!config.cloudflareAccountId || !config.cloudflareEmailToken) return null;
  return createSendMessage({ email: createCloudflareEmailSender(config.cloudflareAccountId, config.cloudflareEmailToken) });
}
