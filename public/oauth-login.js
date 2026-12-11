// SPDX-License-Identifier: AGPL-3.0-only
// Password sign-in on the MCP connector page (a file, not inline, so CSP can forbid inline scripts)
document.getElementById("f").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const r = await fetch("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: document.getElementById("u").value, password: document.getElementById("p").value })
  });
  if (r.ok) {
    location.reload();
  } else {
    const j = await r.json().catch(() => ({}));
    document.getElementById("e").textContent = j.error || "Sign-in failed.";
  }
});
