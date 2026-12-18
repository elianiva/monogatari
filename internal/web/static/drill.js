// mgDrill runs one timed drill answer, after Sensei reads the passage in a
// reproduction drill: it records until the time runs out or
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
  // listen plays a passage once. It starts the audio inside the tap, because
  // iOS allows playback only there, then asks for the microphone, so the
  // permission prompt does not cut into the time to answer.
  async listen(url) {
    const audio = new Audio(url);
    const unlock = audio.play().then(() => audio.pause());
    const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
    mic.getTracks().forEach((t) => t.stop());
    await unlock;
    audio.currentTime = 0;
    await new Promise((res, rej) => {
      audio.onended = res;
      audio.onerror = rej;
      audio.play().catch(rej);
    });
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
