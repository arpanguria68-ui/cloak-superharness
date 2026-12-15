// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Fair share of the slow checks: at most `perOwner` of one person's requests are being checked
 * (decision model, text model, OCR) at once; the rest wait their turn, first come first served.
 * The models answer one question at a time on a small server, so without this one person pasting a
 * big file or running a script fills the queue and everyone else waits behind it.
 *
 * A request that waits longer than `waitMs`, or arrives when `maxWaiting` of that person's requests
 * are already waiting, is refused (HTTP 429) instead of piling up.
 *
 *   SWAPARANG_USER_CONCURRENCY   requests per person checked at once (default 2; 0 = no limit)
 *   SWAPARANG_USER_QUEUE         requests per person allowed to wait (default 10)
 */

export class GateBusyError extends Error {}

interface Lane {
  running: number;
  waiting: Array<() => void>;
}

export class OwnerGate {
  private lanes = new Map<string, Lane>();

  constructor(
    readonly perOwner = 2,
    readonly maxWaiting = 10,
    readonly waitMs = 60_000
  ) {}

  /** Wait for a turn; call the returned function when done (more than once is fine) */
  async enter(owner: string): Promise<() => void> {
    let lane = this.lanes.get(owner);
    if (!lane) this.lanes.set(owner, (lane = { running: 0, waiting: [] }));
    const l = lane;
    if (l.running >= this.perOwner) {
      if (l.waiting.length >= this.maxWaiting) throw new GateBusyError(`Too many of your requests are waiting (${this.maxWaiting}). Wait for some to finish.`);
      await new Promise<void>((resolve, reject) => {
        const go = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          const i = l.waiting.indexOf(go);
          if (i >= 0) l.waiting.splice(i, 1);
          reject(new GateBusyError(`Your earlier requests are still being checked; this one waited ${Math.round(this.waitMs / 1000)} s. Try again shortly.`));
        }, this.waitMs);
        l.waiting.push(go);
      });
    }
    l.running++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      l.running--;
      const next = l.waiting.shift();
      if (next) next();
      else if (l.running === 0) this.lanes.delete(owner);
    };
  }

  /** requests being checked and waiting, for one person */
  load(owner: string): { running: number; waiting: number } {
    const l = this.lanes.get(owner);
    return { running: l?.running ?? 0, waiting: l?.waiting.length ?? 0 };
  }
}

export function ownerGateFromEnv(env = process.env): OwnerGate | undefined {
  const per = env.SWAPARANG_USER_CONCURRENCY?.trim() ? Number(env.SWAPARANG_USER_CONCURRENCY) : 2;
  if (!Number.isInteger(per) || per < 0) throw new Error("SWAPARANG_USER_CONCURRENCY must be a whole number (0 = no limit).");
  if (per === 0) return undefined;
  const queue = env.SWAPARANG_USER_QUEUE?.trim() ? Number(env.SWAPARANG_USER_QUEUE) : 10;
  if (!Number.isInteger(queue) || queue < 0) throw new Error("SWAPARANG_USER_QUEUE must be a whole number.");
  return new OwnerGate(per, queue);
}
