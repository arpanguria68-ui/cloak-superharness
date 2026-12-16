// SPDX-License-Identifier: AGPL-3.0-only
// The public front page: the swap example in the first screen, the list of kinds, and the request form.
// The example runs here and sends nothing; the stand-ins shown are ones Swaparang itself gave these values.
document.documentElement.classList.add("js");
document.addEventListener("DOMContentLoaded", () => {
  const $ = (id) => document.getElementById(id);

  // ---------- the example ----------
  const PEOPLE = ["Diya Gupta", "Arjun Mehta", "Kavya Reddy", "Rohan Iyer", "Ananya Joshi", "Vikram Rao", "Isha Kapoor", "Dev Malhotra"];
  const nameBox = $("dName");
  const mailBox = $("dMail");
  const standInFor = (name) => {
    if (name === nameBox.defaultValue) return PEOPLE[0];
    let h = 7;
    for (const c of name.toLowerCase()) h = (h * 31 + c.codePointAt(0)) >>> 0;
    const pick = PEOPLE[h % PEOPLE.length];
    return pick.toLowerCase() === name.toLowerCase() ? PEOPLE[(h + 1) % PEOPLE.length] : pick; // never the person's own name
  };
  const put = (sel, text) => {
    const el = document.querySelector(sel);
    if (el.textContent === text) return;
    el.textContent = text;
    el.classList.remove("swapped");
    void el.offsetWidth; // restart the animation
    el.classList.add("swapped");
  };
  const fit = (box) => {
    if (!CSS.supports("field-sizing", "content")) box.style.width = `${Math.max(5, box.value.length) + 2}ch`;
  };
  const swap = () => {
    const name = nameBox.value.trim() || nameBox.defaultValue;
    const fake = standInFor(name);
    put('[data-fake="name"]', fake);
    put('[data-fake="mail"]', `${fake.toLowerCase().replace(" ", ".")}@example.in`);
    document.querySelector('[data-real="name"]').textContent = name;
    document.querySelector('[data-real="mail"]').textContent = mailBox.value.trim() || mailBox.defaultValue;
    fit(nameBox);
    fit(mailBox);
  };
  for (const box of [nameBox, mailBox]) {
    box.addEventListener("input", swap);
    box.addEventListener("blur", () => {
      if (!box.value.trim()) box.value = box.defaultValue;
      swap();
    });
  }
  swap();

  // ---------- what it swaps: one open at a time ----------
  const kinds = [...document.querySelectorAll("#swapList button")];
  for (const b of kinds) b.addEventListener("click", () => kinds.forEach((k) => k.setAttribute("aria-expanded", String(k === b))));

  // ---------- setup snippets show this server's own address ----------
  for (const el of document.querySelectorAll("[data-origin]")) el.textContent = location.origin;

  // ---------- the accuracy graph: slide or point to read every line at one place ----------
  const at = $("tradeAt");
  const plot = document.querySelector("#trade .plot");
  const readAt = (x) => {
    at.value = x;
    $("tradeN").textContent = x;
    plot.querySelector(".at").style.left = `${(100 * x) / at.max}%`;
    const counts = [];
    for (const li of document.querySelectorAll("#trade .key li")) {
      const text = `${li.dataset.best.split(" ")[x]} of 54`;
      li.querySelector("b").textContent = text;
      counts.push(`${li.childNodes[1].textContent.trim()} ${text}`);
    }
    at.setAttribute("aria-valuetext", `${x} ordinary words hidden: ${counts.join(", ")}`);
  };
  at.addEventListener("input", () => readAt(+at.value));
  plot.addEventListener("pointermove", (e) => {
    const r = plot.getBoundingClientRect();
    readAt(Math.max(0, Math.min(+at.max, Math.round(((e.clientX - r.left) / r.width) * at.max))));
  });
  readAt(+at.value);

  // ---------- things arrive once as they come into view ----------
  const io = new IntersectionObserver(
    (seen) => {
      for (const e of seen) {
        if (!e.isIntersecting) continue;
        io.unobserve(e.target);
        e.target.classList.add("is-in");
        setTimeout(() => e.target.classList.add("is-done"), 1200);
      }
    },
    { rootMargin: "0px 0px 12% 0px" }
  );
  for (const el of document.querySelectorAll("[data-reveal]")) io.observe(el);

  // ---------- request access ----------
  const form = $("accessForm");
  const status = $("aStatus");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = form.querySelector("button");
    button.disabled = true;
    status.textContent = "Sending…";
    try {
      const res = await fetch(form.action, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(Object.fromEntries(new FormData(form)))
      });
      if (res.ok) {
        status.textContent = "";
        form.reset();
        $("asked").classList.add("is-on");
        $("asked").focus();
        return;
      }
      const data = await res.json().catch(() => ({}));
      status.textContent = data.error || "That didn't work. Try again in a minute.";
      if (res.status === 400) $("aEmail").focus();
    } catch {
      status.textContent = "Can't reach the server. Check your connection and try again.";
    } finally {
      button.disabled = false;
    }
  });
});
