// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Turns at a small local model. It answers one question (or a few) at a time, and a long message asks
 * dozens; first come first served, one person's long message would hold up everyone behind it. Here
 * each person has a line of their own and the lines take turns, one question each, so a short message
 * gets through while a long one is still being checked.
 *
 * Who is asking comes from runFor(), set where a request's person is known. Questions asked outside
 * it share one line.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const person = new AsyncLocalStorage<string>();

/** Run fn for this person: the model questions it leads to wait in their line */
export function runFor<T>(who: string, fn: () => T): T {
  return person.run(who, fn);
}

/** The person set by runFor, or "" outside it */
export const whoIsAsking = (): string => person.getStore() ?? "";

export type Turns = <T>(job: () => Promise<T>) => Promise<T>;

/** Runs at most n jobs at once; the rest wait, and the people waiting take turns */
export function fairTurns(n: number): Turns {
  let active = 0;
  // one line per waiting person; the first line in the map goes next
  const lines = new Map<string, Array<() => void>>();
  return async (job) => {
    if (active < n) active++;
    else {
      const who = whoIsAsking();
      await new Promise<void>((go) => {
        const line = lines.get(who);
        if (line) line.push(go);
        else lines.set(who, [go]);
      });
    }
    try {
      return await job();
    } finally {
      const next = lines.entries().next();
      if (next.done) active--;
      else {
        // the place passes straight to the next person, who then goes to the back
        const [who, line] = next.value;
        lines.delete(who);
        const go = line.shift()!;
        if (line.length) lines.set(who, line);
        go();
      }
    }
  };
}

const shared = new Map<string, Turns>();

/** The turns at one model, shared by everything in this process that asks it (accounts and guests) */
export function turnsAt(model: string, n: number): Turns {
  const key = `${n} ${model}`;
  let turns = shared.get(key);
  if (!turns) shared.set(key, (turns = fairTurns(n)));
  return turns;
}
