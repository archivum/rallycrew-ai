// Every Claude call goes through one createMessage. This wrapper writes what each call cost
// to usage_events, so the console can show cost per agent and per client.
import type Anthropic from '@anthropic-ai/sdk';
import type { Store } from '../store/types.js';
import { claudeCost } from './prices.js';

/** Who a call was for, so its cost lands on the right client and agent. */
export interface UsageContext {
  clientId: string;
  agentId: string | null;
  conversationId?: string | null;
  /** What the call was for, e.g. 'reply', 'revise_approval'. */
  purpose: string;
}

type Create = (params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming) => Promise<Anthropic.Beta.BetaMessage>;

export function withUsageRecording(
  create: Create,
  store: Pick<Store, 'recordUsage'>,
  onError: (err: unknown, ctx: UsageContext) => void,
) {
  return async (params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming, ctx?: UsageContext): Promise<Anthropic.Beta.BetaMessage> => {
    const response = await create(params);
    if (ctx) {
      const c = claudeCost(response, params.model);
      // A failed write must never lose the reply: log it and carry on.
      await store.recordUsage({
        clientId: ctx.clientId, agentId: ctx.agentId, conversationId: ctx.conversationId ?? null, purpose: ctx.purpose,
        model: c.model, inputTokens: c.inputTokens, outputTokens: c.outputTokens, cacheWriteTokens: c.cacheWriteTokens, cacheReadTokens: c.cacheReadTokens, costUsd: c.usd,
      }).catch((err) => onError(err, ctx));
    }
    return response;
  };
}
