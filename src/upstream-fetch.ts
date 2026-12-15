// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";

/**
 * Inside a container, "127.0.0.1" may mean the container itself (a model server started in the same
 * container, as in GitHub Codespaces and dev containers) or the machine that runs Docker (LM Studio
 * on the host, reached as host.docker.internal). Swaparang can't tell which from the address, so it tries
 * the address as given first and host.docker.internal second, then remembers which one answered.
 */
export const IN_DOCKER = fs.existsSync("/.dockerenv") || /host\.docker\.internal/i.test(process.env.LMSTUDIO_BASE_URL ?? "");

const LOOPBACK = /^(https?:\/\/)(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i;

export function toDockerHost(url: string, inDocker = IN_DOCKER): string {
  return inDocker ? url.replace(LOOPBACK, "$1host.docker.internal") : url;
}

/** origin as configured -> origin that answered last time */
const route = new Map<string, string>();

/** fetch to a model server; in a container, a loopback address falls back to host.docker.internal */
export async function fetchUpstream(url: string, init: RequestInit = {}, opts?: { inDocker?: boolean; fetchImpl?: typeof fetch }): Promise<Response> {
  const doFetch = opts?.fetchImpl ?? fetch;
  const alt = toDockerHost(url, opts?.inDocker ?? IN_DOCKER);
  if (alt === url) return doFetch(url, init);
  const origin = new URL(url).origin;
  const known = route.get(origin);
  const tries = known ? [known + url.slice(origin.length)] : [url, alt];
  let lastError: unknown;
  for (const u of tries) {
    try {
      const res = await doFetch(u, init);
      route.set(origin, new URL(u).origin);
      return res;
    } catch (e) {
      if (init.signal?.aborted) throw e; // cancelled or timed out: don't try the other address
      lastError = e;
    }
  }
  route.delete(origin); // the remembered address stopped answering: try both next time
  throw lastError;
}
