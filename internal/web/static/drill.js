// mgDrill runs one timed drill answer: it records until the time runs out or
// the student presses Done, then sends the clip. The clock (#dclock) carries
// data-ignore-morph, so server patches leave its countdown alone.
let timer, finish;

window.mgDrill = {
  async run(secs, url) {
    await window.mgRec.start();
    const clock = document.getElementById("dclock");
    const end = performance.now() + secs * 1000;
    await new Promise((res) => {
      finish = res;
      const tick = () => {
        const left = Math.max(0, end - performance.now());
        clock?.style.setProperty("--p", (left / (secs * 1000)).toFixed(3));
        if (clock) clock.querySelector("b").textContent = Math.ceil(left / 1000);
        if (left <= 0) res();
      };
      tick();
      timer = setInterval(tick, 100);
    });
    clearInterval(timer);
    finish = null;
    await window.mgRec.send(url);
  },
  done() {
    finish?.();
  },
  cancel() {
    clearInterval(timer);
    finish = null;
    window.mgRec.stop();
  },
};
