package game

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

// newRoom returns a room with no story writer key, so no test calls a real model.
func newRoom() *Room { return New(Config{}) }

// playingRoom builds a room in the playing phase with mock lines and n connected players.
func playingRoom(n int) (*Room, []string) {
	r := newRoom()
	var toks []string
	var infos []PlayerInfo
	for i := range n {
		tok := strings.Repeat(string(rune('a'+i)), 20)
		toks = append(toks, tok)
		r.Join(tok, "P"+string(rune('1'+i)))
		r.streams[tok] = 1
		infos = append(infos, PlayerInfo{Index: i, Name: r.Players[i].Name, Level: "N5", Pos: "middle"})
	}
	nl := nLinesFor(n)
	r.Plan = mockPlan(infos, nl)
	for i := range nl {
		r.Lines = append(r.Lines, &LineState{Status: "ready", Plan: r.Plan.LinePlan[i], Data: mockLine(i)})
	}
	r.Phase = "playing"
	r.enterTurn(0)
	return r, toks
}

func TestTurnFlowAndRotation(t *testing.T) {
	r, toks := playingRoom(2)
	r.Begin(toks[1]) // not the active player
	if r.Step != "scene" {
		t.Fatal("non-active player started the turn")
	}
	r.Begin(toks[0])
	correct := r.Lines[0].Data.AcceptedOrders[1] // 今日は|たくさん|雨が|... a non-identity accepted order
	for _, c := range correct {
		r.Place(toks[1], c) // ignored
		r.Place(toks[0], c)
	}
	if len(r.Placed) != len(correct) {
		t.Fatalf("placed %v", r.Placed)
	}
	r.Confirm(toks[0])
	if r.Step != "reading" {
		t.Fatalf("an accepted alternative order was rejected: step %s", r.Step)
	}
	r.ReadDone(toks[0])
	r.Answer(toks[0], r.Lines[0].Data.Quiz.Answer)
	r.Next(toks[0])
	if r.Turn != 1 || r.Step != "scene" || r.active().Token != toks[1] {
		t.Fatalf("turn %d step %s", r.Turn, r.Step)
	}
	if ok, n := r.score(0); ok != 1 || n != 1 {
		t.Fatalf("score %d/%d", ok, n)
	}
}

func TestWrongOrderMarksChunks(t *testing.T) {
	r, toks := playingRoom(2)
	r.Begin(toks[0])
	rev := slices.Clone(identity(len(r.Lines[0].Data.Chunks)))
	slices.Reverse(rev)
	for _, c := range rev {
		r.Place(toks[0], c)
	}
	r.Confirm(toks[0])
	if r.Step != "reorder" || len(r.Wrong) == 0 {
		t.Fatalf("step %s wrong %v", r.Step, r.Wrong)
	}
	r.Unplace(toks[0], rev[0])
	if len(r.Wrong) != 0 {
		t.Fatal("marks stay after the player changes the order")
	}
}

func TestAutoPlayEarnsNoStar(t *testing.T) {
	r, toks := playingRoom(2)
	r.Skip(toks[0]) // the host cannot skip their own turn
	if r.Step != "scene" {
		t.Fatal("host skipped own turn")
	}
	r.Skip(toks[1]) // player 2 is not the host
	if r.Step != "scene" {
		t.Fatal("non-host skipped a turn")
	}
	delete(r.streams, toks[0])
	r.Skip(toks[1]) // host is now the first connected player
	if r.Step != "result" || !r.Auto {
		t.Fatalf("step %s auto %v", r.Step, r.Auto)
	}
	if ok, n := r.score(0); ok != 0 || n != 0 {
		t.Fatalf("auto turn scored %d/%d", ok, n)
	}
	if r.autoCount(0) != 1 {
		t.Fatal("auto turn not counted")
	}
}

func TestReadyVoteResets(t *testing.T) {
	r := newRoom()
	r.Join(strings.Repeat("a", 20), "A")
	r.Join(strings.Repeat("b", 20), "B")
	r.streams[strings.Repeat("a", 20)] = 1
	r.streams[strings.Repeat("b", 20)] = 1
	r.ToggleReady(strings.Repeat("a", 20))
	if !r.Players[0].Ready {
		t.Fatal("not ready")
	}
	r.SetLevel(strings.Repeat("b", 20), 9)
	if r.Players[0].Ready {
		t.Fatal("level change kept the vote")
	}
	r.ToggleReady(strings.Repeat("a", 20))
	r.Join(strings.Repeat("c", 20), "C")
	if r.Players[0].Ready {
		t.Fatal("new player kept the vote")
	}
}

