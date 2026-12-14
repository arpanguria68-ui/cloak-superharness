// SPDX-License-Identifier: AGPL-3.0-only
// Password sign-in on the MCP connector page (a file, not inline, so CSP can forbid inline scripts)
document.getElementById("f")?.addEventListener("submit", async (ev) => {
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

// First sign-in with a temporary password: choose your own, then go on to the consent page
document.getElementById("n")?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const next = document.getElementById("n1").value;
  const err = document.getElementById("e");
  if (next !== document.getElementById("n2").value) {
    err.textContent = "Passwords don't match.";
    return;
  }
  const r = await fetch("/api/auth/password", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next }) });
  if (r.ok) {
    location.reload();
    return;
  }
  const j = await r.json().catch(() => ({}));
  err.textContent = j.error || "Couldn't save the password. Try again.";
});
