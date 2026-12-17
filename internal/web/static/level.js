// <soda-level value="4"> is the level picker: a soda bottle on its side. Drag the marble, use the
// arrow keys, or tap a JLPT level; the soda fills behind the marble and takes that level's color.
// value is a step from 0 (Low N5) to 14 (High N1), or its label ("Mid N4"). When the marble lands
// on a new step, the element fires a bubbling "change" event with detail {index, label}.
// It builds its own parts, so it carries data-ignore-morph to keep Datastar patches off them.

const levels = ["N5", "N4", "N3", "N2", "N1"];
const parts = ["Low", "Mid", "High"];
const flavors = ["green", "blue", "yellow", "orange", "purple"];
const label = (n) => `${parts[n % 3]} ${levels[Math.floor(n / 3)]}`;

// Accepts a step number, a step label, or a bare JLPT level (its middle step), like game.LevelIndex.
function stepOf(v) {
  if (/^\d+$/.test(v ?? "")) return Math.min(14, +v);
  const i = Array.from({ length: 15 }, (_, n) => label(n)).indexOf(v);
  if (i >= 0) return i;
  const g = levels.indexOf(v);
  return g >= 0 ? g * 3 + 1 : 0;
}

class SodaLevel extends HTMLElement {
  connectedCallback() {
    if (this.soda) return;
    this.setAttribute("data-ignore-morph", "");
    this.innerHTML = `<div class="soda-label"></div>
      <div class="soda" role="slider" tabindex="0" aria-label="Level" aria-valuemin="0" aria-valuemax="14">
        <div class="soda-track">${Array.from({ length: 15 }, (_, i) =>
          `<i class="soda-dot" style="--i:${i};--s:${6 + i * 0.55}px"></i>`).join("")}
          <div class="soda-rail"><div class="soda-fill"></div></div><span class="marble"></span></div>
      </div>
      <div class="soda-groups">${levels.map((g, i) =>
        `<button type="button" style="--i:${i * 3 + 1}" data-g="${i}">${g}</button>`).join("")}</div>`;
    this.soda = this.querySelector(".soda");
    this.track = this.querySelector(".soda-track");
    this.marble = this.querySelector(".marble");
    this.text = this.querySelector(".soda-label");
    this.step = stepOf(this.getAttribute("value"));
    this.shown = this.step;
    this.settle(this.step, false);
    this.text.textContent = label(this.step);

    const s = this.soda;
    s.onpointerdown = (e) => { s.setPointerCapture(e.pointerId); s.classList.add("drag"); s.onpointermove(e); };
    s.onpointermove = (e) => {
      if (!s.classList.contains("drag")) return;
      const t = this.tAt(e.clientX);
      s.style.setProperty("--t", t);
      this.paint(Math.round(t * 14));
    };
    s.onpointerup = s.onpointercancel = (e) => {
      if (!s.classList.contains("drag")) return;
      s.classList.remove("drag");
      this.settle(Math.round(this.tAt(e.clientX) * 14), true);
    };
    s.onkeydown = (e) => {
      const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 3, PageDown: -3 }[e.key];
      if (step) this.settle(this.step + step, true);
      else if (e.key === "Home") this.settle(0, true);
      else if (e.key === "End") this.settle(14, true);
      else return;
      e.preventDefault();
    };
    // A level jumps to its middle step.
    this.querySelector(".soda-groups").onclick = (e) => {
      if (e.target.dataset.g) this.settle(+e.target.dataset.g * 3 + 1, true);
    };
  }

  tAt(x) {
    const r = this.track.getBoundingClientRect();
    return Math.max(0, Math.min(1, (x - r.left - 22) / (r.width - 44)));
  }

  // Paints the label, color, and bubbles for step n. The marble follows the pointer separately.
  paint(n) {
    const f = flavors[Math.floor(n / 3)];
    this.style.setProperty("--lc", `var(--${f})`);
    this.style.setProperty("--lcd", `var(--${f}-dark)`);
    this.style.setProperty("--ls", `var(--side-${f})`);
    this.style.setProperty("--lfg", f === "yellow" ? "#6a5000" : "#fff");
    this.track.querySelectorAll(".soda-dot").forEach((d, i) => d.classList.toggle("on", i <= n));
    this.querySelectorAll(".soda-groups button").forEach((b, i) => b.classList.toggle("on", i === Math.floor(n / 3)));
    if (n !== this.shown) {
      this.shown = n;
      this.text.textContent = label(n);
      this.text.classList.remove("pop"); void this.text.offsetWidth; this.text.classList.add("pop");
    }
    this.soda.setAttribute("aria-valuenow", n);
    this.soda.setAttribute("aria-valuetext", label(n));
  }

  settle(n, land) {
    n = Math.max(0, Math.min(14, n));
    const changed = n !== this.step;
    this.step = n;
    this.soda.style.setProperty("--t", n / 14);
    this.paint(n);
    if (!land) return;
    this.marble.classList.remove("land"); void this.marble.offsetWidth; this.marble.classList.add("land");
    if (!changed) return;
    setTimeout(() => burst(this.marble, `var(--${flavors[Math.floor(n / 3)]})`), 180);
    this.dispatchEvent(new CustomEvent("change", { bubbles: true, detail: { index: n, label: label(n) } }));
  }
}

// A ring of small bubbles that float out from an element and fade.
function burst(el, color) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const r = el.getBoundingClientRect();
  const b = document.createElement("div");
  b.className = "burst";
  b.style.cssText = `left:${r.left + r.width / 2}px;top:${r.top + r.height / 2}px;--c:${color}`;
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2, d = 50 + Math.random() * 40, s = document.createElement("i");
    s.style.cssText = `--x:${Math.cos(a) * d}px;--y:${Math.sin(a) * d}px;width:${6 + Math.random() * 10}px;height:${6 + Math.random() * 10}px`;
    b.append(s);
  }
  document.body.append(b);
  setTimeout(() => b.remove(), 800);
}

customElements.define("soda-level", SodaLevel);
