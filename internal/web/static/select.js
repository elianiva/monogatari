// Replaces every <select> with a styled listbox. The native select stays in
// the DOM, hidden, so Datastar's data-bind and data-on:change keep working:
// picking an option sets select.value and fires input and change, and a
// signal that sets select.value updates the button.

const valueProp = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
const indexProp = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "selectedIndex");

function enhance(select) {
  const box = document.createElement("div");
  box.className = "sel";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "sel-btn";
  btn.setAttribute("aria-haspopup", "listbox");
  btn.setAttribute("aria-expanded", "false");
  const list = document.createElement("ul");
  list.className = "sel-list";
  list.setAttribute("role", "listbox");
  list.tabIndex = -1;
  select.before(box);
  box.append(select, btn, list);
  select.tabIndex = -1;
  select.setAttribute("aria-hidden", "true");

  let active = -1, sig = "", typed = "", typedAt = 0;

  // "Kore · Firm" shows the part after the dot as a muted hint.
  const label = (o) => {
    const [main, hint] = o.text.split(" · ");
    return hint ? `<span>${esc(main)}</span><small>${esc(hint)}</small>` : `<span>${esc(main)}</span>`;
  };

  function sync() {
    const opts = [...select.options];
    const next = opts.map((o) => o.value + "\u0000" + o.text).join("\u0001");
    if (next !== sig) {
      sig = next;
      list.innerHTML = opts.map((o, i) => `<li role="option" data-i="${i}">${label(o)}</li>`).join("");
    }
    const i = indexProp.get.call(select);
    const o = opts[i];
    const html = o ? label(o) : "";
    if (btn.innerHTML !== html) btn.innerHTML = html;
    btn.classList.toggle("placeholder", !o || o.value === "");
    if (btn.disabled !== select.disabled) btn.disabled = select.disabled;
    [...list.children].forEach((li, j) => li.setAttribute("aria-selected", j === i ? "true" : "false"));
  }

  function highlight(i) {
    const items = list.children;
    if (!items.length) return;
    active = Math.max(0, Math.min(items.length - 1, i));
    [...items].forEach((li, j) => li.classList.toggle("active", j === active));
    items[active].scrollIntoView({ block: "nearest" });
  }

  function open() {
    if (select.disabled || box.classList.contains("open")) return;
    sync();
    const room = window.innerHeight - btn.getBoundingClientRect().bottom;
    box.classList.toggle("up", room < 280 && btn.getBoundingClientRect().top > room);
    box.classList.add("open");
    btn.setAttribute("aria-expanded", "true");
    highlight(indexProp.get.call(select));
    list.focus({ preventScroll: true });
  }

  function close(refocus) {
    if (!box.classList.contains("open")) return;
    box.classList.remove("open");
    btn.setAttribute("aria-expanded", "false");
    if (refocus) btn.focus();
  }

  function choose(i) {
    if (i !== indexProp.get.call(select)) {
      indexProp.set.call(select, i);
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
    sync();
    close(true);
  }

  // Signals write select.value directly, which fires no event.
  Object.defineProperty(select, "value", {
    configurable: true,
    get() { return valueProp.get.call(this); },
    set(v) { valueProp.set.call(this, v); sync(); },
  });
  Object.defineProperty(select, "selectedIndex", {
    configurable: true,
    get() { return indexProp.get.call(this); },
    set(v) { indexProp.set.call(this, v); sync(); },
  });

  btn.addEventListener("click", () => (box.classList.contains("open") ? close(true) : open()));
  btn.addEventListener("keydown", (e) => {
    if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) { e.preventDefault(); open(); }
  });
  list.addEventListener("pointermove", (e) => {
    const li = e.target.closest("li");
    if (li) highlight(+li.dataset.i);
  });
  list.addEventListener("click", (e) => {
    const li = e.target.closest("li");
    if (li) choose(+li.dataset.i);
  });
  list.addEventListener("keydown", (e) => {
    const n = list.children.length;
    switch (e.key) {
      case "ArrowDown": highlight(active + 1); break;
      case "ArrowUp": highlight(active - 1); break;
      case "Home": highlight(0); break;
      case "End": highlight(n - 1); break;
      case "Enter": case " ": choose(active); break;
      case "Escape": close(true); break;
      case "Tab": close(false); return;
      default:
        if (e.key.length !== 1) return;
        typed = (Date.now() - typedAt < 600 ? typed : "") + e.key.toLowerCase();
        typedAt = Date.now();
        const hit = [...select.options].findIndex((o) => o.text.toLowerCase().startsWith(typed));
        if (hit >= 0) highlight(hit);
    }
    e.preventDefault();
  });
  box.addEventListener("focusout", (e) => { if (!box.contains(e.relatedTarget)) close(false); });

  select.addEventListener("change", sync);
  new MutationObserver(sync).observe(select, { childList: true, subtree: true, attributes: true, characterData: true });
  sync();
}

function esc(s) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

function scan() {
  for (const s of document.querySelectorAll("select:not([multiple])")) {
    if (!s.parentElement.classList.contains("sel")) enhance(s);
  }
}

// Datastar patches HTML in later (for example the Discord pickers), so new selects get enhanced too.
new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });
scan();
