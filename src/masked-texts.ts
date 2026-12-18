// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A chat or agent sends its whole history again with every step. Checking all of it each time took
 * seconds per step in a long one, so a text's masked form is kept and used again, as long as the vault
 * has learned nothing since that could be in it: a new value sharing no word with the text cannot
 * change its result. Kept in memory only, per vault, under a keyed hash of the text.
 */
import crypto from "node:crypto";
import { valueTokens, type SwaparangState, type Vault } from "./cache.js";
import { activeProfiles } from "./compliance.js";
import { healthRulesKey } from "./health.js";
import { encodeWithTables, generalisedValues } from "./text-tables.js";

interface Entry {
  cloaked: string;
  matchCount: number;
  /** how much the vault knew when this was made */
  known: number;
  generalised: number;
}

interface Store {
  entries: Map<string, Entry>;
  chars: number;
  /** the vault's `resets` these entries belong to */
  resets: number;
  key: Buffer;
  /** words of the values learned since a given point, worked out once per point */
  learned?: { from: string; tokens: Set<string>; whole: string[] };
}

const MAX_CHARS = 20_000_000;
const stores = new WeakMap<Vault, Store>();

function storeOf(vault: Vault): Store {
  let s = stores.get(vault);
  if (!s || s.resets !== vault.resets) stores.set(vault, (s = { entries: new Map(), chars: 0, resets: vault.resets, key: crypto.randomBytes(32) }));
  return s;
}

function stillGood(text: string, e: Entry, state: SwaparangState, store: Store): boolean {
  const size = state.vault.size();
  const general = generalisedValues(state);
  if (e.known === size && e.generalised === general.length) return true;
  const from = `${e.known}:${size}:${e.generalised}:${general.length}`;
  if (store.learned?.from !== from) {
    const tokens = new Set<string>();
    const whole: string[] = [];
    for (const real of [...state.vault.realsSince(e.known), ...general.slice(e.generalised)]) {
      const t = valueTokens(real);
      for (const x of t) tokens.add(x);
      // no word of three letters or digits in a script we split ("Al", Tamil): looked for as it is
      if (!t.length && real.trim()) whole.push(real.trim().toLowerCase());
    }
    store.learned = { from, tokens, whole };
  }
  const { tokens, whole } = store.learned;
  if (valueTokens(text).some((t) => tokens.has(t))) return false;
  if (!whole.length) return true;
  const lower = text.toLowerCase();
  return !whole.some((w) => lower.includes(w));
}

/** encodeWithTables for text that will be sent again */
export async function encodeRepeated(text: string, state: SwaparangState, opts?: { maxRows?: number }): Promise<{ cloaked: string; matchCount: number }> {
  const store = storeOf(state.vault);
  const id = crypto
    .createHmac("sha256", store.key)
    .update(`${opts?.maxRows ?? ""}|${activeProfiles().join()}|${healthRulesKey()}|`)
    .update(text)
    .digest("base64");
  const hit = store.entries.get(id);
  if (hit) {
    store.entries.delete(id);
    if (stillGood(text, hit, state, store)) {
      hit.known = state.vault.size();
      hit.generalised = generalisedValues(state).length;
      store.entries.set(id, hit); // newest last
      return { cloaked: hit.cloaked, matchCount: hit.matchCount };
    }
    store.chars -= hit.cloaked.length;
  }
  // noted before the work: what it adds itself, or another request adds meanwhile, is checked next time
  const known = state.vault.size();
  const generalised = generalisedValues(state).length;
  const out = await encodeWithTables(text, state, opts);
  if (stores.get(state.vault) !== store || state.vault.resets !== store.resets) return out; // the vault was cleared meanwhile
  const old = store.entries.get(id);
  if (old) store.chars -= old.cloaked.length;
  store.entries.delete(id);
  store.entries.set(id, { cloaked: out.cloaked, matchCount: out.matchCount, known, generalised });
  store.chars += out.cloaked.length;
  for (const [k, e] of store.entries) {
    if (store.chars <= MAX_CHARS) break;
    store.entries.delete(k);
    store.chars -= e.cloaked.length;
  }
  return out;
}
