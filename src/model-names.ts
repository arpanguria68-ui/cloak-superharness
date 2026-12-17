// SPDX-License-Identifier: AGPL-3.0-only
import { fetchUpstream } from "./upstream-fetch.js";

/** Model names compared without case, spaces, hyphens, dots or underscores */
export const modelKey = (s: string) => s.toLowerCase().replace(/[\s_.\-]+/g, "");

/** The listed model a name stands for: a site shows "vendor/Model 2 Small" for "vendor/model-2-small". */
export function matchModel(asked: string, ids: string[]): string | undefined {
  if (ids.includes(asked)) return asked;
  const same = ids.filter((id) => modelKey(id) === modelKey(asked));
  return same.length === 1 ? same[0] : undefined;
}

/** The service's own model list; empty when it has none or can't be reached */
export async function upstreamModels(base: string, headers: Record<string, string>, signal?: AbortSignal): Promise<string[]> {
  try {
    const limit = AbortSignal.timeout(5000);
    const r = await fetchUpstream(`${base}/models`, { headers, signal: signal ? AbortSignal.any([signal, limit]) : limit });
    if (!r.ok) return [];
    const j = (await r.json()) as { data?: Array<{ id?: string }> };
    return (j.data ?? []).map((m) => String(m.id ?? "")).filter(Boolean);
  } catch {
    return [];
  }
}

/** connection + name asked for -> the listed id that worked */
const learned = new Map<string, string>();

export interface ModelReply {
  up: Response;
  /** the model the service was asked for in the end */
  model: string;
  /** for the person, when the service doesn't know the model */
  hint?: string;
}

/**
 * POST a request; when the service refuses the model, look the name up in its list and, if it is one of
 * those written another way, ask once more with the listed id. Costs nothing while the name is right.
 */
export async function postWithModel(connId: string, url: string, base: string, headers: Record<string, string>, body: Record<string, unknown>, signal: AbortSignal): Promise<ModelReply> {
  const asked = String(body.model ?? "");
  const memo = `${connId}\n${asked}`;
  const post = (model: string) => fetchUpstream(url, { method: "POST", headers, body: JSON.stringify({ ...body, model }), signal });
  const sent = learned.get(memo) ?? asked;
  const up = await post(sent);
  if (up.status !== 404 && up.status !== 400) return { up, model: sent };
  learned.delete(memo);
  const ids = await upstreamModels(base, headers, signal);
  const id = matchModel(asked, ids);
  if (id && id !== sent) {
    await up.body?.cancel().catch(() => {});
    const again = await post(id);
    if (again.ok) {
      if (learned.size > 5000) learned.clear();
      learned.set(memo, id);
    }
    return { up: again, model: id, hint: again.status === 404 ? cantChat(id) : undefined };
  }
  if (up.status !== 404 || !ids.length) return { up, model: sent };
  return { up, model: sent, hint: id ? cantChat(id) : `It has no model called "${asked}". Choose one from its model list.` };
}

const cantChat = (id: string) => `"${id}" is on its model list, but it didn't accept a chat with it. Choose another model.`;
