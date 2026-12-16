package tutor

import (
	"math"
	"path/filepath"
	"testing"
	"time"

	"github.com/disgoorg/disgo/voice"
	"github.com/disgoorg/snowflake/v2"
	"google.golang.org/genai"
	"gopkg.in/hraban/opus.v2"

	"github.com/elianiva/sensei/internal/store"
)

// turnRig drives the engine's audio gate with real Opus frames, without
// Discord or Gemini.
type turnRig struct {
	t   *testing.T
	e   *Engine
	enc *opus.Encoder
}

func newTurnRig(t *testing.T) *turnRig {
	st, err := store.Open(filepath.Join(t.TempDir(), "t.db"))
	if err != nil {
		t.Fatal(err)
	}
	st.Set(map[string]string{"silence_ms": "300"})
	e := New(st)
	e.decoders = map[snowflake.ID]*opus.Decoder{}
	e.heard = map[snowflake.ID]time.Time{}
	e.loudRun = map[snowflake.ID]int{}
	e.rot = newRotation()
	e.topicHeard = map[snowflake.ID]bool{}
	p, err := newPlayer()
	if err != nil {
		t.Fatal(err)
	}
	e.player = p
	enc, err := opus.NewEncoder(discordRate, 2, opus.AppVoIP)
	if err != nil {
		t.Fatal(err)
	}
	return &turnRig{t: t, e: e, enc: enc}
}

// frames sends n 20 ms frames from user, loud (a tone) or silent.
func (r *turnRig) frames(user snowflake.ID, n int, loud bool) {
	pcm := make([]int16, frameSamples*2)
	out := make([]byte, 4000)
	for i := 0; i < n; i++ {
		if loud {
			for j := 0; j < frameSamples; j++ {
				v := int16(8000 * math.Sin(float64(j)*2*math.Pi*220/discordRate))
				pcm[2*j], pcm[2*j+1] = v, v
			}
		} else {
			clear(pcm)
		}
		size, err := r.enc.Encode(pcm, out)
		if err != nil {
			r.t.Fatal(err)
		}
		r.e.ReceiveOpusFrame(user, &voice.Packet{Opus: out[:size]})
	}
}

// pause waits past the silence threshold and lets the engine notice it.
func (r *turnRig) pause() {
	time.Sleep(350 * time.Millisecond)
	r.e.tick()
}

func (r *turnRig) openTurn(user snowflake.ID, profile int64) {
	r.e.mu.Lock()
	r.e.turnSeq++
	r.e.turn = &turnState{Turn: Turn{ID: r.e.turnSeq, UserID: user, Name: "Dicha", Phase: "answer", Open: true}, profile: profile}
	r.e.mu.Unlock()
}

func (r *turnRig) holder() snowflake.ID {
	r.e.mu.Lock()
	defer r.e.mu.Unlock()
	if r.e.turn == nil {
		return 0
	}
	return r.e.turn.UserID
}

func TestPauseThenKeepTalkingResumesTurn(t *testing.T) {
	r := newTurnRig(t)
	r.openTurn(1, 7)
	r.frames(1, 20, true)
	r.pause()
	if r.holder() != 0 {
		t.Fatal("a pause longer than the silence setting should end the answer")
	}
	r.frames(2, 10, true) // another student talking does not take the turn
	if r.holder() != 0 {
		t.Fatal("only the student who was cut off may resume")
	}
	r.frames(1, 2, true) // a short noise is not enough
	if r.holder() != 0 {
		t.Fatal("a 40 ms noise must not reopen the turn")
	}
	r.frames(1, resumeFrames, true)
	if r.holder() != 1 {
		t.Fatal("speaking again right after the pause should give the turn back")
	}
	r.e.mu.Lock()
	started := r.e.turn.started
	r.e.mu.Unlock()
	if !started {
		t.Fatal("the resumed turn should already be forwarding audio")
	}
}

func TestResumeWindowCloses(t *testing.T) {
	r := newTurnRig(t)
	r.openTurn(1, 7)
	r.frames(1, 20, true)
	r.pause()
	r.e.mu.Lock()
	r.e.endedAt = time.Now().Add(-resumeWindow - time.Millisecond)
	r.e.mu.Unlock()
	r.frames(1, 10, true)
	if r.holder() != 0 {
		t.Fatal("talking after the window must not reopen the turn")
	}
}

