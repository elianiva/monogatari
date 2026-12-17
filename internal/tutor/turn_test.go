package tutor

import (
	"io"
	"log/slog"
	"math"
	"monogatari/internal/store"
	"path/filepath"
	"testing"
	"time"

	"github.com/disgoorg/disgo/bot"
	"github.com/disgoorg/disgo/cache"
	"github.com/disgoorg/disgo/discord"
	"github.com/disgoorg/disgo/voice"
	"github.com/disgoorg/snowflake/v2"
	"google.golang.org/genai"
	"gopkg.in/hraban/opus.v2"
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
	if err := st.Set(map[string]string{"silence_ms": "300"}); err != nil {
		t.Fatal(err)
	}
	e := New(st, slog.LevelInfo)
	e.decoders = map[snowflake.ID]*opus.Decoder{}
	e.heard = map[snowflake.ID]time.Time{}
	e.loudRun = map[snowflake.ID]int{}
	e.rot = newRotation()
	e.topicHeard = map[snowflake.ID]bool{}
	e.lesson = true // turns exist only while a lesson runs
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

// frames sends n 20 ms frames of a loud tone from user.
func (r *turnRig) frames(user snowflake.ID, n int) {
	pcm := make([]int16, frameSamples*2)
	for j := range frameSamples {
		v := int16(8000 * math.Sin(float64(j)*2*math.Pi*220/discordRate))
		pcm[2*j], pcm[2*j+1] = v, v
	}
	out := make([]byte, 4000)
	for range n {
		size, err := r.enc.Encode(pcm, out)
		if err != nil {
			r.t.Fatal(err)
		}
		if err := r.e.ReceiveOpusFrame(user, &voice.Packet{Opus: out[:size]}); err != nil {
			r.t.Fatal(err)
		}
	}
}

// pause waits past the silence threshold and lets the engine notice it.
func (r *turnRig) pause() {
	time.Sleep(350 * time.Millisecond)
	r.e.tick()
}

// openTurn gives the floor to student 1, whose profile is 7.
func (r *turnRig) openTurn() {
	r.e.mu.Lock()
	r.e.turnSeq++
	r.e.turn = &turnState{Turn: Turn{ID: r.e.turnSeq, UserID: 1, Name: "Dicha", Phase: "answer", Open: true}, profile: 7}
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
	r.openTurn()
	r.frames(1, 20)
	r.pause()
	if r.holder() != 0 {
		t.Fatal("a pause longer than the silence setting should end the answer")
	}
	r.frames(2, 10) // another student talking does not take the turn
	if r.holder() != 0 {
		t.Fatal("only the student who was cut off may resume")
	}
	r.frames(1, 2) // a short noise is not enough
	if r.holder() != 0 {
		t.Fatal("a 40 ms noise must not reopen the turn")
	}
	r.frames(1, resumeFrames)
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

// Once Sensei is thinking about an answer or replying to it, the student can
// no longer take the turn back: that would throw the reply away, and a student
// who keeps talking would stop every reply and never let the turn end.
func TestNoTakeBackWhileSenseiAnswers(t *testing.T) {
	for _, tc := range []struct {
		name string
		set  func(e *Engine)
	}{
		{"thinking", func(e *Engine) { e.stage.Store(StageThinking) }},
		{"making its voice", func(e *Engine) { e.stage.Store(StageVoice) }},
		{"replying", func(e *Engine) { e.mu.Lock(); e.replying = true; e.mu.Unlock() }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newTurnRig(t)
			r.openTurn()
			r.frames(1, 20)
			r.pause()
			tc.set(r.e)
			r.frames(1, resumeFrames*2)
			if r.holder() != 0 {
				t.Fatal("the student took the turn back while Sensei was answering")
			}
		})
	}
}

// A failure stays in the Room until Sensei speaks again.
func TestProblemClearsWhenSenseiSpeaks(t *testing.T) {
	r := newTurnRig(t)
	r.e.setProblem("Sensei could not answer.", nil)
	r.e.appendTranscript("Dicha", "はい", true)
	if r.e.Snapshot().Problem == "" {
		t.Fatal("a student's words cleared the problem")
	}
	r.e.appendTranscript("Sensei", "いいですね。", true)
	if p := r.e.Snapshot().Problem; p != "" {
		t.Fatalf("Sensei spoke but the problem stayed: %q", p)
	}
}

func TestResumeWindowCloses(t *testing.T) {
	r := newTurnRig(t)
	r.openTurn()
	r.frames(1, 20)
	r.pause()
	r.e.mu.Lock()
	r.e.endedAt = time.Now().Add(-resumeWindow - time.Millisecond)
	r.e.mu.Unlock()
	r.frames(1, 10)
	if r.holder() != 0 {
		t.Fatal("talking after the window must not reopen the turn")
	}
}

func TestDoneBlocksResume(t *testing.T) {
	r := newTurnRig(t)
	r.openTurn()
	if r.e.FinishTurn(8) {
		t.Fatal("another student must not end this turn")
	}
	r.frames(1, 20)
	if !r.e.FinishTurn(7) {
		t.Fatal("the student should be able to end their own turn")
	}
	r.frames(1, 10)
	if r.holder() != 0 {
		t.Fatal("after Done, talking must not reopen the turn")
	}
}

// In automatic mode the student keeps the floor while Sensei replies, so the
// app never cuts the reply itself: only Gemini's Interrupted does.
func TestAutoModeKeepsFloorDuringReply(t *testing.T) {
	r := newTurnRig(t)
	r.e.autoVAD = true
	r.openTurn()
	r.frames(1, 20)
	r.pause()
	if r.holder() != 1 {
		t.Fatal("in automatic mode the silence timer must not end the answer")
	}
	r.e.replyStarted()
	r.frames(1, 10) // a backchannel while Sensei talks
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

// fakeSession records what the engine sends to the model.
type fakeSession struct{ tools []genai.LiveToolResponseInput }

func (f *fakeSession) SendRealtimeInput(genai.LiveRealtimeInput) error      { return nil }
func (f *fakeSession) SendClientContent(genai.LiveClientContentInput) error { return nil }
func (f *fakeSession) SendToolResponse(in genai.LiveToolResponseInput) error {
	f.tools = append(f.tools, in)
	return nil
}
func (f *fakeSession) SendContextUpdate(genai.LiveClientContextUpdate) error { return nil }
func (f *fakeSession) Receive() (*genai.LiveServerMessage, error)            { return nil, io.EOF }
func (f *fakeSession) Close() error                                          { return nil }

// spec/lesson.spock found these two: Wrap up is on screen during a break,
// and a reply can still be running when the admin presses Pause.

func TestWrapUpDuringBreakIsHeard(t *testing.T) {
	r := newTurnRig(t)
	r.e.Pause()
	r.e.WrapUp()
	audio := &genai.Part{InlineData: &genai.Blob{MIMEType: "audio/pcm;rate=24000", Data: make([]byte, 960)}}
	r.e.handleContent(&genai.LiveServerContent{ModelTurn: &genai.Content{Parts: []*genai.Part{audio}}})
	if !r.e.player.Busy() {
		t.Fatal("the recap after Wrap up during a break was not played")
	}
}

func TestBreakSendsHeldTurnSilently(t *testing.T) {
	r := newTurnRig(t)
	f := &fakeSession{}
	r.e.session = f
	r.e.lesson = true
	// Sensei called next_turn for Dicha in the reply that is still running,
	// and has not said her name yet.
	r.e.pendingResp = []*genai.FunctionResponse{{ID: "1", Name: "next_turn", Response: map[string]any{"student": "Dicha"}}}
	r.e.askNames = []string{"Dicha"}
	r.e.Pause()
	r.e.handleContent(&genai.LiveServerContent{TurnComplete: true})
	if len(f.tools) != 1 || len(f.tools[0].FunctionResponses) != 1 {
		t.Fatalf("the held result must still be sent, got %+v", f.tools)
	}
	res := f.tools[0].FunctionResponses[0]
	if res.Scheduling != genai.FunctionResponseSchedulingSilent || res.Response["say_now"] != nil {
		t.Fatalf("during a break the held result asked Sensei to speak: scheduling %q, response %v", res.Scheduling, res.Response)
	}
}

// spec/lesson.spock found these two: a turn could go back to a student who
// sits out, and a student could take a turn back during the closing recap.

func TestFollowUpDoesNotReturnFloorToStudentSittingOut(t *testing.T) {
	r := newTurnRig(t)
	r.e.mu.Lock()
	r.e.undo = &turnUndo{rot: newRotation(), topicHeard: map[snowflake.ID]bool{}, prev: &floor{UserID: 1, Name: "Dicha"}}
	r.e.turn = &turnState{Turn: Turn{ID: 2, UserID: 2, Name: "Alex", Phase: "prompt"}}
	r.e.pendingResp = []*genai.FunctionResponse{{Name: "next_turn", Response: map[string]any{"student": "アレックス"}}}
	r.e.askNames = []string{"Alex", "アレックス"}
	r.e.mu.Unlock()
	r.e.SetSittingOut(1, true) // the admin takes Dicha out while Sensei talks
	r.e.handleContent(&genai.LiveServerContent{OutputTranscription: &genai.Transcription{Text: "そうですか。何か始めたいことはありますか?"}})
	r.e.handleContent(&genai.LiveServerContent{TurnComplete: true})
	if r.holder() == 1 {
		t.Fatal("the floor went back to a student who is sitting out")
	}
}

func TestNoTakeBackDuringRecap(t *testing.T) {
	r := newTurnRig(t)
	r.openTurn()
	r.frames(1, 20)
	r.pause() // the answer ends on silence and may be taken back
	r.e.WrapUp()
	r.frames(1, resumeFrames)
	if r.holder() != 0 {
		t.Fatal("a student took a turn back during the closing recap")
	}
}

// inCall puts students in the voice channel of a cache-only Discord client,
// so assignTurn and participants see them. names[i] belongs to user i+1.
func (r *turnRig) inCall(names ...string) {
	ch := snowflake.ID(100)
	c := &bot.Client{Caches: cache.New(cache.WithCaches(cache.FlagVoiceStates))}
	r.e.mu.Lock()
	defer r.e.mu.Unlock()
	r.e.client, r.e.guildID, r.e.channelID = c, 1, ch
	r.e.members = map[snowflake.ID]discord.Member{}
	r.e.lessonWho = map[snowflake.ID]store.LessonStudent{}
	for i, n := range names {
		id := snowflake.ID(i + 1)
		c.Caches.AddVoiceState(discord.VoiceState{GuildID: 1, ChannelID: &ch, UserID: id})
		r.e.members[id] = discord.Member{User: discord.User{ID: id, Username: n}}
	}
}

// spec/lesson.spock and spec/topic.spock found these three.

func TestHeldTurnForStudentWhoLostItIsSilent(t *testing.T) {
	r := newTurnRig(t)
	f := &fakeSession{}
	r.e.session = f
	r.inCall("Dicha", "Alex")
	r.e.handleToolCalls([]*genai.FunctionCall{{ID: "1", Name: "next_turn", Args: map[string]any{"name": "Dicha"}}})
	if err := r.e.GiveTurn(2); err != nil { // the admin gives the floor to Alex mid-reply
		t.Fatal(err)
	}
	r.e.handleContent(&genai.LiveServerContent{TurnComplete: true})
	if len(f.tools) != 1 {
		t.Fatalf("tool results sent: %+v", f.tools)
	}
	res := f.tools[0].FunctionResponses[0]
	if res.Scheduling != genai.FunctionResponseSchedulingSilent || res.Response["say_now"] != nil {
		t.Fatalf("Sensei was told to ask Dicha after the admin gave the turn to Alex: %q %v", res.Scheduling, res.Response)
	}
}

func TestPassedStudentIsNotWaitedFor(t *testing.T) {
	r := newTurnRig(t)
	r.e.session = &fakeSession{}
	r.inCall("Dicha", "Alex")
	r.e.handleToolCalls([]*genai.FunctionCall{{ID: "1", Name: "next_turn", Args: map[string]any{"name": "Dicha"}}})
	r.e.Skip() // Dicha passes without a word
	res, refused := r.e.assignTurn(map[string]any{"result_said_it_correctly": false})
	if refused {
		t.Fatalf("Sensei was told to wait for Dicha, who passed and has no floor: %v", res)
	}
}

func TestRedirectKeepsEarlierTopicCredit(t *testing.T) {
	r := newTurnRig(t)
	r.inCall("Dicha", "Alex", "Budi")
	r.e.topic = "food"
	for range 2 { // Dicha talks about food, then gets a second turn on it
		if res, refused := r.e.assignTurn(map[string]any{"name": "Dicha", "result_said_it_correctly": true}); refused {
			t.Fatal(res)
		}
		r.e.mu.Lock()
		r.e.turn = nil
		r.e.mu.Unlock()
		res, _ := r.e.assignTurn(map[string]any{"name": "Dicha", "result_said_it_correctly": true})
		pend := []*genai.FunctionResponse{{Name: "next_turn", Response: res}}
		if r.e.followAsked("Alexさん、どうですか？", pend) != "" {
			break // Sensei asked Alex instead
		}
	}
	r.e.mu.Lock()
	defer r.e.mu.Unlock()
	if !r.e.topicHeard[1] {
		t.Fatal("Dicha spoke on the topic but lost the credit when Sensei asked Alex instead")
	}
}
