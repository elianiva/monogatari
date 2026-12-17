package tutor

import (
	"math"
	"testing"
)

// A slowed-down tone must last 1/speed as long, keep its pitch, and stay
// smooth, even when audio arrives in uneven chunks as it does from Gemini.
func TestStretchKeepsPitch(t *testing.T) {
	const rate, freq, secs = 24000, 440.0, 2.0
	in := make([]int16, int(rate*secs))
	for i := range in {
		in[i] = int16(8000 * math.Sin(2*math.Pi*freq*float64(i)/rate))
	}
	for _, speed := range []float64{0.9, 0.8, 0.7} {
		s := newStretcher(speed)
		var out []int16
		for i, n := 0, 0; i < len(in); i += n {
			n = min(len(in)-i, 317+(i/317)%5*211) // uneven chunk sizes
			out = append(out, s.push(in[i:i+n])...)
		}
		out = append(out, s.flush()...)

		want := float64(len(in)) / speed
		if got := float64(len(out)); math.Abs(got-want)/want > 0.04 {
			t.Errorf("speed %.1f: length %.0f, want about %.0f", speed, got, want)
		}
		// Pitch: count upward zero crossings over the steady middle part.
		mid := out[len(out)/4 : len(out)*3/4]
		cross := 0
		for i := 1; i < len(mid); i++ {
			if mid[i-1] < 0 && mid[i] >= 0 {
				cross++
			}
		}
		if f := float64(cross) / (float64(len(mid)) / rate); math.Abs(f-freq) > 8 {
			t.Errorf("speed %.1f: pitch %.0f Hz, want %.0f Hz", speed, f, freq)
		}
		// Smoothness: a sine of this size never jumps more than ~920 per sample.
		for i := 1; i < len(mid); i++ {
			if d := math.Abs(float64(mid[i]) - float64(mid[i-1])); d > 1400 {
				t.Fatalf("speed %.1f: click of %.0f at sample %d", speed, d, i)
			}
		}
	}
}