func TestDoneBlocksResume(t *testing.T) {
	r := newTurnRig(t)
	r.openTurn(1, 7)
	if r.e.FinishTurn(8) {
		t.Fatal("another student must not end this turn")
	}
	r.frames(1, 20, true)
	if !r.e.FinishTurn(7) {
		t.Fatal("the student should be able to end their own turn")
	}
	r.frames(1, 10, true)
	if r.holder() != 0 {
		t.Fatal("after Done, talking must not reopen the turn")
	}
}

// In automatic mode the student keeps the floor while Sensei replies, so the
// app never cuts the reply itself: only Gemini's Interrupted does.
func TestAutoModeKeepsFloorDuringReply(t *testing.T) {
	r := newTurnRig(t)
	r.e.autoVAD = true
	r.openTurn(1, 7)
	r.frames(1, 20, true)
	r.pause()
	if r.holder() != 1 {
		t.Fatal("in automatic mode the silence timer must not end the answer")
	}
	r.e.replyStarted()
	r.frames(1, 10, true) // a backchannel while Sensei talks
	r.e.mu.Lock()
	answered, stale := r.e.turn.answered, r.e.stale
	r.e.mu.Unlock()
	if r.holder() != 1 || !answered || stale {
		t.Fatal("talking during the reply must not take the floor back or drop the reply")
	}
	r.e.handleContent(&genai.LiveServerContent{Interrupted: true})
	r.e.mu.Lock()
	answered = r.e.turn.answered
	r.e.mu.Unlock()
	if answered {
		t.Fatal("after Gemini stops for the student, their answer is open again")
	}
	r.e.replyStarted()
	r.e.handleContent(&genai.LiveServerContent{TurnComplete: true})
	r.e.mu.Lock()
	answered, follow := r.e.turn.answered, r.e.turn.FollowUp
	r.e.mu.Unlock()
	if r.holder() != 1 || answered || !follow {
		t.Fatal("a reply without next_turn leaves the floor with the student")
	}
}

// When Sensei calls next_turn without asking the picked student, the mic must
// stay closed and the result must prompt Sensei to ask; when it did ask, the
// mic opens as usual.
func TestTurnWaitsForQuestion(t *testing.T) {
	for _, tc := range []struct {
		said  string
		phase string
	}{
		{"", "prompt"},
		{"皆さん、こんにちは。", "prompt"},
		{"アルさん、週末は何をしましたか？", "answer"},
	} {
		r := newTurnRig(t)
		r.e.mu.Lock()
		r.e.turn = &turnState{Turn: Turn{ID: 1, UserID: 1, Name: "Yanuar", Phase: "prompt"}}
		r.e.pendingResp = []*genai.FunctionResponse{{Name: "next_turn", Response: map[string]any{"student": "ある"}}}
		r.e.askNames = []string{"Yanuar", "ある"}
		r.e.mu.Unlock()
		if tc.said != "" {
			r.e.handleContent(&genai.LiveServerContent{OutputTranscription: &genai.Transcription{Text: tc.said}})
		}
		r.e.handleContent(&genai.LiveServerContent{TurnComplete: true})
		r.e.mu.Lock()
		got := r.e.turn.Phase
		r.e.mu.Unlock()
		if got != tc.phase {
			t.Errorf("said %q: phase %s, want %s", tc.said, got, tc.phase)
		}
	}
}

// Sensei praises the last student, then asks someone other than the pick.
// The asked student must get the turn.
func TestAddresseeIsLastNameBeforeQuestion(t *testing.T) {
	parts := []Participant{{UserID: 1, Name: "Yanuar", Reading: "ある"}, {UserID: 2, Name: "Dicha", Reading: "デイチャ"}, {UserID: 3, Name: "Finny", Reading: "フィニ"}}
	for said, want := range map[string]snowflake.ID{
		"デイチャさん、良かったです。次は、アルさん、何か新しいことを始めたいですか?": 1,
		"フィニさん、週末は何をしましたか？デイチャさん、準備してね。":         3,
		"いいですね。":                            0,
		"Dicha-san, nani o tabemashita ka?": 2,
	} {
		got := addressee(said, parts)
		if (got == nil && want != 0) || (got != nil && got.UserID != want) {
			t.Errorf("%q: got %v, want %d", said, got, want)
		}
	}
}

