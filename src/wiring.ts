// Outbound wiring shared by the server and admin scripts, so a message sent from
// `npm run onboard` goes out exactly as one sent by the server would.
import type { Config } from './config.js';
import { createSendMessage, withDebugLabels, type SendMessage } from './channels/index.js';
import { createTwilioSender } from './channels/twilio.js';
import { createCloudflareEmailSender } from './channels/cloudflare-email.js';

export function buildSendMessage(config: Config, env: NodeJS.ProcessEnv = process.env): SendMessage {
  const only = (env.DEBUG_LABELS_FOR ?? '').split(',').map((a) => a.trim()).filter(Boolean);
  return withDebugLabels(
    createSendMessage({
      sms: createTwilioSender(config.twilioAccountSid, config.twilioAuthToken),
      ...(config.cloudflareAccountId && config.cloudflareEmailToken
        ? { email: createCloudflareEmailSender(config.cloudflareAccountId, config.cloudflareEmailToken) }
        : {}),
    }),
    env.DEBUG_LABELS === 'true',
    only,
  );
}
