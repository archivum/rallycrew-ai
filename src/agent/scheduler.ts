import type { FastifyBaseLogger } from 'fastify';
import type { InboundJob } from './handle-inbound.js';

export interface SchedulerOptions {
  /** Quiet period: the agent runs once the sender has been silent this long. */
  delayMs: number;
  /** Upper bound on waiting since the first unanswered text, so a long burst still gets an answer. */
  maxWaitMs: number;
  run: (job: InboundJob, log: FastifyBaseLogger) => Promise<void>;
}

interface Slot {
  job: InboundJob;
  log: FastifyBaseLogger;
  firstAt: number;
  timer: NodeJS.Timeout | null;
  running: Promise<void> | null;
  /** A text arrived while the agent was running: run once more afterwards. */
  dirty: boolean;
}

/**
 * Coalesces staggered texts per conversation. The agent reads the whole conversation
 * history, so it only needs to run once per burst, on the latest job.
 * State is in memory: correct for a single replica. Moving to several replicas needs
 * this in Postgres (a pending-jobs row per conversation plus an advisory lock).
 */
export class ConversationScheduler {
  private slots = new Map<string, Slot>();

  constructor(private opts: SchedulerOptions) {}

  schedule(job: InboundJob, log: FastifyBaseLogger): void {
    const key = job.conversationId;
    const now = Date.now();
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { job, log, firstAt: now, timer: null, running: null, dirty: false };
      this.slots.set(key, slot);
    } else {
      slot.job = job;
      slot.log = log;
    }
    if (slot.running) {
      slot.dirty = true;
      return;
    }
    this.arm(key, slot);
  }

  private arm(key: string, slot: Slot) {
    if (slot.timer) clearTimeout(slot.timer);
    const wait = Math.max(0, Math.min(this.opts.delayMs, slot.firstAt + this.opts.maxWaitMs - Date.now()));
    slot.timer = setTimeout(() => this.fire(key), wait);
  }

  private fire(key: string) {
    const slot = this.slots.get(key);
    if (!slot || slot.running) return;
    slot.timer = null;
    const { job, log } = slot;
    slot.running = this.opts
      .run(job, log)
      .catch((err) => log.error({ err, conversationId: key }, 'scheduled agent run failed'))
      .finally(() => {
        slot.running = null;
        if (slot.dirty) {
          // Texts came in mid-run: answer them after a fresh quiet period.
          slot.dirty = false;
          slot.firstAt = Date.now();
          this.arm(key, slot);
        } else {
          this.slots.delete(key);
        }
      });
  }

  /** For shutdown: answer everything that is waiting now, then wait for all runs. */
  async drain(): Promise<void> {
    while (this.slots.size) {
      for (const [key, slot] of this.slots) {
        if (slot.timer) {
          clearTimeout(slot.timer);
          slot.timer = null;
          this.fire(key);
        }
      }
      await Promise.allSettled([...this.slots.values()].map((s) => s.running));
      // Drop slots that finished without new work; loop if a run re-armed one.
      for (const [key, slot] of this.slots) if (!slot.running && !slot.timer) this.slots.delete(key);
    }
  }
}