// Sensei asked the student who just answered a follow-up in the same reply
// that called next_turn: the turn change is undone and the floor stays.
func TestFollowUpQuestionKeepsFloor(t *testing.T) {
	for said, keep := range map[string]bool{
		"そうですか。健康のために、何か始めたいことはありますか?": true,
		"いいですね。アレックスさん、運動はしますか？":       false,
		"いいですね。": false,
	} {
		r := newTurnRig(t)
		r.e.mu.Lock()
		r.e.undo = &turnUndo{rot: newRotation(), topicHeard: map[snowflake.ID]bool{}, prev: &floor{UserID: 1, Name: "Dicha"}}
		r.e.turn = &turnState{Turn: Turn{ID: 2, UserID: 2, Name: "Alex", Phase: "prompt"}}
		r.e.pendingResp = []*genai.FunctionResponse{{Name: "next_turn", Response: map[string]any{"student": "アレックス"}}}
		r.e.askNames = []string{"Alex", "アレックス"}
		r.e.mu.Unlock()
		r.e.handleContent(&genai.LiveServerContent{OutputTranscription: &genai.Transcription{Text: said}})
		r.e.handleContent(&genai.LiveServerContent{TurnComplete: true})
		if got := r.holder(); (got == 1) != keep {
			t.Errorf("%q: floor with %d, keep=%v", said, got, keep)
		}
	}
}

// Hydrogen moves the turn with control lines. They must never be spoken, and
// their fields must reach next_turn under the names assignTurn reads.
func TestSplitControl(t *testing.T) {
	speech, calls := splitControl("友達と見たんですね。\nリナさん、週末は何をしましたか？\n**NEXT：** {\"target\": \"ました\", \"outcome\": \"self_corrected\", \"correct\": \"true\"}\nTOPIC: 「last weekend」")
	if speech != "友達と見たんですね。\nリナさん、週末は何をしましたか？" {
		t.Fatalf("speech = %q", speech)
	}
	if len(calls) != 2 || calls[0].Name != "set_topic" || calls[1].Name != "next_turn" {
		t.Fatalf("calls = %v", calls)
	}
	if calls[0].Args["topic"] != "last weekend" {
		t.Errorf("topic = %v", calls[0].Args["topic"])
	}
	a := calls[1].Args
	if a["result_target"] != "ました" || a["result_outcome"] != "self_corrected" || a["result_said_it_correctly"] != true {
		t.Errorf("next_turn args = %v", a)
	}

	// A plain follow-up keeps the floor: no calls, and a colon in speech stays.
	speech, calls = splitControl("いいですね。時間：どのくらいですか？")
	if len(calls) != 0 || speech != "いいですね。時間：どのくらいですか？" {
		t.Errorf("follow-up = %q, %v", speech, calls)
	}

	// GIVE names a student; a bare NEXT carries no result.
	_, calls = splitControl("ブディさん、もう一度どうぞ。\nGIVE: {\"name\": \"ブディ\", \"correct\": false}")
	if len(calls) != 1 || calls[0].Name != "give_turn" || calls[0].Args["name"] != "ブディ" || calls[0].Args["result_said_it_correctly"] != false {
		t.Errorf("give = %v", calls)
	}
	if _, calls = splitControl("はい。\nNEXT:"); len(calls) != 1 || len(calls[0].Args) != 0 {
		t.Errorf("bare next = %v", calls)
	}
}

// A recap item is something to practise, not a graded answer: it must come
// back as review without making the next question easier.
func TestCoachingTreatsRecapAsReview(t *testing.T) {
	c := coaching([]store.Note{
		{Target: "particle で for places", Outcome: store.ReviewOutcome},
		{Target: "past tense", Outcome: "correct"},
		{Target: "counters", Outcome: "correct"},
	})
	if r, _ := c["review"].([]string); len(r) != 1 || r[0] != "particle で for places" {
		t.Errorf("review = %v", c["review"])
	}
	if c["adjust"] != "harder: two correct in a row, step up one level" {
		t.Errorf("adjust = %v", c["adjust"])
	}
}