func TestKick(t *testing.T) {
	r := newRoom()
	a, b := strings.Repeat("a", 20), strings.Repeat("b", 20)
	r.Join(a, "A")
	r.Join(b, "B")
	r.streams[a], r.streams[b] = 1, 1
	r.Kick(b, r.Players[0].ID)
	if len(r.Players) != 2 {
		t.Fatal("non-host kicked someone")
	}
	r.Kick(a, r.Players[1].ID)
	if len(r.Players) != 1 {
		t.Fatal("host could not kick")
	}
}

func TestGameStartCap(t *testing.T) {
	r := newRoom()
	r.MaxGames = 0
	a, b := strings.Repeat("a", 20), strings.Repeat("b", 20)
	r.Join(a, "A")
	r.Join(b, "B")
	r.streams[a], r.streams[b] = 1, 1
	r.ToggleReady(a)
	r.ToggleReady(b)
	if r.Phase != "lobby" || r.Err == "" {
		t.Fatalf("phase %s err %q", r.Phase, r.Err)
	}
}

func TestPagesNeverContainOtherPlayersTokens(t *testing.T) {
	r, toks := playingRoom(3)
	for _, me := range toks {
		page := r.View(me)
		for _, other := range toks {
			if other != me && strings.Contains(page, other) {
				t.Fatalf("page for %s leaks %s", me, other)
			}
		}
	}
	if !strings.Contains(r.View("zzzzzzzzzzzzzzzzzzzz"), "watching") {
		t.Fatal("a late visitor should see the game as a watcher")
	}
}

func TestFinishedPage(t *testing.T) {
	r, toks := playingRoom(2)
	r.Log = []TurnLog{{Turn: 0, Player: 0, Correct: true}, {Turn: 1, Player: 1, Correct: false}, {Turn: 2, Player: 0, Auto: true}}
	r.Phase = "finished"
	page := r.View(toks[0])
	for _, want := range []string{"Words", "Play again", "+1 auto", `class="missed"`} {
		if !strings.Contains(page, want) {
			t.Errorf("finished page lacks %q", want)
		}
	}
	if w := r.View("zzzzzzzzzzzzzzzzzzzz"); !strings.Contains(w, "Back to lobby") {
		t.Error("a watcher should see Back to lobby")
	}
	if strings.Contains(page, "Show translation") == false || strings.Contains(page, "Play again") == false {
		t.Error("finished page lacks translation toggle or Play again")
	}
}

func TestSoloStartsAlone(t *testing.T) {
	r := newRoom()
	a, b := strings.Repeat("a", 20), strings.Repeat("b", 20)
	r.Join(a, "A")
	r.streams[a] = 1
	r.ToggleReady(a)
	if r.Phase != "lobby" {
		t.Fatal("one player started without solo mode")
	}
	r.ToggleReady(a)
	r.SetSolo(a, true)
	r.ToggleReady(a)
	if r.Phase != "generating" {
		t.Fatalf("solo player did not start: %s", r.Phase)
	}

	r2 := newRoom()
	r2.Join(a, "A")
	r2.SetSolo(a, true)
	r2.Join(b, "B")
	if r2.Solo {
		t.Fatal("solo stays on after a second player joins")
	}
	r2.SetSolo(a, true)
	if r2.Solo {
		t.Fatal("solo allowed with two players")
	}
}

func TestLeaveMidGameAndAbort(t *testing.T) {
	r, toks := playingRoom(3)
	r.Leave(toks[1])
	if _, p := r.find(toks[1]); p != nil {
		t.Fatal("player who left still has a seat in views")
	}
	if len(r.Players) != 3 {
		t.Fatal("seats must stay so line speakers keep their indexes")
	}
	if !strings.Contains(r.View(toks[1]), "watching") {
		t.Fatal("player who left should watch")
	}
	r.Abort(toks[2]) // not the host
	if r.Phase != "playing" {
		t.Fatal("non-host ended the game")
	}
	r.Abort(toks[0])
	if r.Phase != "lobby" || len(r.Players) != 2 || r.Err == "" {
		t.Fatalf("phase %s players %d err %q", r.Phase, len(r.Players), r.Err)
	}
	if r.Lines != nil || r.Plan != nil {
		t.Fatal("story kept after abort")
	}
}

func TestFinishedResetByAnyone(t *testing.T) {
	r, toks := playingRoom(2)
	r.Phase = "finished"
	r.Reset()
	if r.Phase != "lobby" || len(r.Players) != 2 {
		t.Fatalf("phase %s players %d", r.Phase, len(r.Players))
	}
	_ = toks
}

