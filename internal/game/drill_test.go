package game

import (
	"context"
	"errors"
	"testing"
	"time"
)

// testDrills returns drills whose model calls are fakes. grades feeds the
// grader one result per call: a score, or -1 for a failure.
func testDrills(grades ...int) (*Drills, *[]*drill) {
	g := newRoom().NewDrills()
	g.key = func() string { return "k" }
	g.prompt = func(_ context.Context, kind string, _ int) ([]DrillItem, error) {
		return []DrillItem{{Prompt: "話題"}}, nil
	}
	var seen []*drill
	g.grade = func(_ context.Context, d *drill) (*DrillGrade, error) {
		seen = append(seen, d)
		s := grades[0]
		grades = grades[1:]
		if s < 0 {
			return nil, errors.New("down")
		}
		return &DrillGrade{Score: s, Verdict: "v"}, nil
	}
	return g, &seen
}

func waitPhase(t *testing.T, g *Drills, phase string) *drill {
	t.Helper()
	for range 200 {
		g.mu.Lock()
		d := g.ds["u1"]
		ok := d != nil && d.Phase == phase
		g.mu.Unlock()
		if ok {
			return d
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("phase never became %q", phase)
	return nil
}

func TestPressureSetGradesAfterThirdRound(t *testing.T) {
	g, seen := testDrills(-1, 40, 55)
	clip := make([]byte, 44+32000*2) // two seconds
	clip[28], clip[29] = 0x00, 0x7d  // 16 kHz 16-bit mono: 32000 bytes a second
	g.Start("u1", "pressure", 4, 0)
	d := waitPhase(t, g, "ready")
	if len(d.Secs) != 3 || d.Secs[0] <= d.Secs[2] {
		t.Fatalf("rounds = %v, want three shrinking rounds", d.Secs)
	}
	if g.Submit("u1", [][]byte{clip, clip}) || d.Phase != "ready" {
		t.Fatal("2 of 3 rounds must be refused")
	}
	if g.Submit("u1", [][]byte{clip, make([]byte, 44), clip}) || d.Phase != "ready" {
		t.Fatal("an empty recording must be refused")
	}
	if !g.Submit("u1", [][]byte{clip, clip, clip}) {
		t.Fatal("3 rounds refused")
	}
	d = waitPhase(t, g, "result")
	if d.Grade != nil || d.Err == "" {
		t.Fatalf("a failed grade must show an error, got %+v", d.Grade)
	}
	if got := (*seen)[0]; len(got.Clips) != 3 || got.item(2).Prompt != "話題" || got.Spoke[0] != 2 {
		t.Fatalf("grader got %d clips, item %q, spoke %v", len(got.Clips), got.item(2).Prompt, got.Spoke)
	}

	g.Regrade("u1")
	d = waitPhase(t, g, "result")
	if d.Grade == nil || d.Grade.Score != 40 {
		t.Fatalf("regrade = %+v, want 40", d.Grade)
	}

	g.Retry("u1")
	if d.Phase != "ready" || len(d.Clips) != 0 || d.Prev != 40 || d.Items[0].Prompt != "話題" {
		t.Fatalf("retry: phase %s, %d clips, prev %d", d.Phase, len(d.Clips), d.Prev)
	}
}

func TestDrillNeedsKeyAndIgnoresStaleGrade(t *testing.T) {
	g, _ := testDrills(70)
	g.key = func() string { return "" }
	g.Start("u1", "talk", 0, 30)
	if d := g.ds["u1"]; d.Phase != "setup" || d.Err == "" {
		t.Fatalf("without a key: phase %s, err %q", d.Phase, d.Err)
	}

	g.key = func() string { return "k" }
	block := make(chan struct{})
	g.grade = func(context.Context, *drill) (*DrillGrade, error) {
		<-block
		return &DrillGrade{Score: 70, Verdict: "v"}, nil
	}
	g.Start("u1", "talk", 0, 30)
	d := waitPhase(t, g, "ready")
	if d.Secs[0] != 30 {
		t.Fatalf("talk length = %d, want 30", d.Secs[0])
	}
	g.Submit("u1", [][]byte{make([]byte, 100)})
	g.Setup("u1") // the student quits while grading runs
	close(block)
	time.Sleep(20 * time.Millisecond)
	g.mu.Lock()
	defer g.mu.Unlock()
	if d.Phase != "setup" || d.Grade != nil {
		t.Fatalf("a stale grade landed: phase %s", d.Phase)
	}
}

func TestReproTimesFromSenseiAudio(t *testing.T) {
	g, _ := testDrills()
	// 24 kHz 16-bit mono: byte rate 48000, so 96000 bytes of audio is 2 seconds.
	wav := make([]byte, 44+96000)
	wav[28], wav[29] = 0x80, 0xbb // 48000
	g.Voice = func(context.Context, string) ([]byte, error) { return wav, nil }
	g.Start("u1", "repro", 0, 0)
	d := waitPhase(t, g, "ready")
	if len(d.Audio) != 1 || d.Secs[0] != reproSecs(2) || d.Secs[0] <= 2 {
		t.Fatalf("audio %d, secs %v, want %d", len(d.Audio), d.Secs, reproSecs(2))
	}

	g.Voice = func(context.Context, string) ([]byte, error) { return nil, errors.New("fish down") }
	g.Setup("u1")
	g.Start("u1", "repro", 0, 0)
	d = waitPhase(t, g, "setup")
	if d.Err == "" || d.Audio != nil {
		t.Fatalf("a voice failure must stop at setup with an error, got %q", d.Err)
	}
}
