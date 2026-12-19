// mgRec records the story game's reading aloud, or a speaking drill answer, and
// sends it to the server as 16 kHz mono WAV, the format Hydrogen hears.
let rec, stream, chunks, stopped;

function release() {
  if (rec && rec.state !== "inactive") rec.stop();
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
}

function wav(pcm, rate) {
  const v = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + pcm.length * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, pcm.length * 2, true);
  pcm.forEach((s, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true));
  return v.buffer;
}

window.mgRec = {
  async start() {
    release();
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    chunks = [];
    rec = new MediaRecorder(stream);
    rec.ondataavailable = (e) => chunks.push(e.data);
    stopped = new Promise((res) => (rec.onstop = res));
    rec.start();
  },
  stop: release,
  async send(url = "/story/hear") {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "audio/wav" }, body: await this.wav() });
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
  },
  // wav stops the recording and returns it as WAV, without sending it.
  async wav() {
    release();
    await stopped;
    const ctx = new AudioContext();
    const audio = await ctx.decodeAudioData(await new Blob(chunks, { type: rec.mimeType }).arrayBuffer());
    ctx.close();
    const off = new OfflineAudioContext(1, Math.ceil(audio.duration * 16000), 16000);
    const src = off.createBufferSource();
    src.buffer = audio;
    src.connect(off.destination);
    src.start();
    const pcm = (await off.startRendering()).getChannelData(0);
    return wav(pcm, 16000);
  },
};