// The story shares its table with Sensei's lessons: it cannot start during a
// lesson, and closing a finished story frees the table for everyone.
func TestTableIsFreedAndGuarded(t *testing.T) {
	r, _ := playingRoom(2)
	if r.Idle() {
		t.Fatal("a running story counts as idle")
	}
	r.Phase = "finished"
	r.Close()
	if !r.Idle() {
		t.Fatalf("closing a finished story left phase %s with %d players", r.Phase, len(r.Players))
	}
	r.Busy = func() string { return "A lesson is running." }
	r.Join("cccccccccccccccccccc", "P3")
	if !r.Idle() || r.joinErr["cccccccccccccccccccc"] == "" {
		t.Fatal("a story started during a lesson")
	}
}

func TestGrammarGameFlow(t *testing.T) {
	if len(grammarPoints) < 800 {
		t.Fatalf("only %d grammar points", len(grammarPoints))
	}
	r := newRoom()
	tok := strings.Repeat("a", 20)
	r.Join(tok, "P1")
	r.streams[tok] = 1
	r.SetMode(tok, "grammar")
	r.ToggleReady(tok) // no point chosen: must not start
	if r.Phase != "lobby" {
		t.Fatal("started without a point")
	}
	r.SetPoint(tok, grammarPoints[0].ID)
	r.ToggleReady(tok)
	if r.Phase != "briefing" {
		t.Fatalf("phase %s", r.Phase)
	}
	for range 100 {
		r.mu.Lock()
		ok := r.Lines[0].Status == "ready"
		r.mu.Unlock()
		if ok {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	r.ToggleReady(tok)
	if r.Phase != "playing" || r.Step != "quiz" {
		t.Fatalf("phase %s step %s", r.Phase, r.Step)
	}
	if !strings.Contains(r.View(tok), "o0") {
		t.Fatal("options not rendered")
	}
	r.Answer(tok, r.Lines[0].Ex.Answer)
	r.Next(tok)
	r.Answer(tok, r.Lines[1].Ex.Answer)
	r.Next(tok)
	if r.Step != "write" {
		t.Fatalf("turn 2 step %s", r.Step)
	}
	r.Write(tok, "ほんをよみます")
	for range 50 {
		r.mu.Lock()
		done := r.Step == "result"
		r.mu.Unlock()
		if done {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if r.Step != "result" || r.Verdict == nil {
		t.Fatalf("write not judged: %s", r.Step)
	}
	_ = r.View(tok)
}

func TestJoinJa(t *testing.T) {
	for in, want := range map[string]string{
		"この 店[みせ]の 食[た]べ物[もの]": "この店[みせ]の食[た]べ物[もの]",
		"A: 山田さんは 英語を\nB: はい":  "A: 山田さんは英語を\nB: はい",
	} {
		if got := joinJa(in); got != want {
			t.Errorf("joinJa(%q) = %q, want %q", in, got, want)
		}
	}
}

// shortGrace makes the room wait 20 ms, not 8 s, for a player who went offline.
func shortGrace(t *testing.T) {
	old := grace
	grace = 20 * time.Millisecond
	t.Cleanup(func() { grace = old })
}

// waitFor waits for cond, checked with the room locked.
func waitFor(t *testing.T, r *Room, what string, cond func() bool) {
	t.Helper()
	for range 600 {
		r.mu.Lock()
		ok := cond()
		r.mu.Unlock()
		if ok {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal(what)
}

// soloRoom has one connected player start a solo story game with the writer c configures.
func soloRoom(t *testing.T, c Config) (*Room, string) {
	t.Helper()
	r := New(c)
	tok := strings.Repeat("a", 20)
	r.Join(tok, "A")
	r.connect(tok, make(chan struct{}, 1))
	r.SetSolo(tok, true)
	r.ToggleReady(tok)
	return r, tok
}

// The specs in spec/story_room.spock found these cases: each one left a
// departed player's turn, or the whole room, waiting forever.

func TestTurnEndsWhenPlayerGoesAfterAnswering(t *testing.T) {
	shortGrace(t)
	r, toks := playingRoom(1)
	r.Begin(toks[0])
	for c := range r.Lines[0].Data.Chunks {
		r.Place(toks[0], c)
	}
	r.Confirm(toks[0])
	r.ReadDone(toks[0])
	r.Answer(toks[0], 0)
	r.disconnect(toks[0], nil)
	waitFor(t, r, "the turn of a player who went after answering never ended", func() bool { return r.Turn > 0 || r.Phase == "finished" })
}

func TestAutoPlayedTurnMovesOnAfterAReconnect(t *testing.T) {
	r, toks := playingRoom(2)
	delete(r.streams, toks[0])
	r.Skip(toks[1]) // turn 0 is auto-played and shows its answer
	if r.Step != "result" || !r.Auto {
		t.Fatalf("step %s auto %v", r.Step, r.Auto)
	}
	// The other player refreshes the page: the old stream closes, then a new one opens.
	r.disconnect(toks[1], nil)
	r.connect(toks[1], make(chan struct{}, 1))
	r.mu.Lock()
	armed := r.autoT != nil
	r.mu.Unlock()
	if !armed {
		t.Fatal("a reconnect stopped the timer that moves the auto-played turn on")
	}
}

func TestRoomReturnsToLobbyWhenEveryoneLeavesBeforePlay(t *testing.T) {
	shortGrace(t)
	r, tok := soloRoom(t, Config{})
	waitFor(t, r, "no briefing", func() bool { return r.Phase == "briefing" })
	r.Leave(tok)
	waitFor(t, r, "the room stayed in the briefing with nobody in it", func() bool { return r.Phase == "lobby" })
	r.Join(strings.Repeat("b", 20), "B")
	if len(r.Players) != 1 {
		t.Fatalf("players %d after a new join", len(r.Players))
	}
}

func TestFailedStoryDropsPlayersWhoWent(t *testing.T) {
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"not json"}}]}`)
	}))
	defer bad.Close()
	r, tok := soloRoom(t, Config{AuthToken: "t", BaseURL: bad.URL})
	r.Leave(tok)
	waitFor(t, r, "generation never failed", func() bool { return r.Phase == "lobby" })
	if len(r.Players) != 0 || r.Err == "" {
		t.Fatalf("players %d err %q: a player who left keeps a seat no one can see", len(r.Players), r.Err)
	}
}

// readTurn plays turn 0 up to the reading step with the order right.
func readTurn(t *testing.T, r *Room, tok string) {
	t.Helper()
	r.Begin(tok)
	for c := range r.Lines[0].Data.Chunks {
		r.Place(tok, c)
	}
	r.Confirm(tok)
}

// waitStep waits for a step that a goroutine sets.
func waitStep(t *testing.T, r *Room, step string) {
	t.Helper()
	for range 200 {
		r.mu.Lock()
		s := r.Step
		r.mu.Unlock()
		if s == step {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("step never became %s", step)
}

func TestReadCheckBeforeQuiz(t *testing.T) {
	r, toks := playingRoom(2)
	r.ReadCheck = "before"
	var heard []byte
	var level string
	r.hear = func(_ context.Context, _ *LineData, lv, _ string, wav []byte) *Pron {
		heard, level = wav, lv
		return &Pron{Score: 72, Summary: "Good", Checked: true}
	}
	readTurn(t, r, toks[0])
	if r.Step != "reading" {
		t.Fatalf("step %s, want reading", r.Step)
	}
	clip := append([]byte("RIFF"), make([]byte, 100)...)
	r.SubmitReading(toks[0], []byte("not a wav file at all, but long enough to pass a size check"))
	r.SubmitReading(toks[1], clip) // not the active player
	if r.Step != "reading" {
		t.Fatalf("a bad clip or another player moved the turn to %s", r.Step)
	}
	r.SubmitReading(toks[0], clip)
	waitStep(t, r, "heard")
	if string(heard) != string(clip) || level != "N5" || r.Pron.Score != 72 {
		t.Fatalf("judge got %d bytes at %s, verdict %+v", len(heard), level, r.Pron)
	}
	r.ReadDone(toks[0])
	if r.Step != "quiz" {
		t.Fatalf("step %s after the verdict, want quiz", r.Step)
	}
}

func TestReadCheckAfterQuiz(t *testing.T) {
	r, toks := playingRoom(2)
	r.ReadCheck = "after"
	readTurn(t, r, toks[0])
	if r.Step != "quiz" {
		t.Fatalf("step %s after the order, want quiz", r.Step)
	}
	r.Answer(toks[0], r.Lines[0].Data.Quiz.Answer)
	r.Next(toks[0])
	if r.Step != "reading" || r.Turn != 0 {
		t.Fatalf("turn %d step %s after the quiz, want the reading of turn 0", r.Turn, r.Step)
	}
	// The player drops out, so the other player is host and skips the reading:
	// the turn ends without a second log entry.
	delete(r.streams, toks[0])
	r.Skip(toks[1])
	if r.Turn != 1 || len(r.Log) != 1 || r.Log[0].Auto {
		t.Fatalf("turn %d log %+v", r.Turn, r.Log)
	}
}
