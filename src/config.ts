function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var ${name}`);
  return value;
}

const list = (v: string | undefined) => (v ?? '').split(',').map((a) => a.trim().toLowerCase()).filter(Boolean);

export interface Config {
  port: number;
  databaseUrl: string;
  publicBaseUrl: string;
  twilioAccountSid: string;
  twilioAuthToken: string;
  anthropicModel: string;
  replyDelayMs: number;
  replyMaxWaitMs: number;
  /** Email is unset until Milestone 4's Cloudflare setup is done; SMS keeps working without it. */
  emailWebhookSecret: string | null;
  cloudflareAccountId: string | null;
  cloudflareEmailToken: string | null;
  /** Signs console session cookies. Unset disables /console. */
  consoleSecret: string | null;
  consoleAdmins: string[];
  digestTo: string[];
}

export function loadConfig(): Config {
  return {
    port: Number(process.env.PORT ?? 3000),
    databaseUrl: required('DATABASE_URL'),
    // Twilio signs the public URL it called, not the internal one Railway forwards to.
    publicBaseUrl: required('PUBLIC_BASE_URL').replace(/\/+$/, ''),
    twilioAccountSid: required('TWILIO_ACCOUNT_SID'),
    twilioAuthToken: required('TWILIO_AUTH_TOKEN'),
    // The Anthropic SDK reads ANTHROPIC_API_KEY itself; fail fast if it's missing.
    anthropicModel: (required('ANTHROPIC_API_KEY'), required('ANTHROPIC_MODEL')),
    replyDelayMs: Number(process.env.REPLY_DELAY_MS ?? 8000),
    replyMaxWaitMs: Number(process.env.REPLY_MAX_WAIT_MS ?? 30000),
    emailWebhookSecret: process.env.EMAIL_WEBHOOK_SECRET || null,
    cloudflareAccountId: process.env.CLOUDFLARE_ACCOUNT_ID || null,
    cloudflareEmailToken: process.env.CLOUDFLARE_EMAIL_TOKEN || null,
    consoleSecret: process.env.CONSOLE_SECRET || null,
    consoleAdmins: list(process.env.CONSOLE_ADMINS),
    digestTo: list(process.env.DIGEST_TO),
  };
}
