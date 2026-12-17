package tutor

import "math"

// stretcher slows speech down without changing its pitch, using WSOLA
// (waveform similarity overlap-add). Gemini Live has no speaking-rate
// setting, so the tutor's 24 kHz voice goes through this before playback.
//
// Each step copies a 40 ms window from the input and overlap-adds it to the
// output every 20 ms. The input position advances by speed × 20 ms, so the
// output is longer than the input when speed < 1. The window start is nudged
// by up to 5 ms to where it best matches the previous window's natural
// continuation, which avoids the warble of plain overlap-add.
type stretcher struct {
	speed float64
	in    []float64 // input not yet consumed
	pos   float64   // analysis position in `in`
	ola   []float64 // overlap-add accumulator, n samples
	tail  []float64 // continuation of the last copied window, n samples
}

const (
	stretchHop   = 480 // 20 ms at 24 kHz, the output hop
	stretchWin   = 2 * stretchHop
	stretchDelta = 120 // 5 ms search range
)

var hann = func() []float64 {
	w := make([]float64, stretchWin)
	for i := range w {
		w[i] = 0.5 - 0.5*math.Cos(2*math.Pi*float64(i)/stretchWin)
	}
	return w
}()

func newStretcher(speed float64) *stretcher {
	return &stretcher{speed: speed, ola: make([]float64, stretchWin)}
}

// push adds 24 kHz mono samples and returns the stretched samples ready so far.
func (s *stretcher) push(mono []int16) []int16 {
	for _, v := range mono {
		s.in = append(s.in, float64(v))
	}
	var out []int16
	for {
		start := int(s.pos)
		lo, hi := max(0, start-stretchDelta), start+stretchDelta
		if hi+stretchHop+stretchWin > len(s.in) {
			break // wait for more input
		}
		k := start
		if s.tail != nil {
			k = s.bestMatch(lo, hi)
		}
		for i := 0; i < stretchWin; i++ {
			s.ola[i] += s.in[k+i] * hann[i]
		}
		for i := 0; i < stretchHop; i++ {
			out = append(out, clamp16(s.ola[i]))
		}
		copy(s.ola, s.ola[stretchHop:])
		clear(s.ola[stretchWin-stretchHop:])
		s.tail = s.in[k+stretchHop : k+stretchHop+stretchWin]
		s.pos += s.speed * stretchHop

		// Drop input that no later window can reach.
		if drop := int(s.pos) - stretchDelta - stretchHop; drop > 4*stretchWin {
			s.in = append([]float64(nil), s.in[drop:]...)
			s.pos -= float64(drop)
			s.tail = s.in[k-drop+stretchHop : k-drop+stretchHop+stretchWin] // k-drop >= 0 because speed <= 1
		}
	}
	return out
}

// bestMatch returns the window start in [lo, hi] most similar to s.tail.
func (s *stretcher) bestMatch(lo, hi int) int {
	best, bestScore := lo, math.Inf(-1)
	for k := lo; k <= hi; k += 2 {
		var dot float64
		for i := 0; i < stretchWin; i += 4 {
			dot += s.in[k+i] * s.tail[i]
		}
		if dot > bestScore {
			best, bestScore = k, dot
		}
	}
	return best
}

// flush pads with silence so the end of a reply is played, not held back.
func (s *stretcher) flush() []int16 {
	return s.push(make([]int16, stretchWin+stretchHop+2*stretchDelta))
}

func (s *stretcher) reset() {
	s.in, s.pos, s.tail = nil, 0, nil
	clear(s.ola)
}

func clamp16(v float64) int16 {
	return int16(max(-32768, min(32767, math.Round(v))))
}
