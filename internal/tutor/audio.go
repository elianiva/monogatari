package tutor

import (
	"encoding/binary"
	"math"
	"sync"
	"time"

	"gopkg.in/hraban/opus.v2"
)

// Discord sends and expects 48 kHz stereo Opus in 20 ms frames.
// Gemini Live takes 16 kHz mono PCM and returns 24 kHz mono PCM.
const (
	discordRate  = 48000
	frameSamples = 960 // per channel, 20 ms at 48 kHz
)

// toGemini downmixes 48 kHz interleaved stereo to 16 kHz mono by averaging
// each group of three stereo frames.
func toGemini(stereo []int16) []int16 {
	n := len(stereo) / 6
	out := make([]int16, n)
	for i := 0; i < n; i++ {
		var sum int32
		for _, s := range stereo[i*6 : i*6+6] {
			sum += int32(s)
		}
		out[i] = int16(sum / 6)
	}
	return out
}

// fromGemini upsamples 24 kHz mono to 48 kHz interleaved stereo with linear
// interpolation. prev is the last sample of the previous chunk.
func fromGemini(mono []int16, prev int16) []int16 {
	out := make([]int16, 0, len(mono)*4)
	for _, s := range mono {
		mid := int16((int32(prev) + int32(s)) / 2)
		out = append(out, mid, mid, s, s)
		prev = s
	}
	return out
}

// rms returns the root mean square level of the samples, 0..32768.
func rms(pcm []int16) float64 {
	if len(pcm) == 0 {
		return 0
	}
	var sum float64
	for _, s := range pcm {
		f := float64(s)
		sum += f * f
	}
	return math.Sqrt(sum / float64(len(pcm)))
}

func pcmBytes(pcm []int16) []byte {
	b := make([]byte, len(pcm)*2)
	for i, s := range pcm {
		binary.LittleEndian.PutUint16(b[i*2:], uint16(s))
	}
	return b
}

func bytesPCM(b []byte) []int16 {
	out := make([]int16, len(b)/2)
	for i := range out {
		out[i] = int16(binary.LittleEndian.Uint16(b[i*2:]))
	}
	return out
}

// player buffers the tutor's voice and hands Discord one Opus frame every
// 20 ms. It implements voice.OpusFrameProvider.
type player struct {
	mu       sync.Mutex
	enc      *opus.Encoder
	buf      []int16 // 48 kHz interleaved stereo
	prev     int16
	lastSent time.Time
	out      []byte
	stretch  *stretcher // nil at normal speed
	pushed   int        // samples queued since start, 48 kHz stereo
	sent     int        // frames handed to Discord since start
}

func newPlayer() (*player, error) {
	enc, err := opus.NewEncoder(discordRate, 2, opus.AppVoIP)
	if err != nil {
		return nil, err
	}
	return &player{enc: enc, out: make([]byte, 4000)}, nil
}

// Push queues 24 kHz mono PCM from Gemini.
func (p *player) Push(mono []int16) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.stretch != nil {
		mono = p.stretch.push(mono)
	}
	p.queue(mono)
}

// SetSpeed sets the playback speed, 0.5 to 1. Below 1, speech is slowed
// without changing its pitch.
func (p *player) SetSpeed(speed float64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if speed >= 0.99 || speed < 0.5 {
		p.stretch = nil
		return
	}
	if p.stretch == nil || p.stretch.speed != speed {
		p.stretch = newStretcher(speed)
	}
}

// EndReply plays out the end of a reply that the stretcher is still holding.
func (p *player) EndReply() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.stretch != nil {
		p.queue(p.stretch.flush())
		p.stretch.reset()
	}
}

// queue upsamples and buffers audio. Call with p.mu held.
func (p *player) queue(mono []int16) {
	if len(mono) == 0 {
		return
	}
	up := fromGemini(mono, p.prev)
	p.buf = append(p.buf, up...)
	p.pushed += len(up)
	p.prev = mono[len(mono)-1]
}

// Clear drops queued audio, for when a turn is interrupted.
func (p *player) Clear() {
	p.mu.Lock()
	p.buf = nil
	if p.stretch != nil {
		p.stretch.reset()
	}
	p.mu.Unlock()
}

// Busy reports whether the tutor is audible: audio is queued or a frame went
// out in the last 200 ms.
func (p *player) Busy() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.buf) > 0 || time.Since(p.lastSent) < 200*time.Millisecond
}

func (p *player) ProvideOpusFrame() ([]byte, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.buf) == 0 {
		return nil, nil
	}
	frame := make([]int16, frameSamples*2)
	n := copy(frame, p.buf)
	p.buf = p.buf[n:]
	size, err := p.enc.Encode(frame, p.out)
	if err != nil {
		return nil, err
	}
	p.lastSent = time.Now()
	p.sent++
	return append([]byte(nil), p.out[:size]...), nil
}

// Stats reports audio received from Gemini, audio sent to Discord, and audio
// still queued, in milliseconds since the player started.
func (p *player) Stats() (receivedMs, sentMs, queuedMs int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.pushed / (discordRate * 2 / 1000), p.sent * 20, len(p.buf) / (discordRate * 2 / 1000)
}

func (p *player) Close() {}
