import twilio from 'twilio';

export function isValidTwilioSignature(
  authToken: string,
  signature: string | undefined,
  url: string,
  params: Record<string, string>,
): boolean {
  if (!signature) return false;
  return twilio.validateRequest(authToken, signature, url, params);
}

export type AuthTokenResolver = (accountSid: string) => Promise<string | null>;

/**
 * Twilio signs a webhook with the auth token of the account that owns the number.
 * Numbers live in per-client subaccounts, so look up the subaccount's token with the
 * parent credentials (this also proves the subaccount belongs to us) and cache it.
 */
export function createAuthTokenResolver(parentSid: string, parentToken: string): AuthTokenResolver {
  const parent = twilio(parentSid, parentToken);
  const cache = new Map<string, string>();
  return async (accountSid) => {
    if (accountSid === parentSid) return parentToken;
    if (!/^AC[0-9a-f]{32}$/i.test(accountSid)) return null;
    const cached = cache.get(accountSid);
    if (cached) return cached;
    try {
      const account = await parent.api.v2010.accounts(accountSid).fetch();
      if (account.ownerAccountSid !== parentSid) return null;
      cache.set(accountSid, account.authToken);
      return account.authToken;
    } catch {
      return null;
    }
  };
}
