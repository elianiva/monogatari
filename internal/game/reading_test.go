package game

import (
	"slices"
	"testing"
	"time"
)

func TestSplitSentences(t *testing.T) {
	got := splitSentences("「おはよう！」と言った。今日は晴れ？\n\n  雨です  \nEnd!")
	want := []string{"「おはよう！」", "と言った。", "今日は晴れ？", "雨です", "End!"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}
}

// The annotation must give back the sentence exactly; a model that drops or
// changes a character, or leaves kanji without a reading, is rejected.
func TestCheckAnnotation(t *testing.T) {
	good := func() []*RSentence {
		return []*RSentence{{Words: []RWord{
			{Segs: []Seg{{T: "駅", R: "えき"}}, Level: "N5"},
			{Segs: []Seg{{T: "で"}}},
			{Segs: []Seg{{T: "待"}, {T: "つ"}}},
		}, Grammar: []RGrammar{{Pattern: "〜で", From: 0, To: 1}, {Pattern: "bad", From: 2, To: 9}}}}
	}
	raw := []string{"駅で待つ"}
	if err := checkAnnotation(good(), raw); err == nil {
		t.Fatal("kanji without a reading passed")
	}
	a := good()
	a[0].Words[2].Segs[0].R = "ま"
	if err := checkAnnotation(a, raw); err != nil {
		t.Fatal(err)
	}
	if len(a[0].Grammar) != 1 {
		t.Fatalf("a grammar point past the last word was kept: %+v", a[0].Grammar)
	}
	if err := checkAnnotation(a, []string{"駅で待った"}); err == nil {
		t.Fatal("a changed sentence passed")
	}
}

func readingRoom(t *testing.T) (*Reader, []string) {
	t.Helper()
	rd := newRoom().NewReader()
	toks := []string{"u1", "u2"}
	for i, tok := range toks {
		rd.streams[tok] = 1
		rd.Join(tok, []string{"Budi", "Sari"}[i], 0)
	}
	rd.Start("u1", "駅で待つ。山に行く。川を見る。")
	deadline := time.Now().Add(5 * time.Second)
	for {
		rd.mu.Lock()
		ready := rd.Phase == "reading" && !slices.Contains(rd.Sents, nil)
		rd.mu.Unlock()
		if ready {
			return rd, toks
		}
		if time.Now().After(deadline) {
			t.Fatal("the offline text was never annotated")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// Sentences go around the table, only the reader (or the host, to skip) ends
// one, a reader's first tap on their own sentence marks it stuck, and the
// recap credits lookups to whoever looked.
func TestReadingTurnsStuckAndLookups(t *testing.T) {
	rd, toks := readingRoom(t)
	var saved map[string][]RWord
	done := make(chan struct{})
	rd.OnFinish = func(m map[string][]RWord) { saved = m; close(done) }

	if p := rd.readerOf(0); p.Token != "u1" {
		t.Fatalf("first reader %s", p.Name)
	}
	rd.Done("u2") // not Sari's sentence, and she is not the host
	if rd.Cur != 0 {
		t.Fatal("someone else ended the reader's sentence")
	}
	kanji := wordID(0, 0) // 駅
	rd.Tap("u1", kanji)
	if rd.Stuck[kanji] != "Budi" || rd.view("u1").Peek != -1 {
		t.Fatal("the reader's first tap should mark the word stuck, not open it")
	}
	rd.Tap("u2", kanji) // Sari looks it up to help
	rd.Tap("u1", kanji) // now Budi opens it too
	if rd.view("u1").Peek != kanji || len(rd.Looks[kanji]) != 2 {
		t.Fatalf("peek %d looks %v", rd.view("u1").Peek, rd.Looks[kanji])
	}
	rd.Done("u1")
	if rd.Cur != 1 || len(rd.Stuck) != 0 || rd.readerOf(1).Token != "u2" {
		t.Fatal("the turn did not pass to Sari with a clean stuck list")
	}
	rd.Done("u1") // the host skips Sari's sentence
	rd.Done("u1")
	if rd.Phase != "finished" {
		t.Fatalf("phase %s after the last sentence", rd.Phase)
	}
	<-done
	for _, tok := range toks {
		if len(saved[tok]) != 1 || saved[tok][0].Text() != "駅" {
			t.Fatalf("%s saved %+v", tok, saved[tok])
		}
	}
}

func TestReadingWaitsForOtherActivity(t *testing.T) {
	rd := newRoom().NewReader()
	rd.Busy = func() string { return "A lesson is running." }
	rd.streams["u1"] = 1
	rd.Join("u1", "Budi", 0)
	if !rd.Idle() || rd.Err == "" {
		t.Fatal("a reading started during a lesson")
	}
}
