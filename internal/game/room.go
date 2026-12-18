package game

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log/slog"
	"maps"
	mrand "math/rand"
	"slices"
	"strings"
	"sync"
	"time"
)

const maxPlayers = 6

// grace is how long a game waits for a player who went offline before it plays for them.
var grace = 8 * time.Second

// Player.Token is private to its owner's browser. Player.ID is the public handle used in pages.
type Player struct {
	Token, ID, Name, Level, Pos string
	Ready, Left                 bool
	GTab                        string // the level tab open in the grammar picker
	Step                        int
	Open                        map[string]bool
}

type LineState struct {
	Status string // pending, ready, failed
	Plan   LinePlan
	Data   *LineData // story mode
	Ex     *Exercise // grammar mode
}

type TurnLog struct {
	Turn, Player           int
	Correct, Auto, Skipped bool
}

type Room struct {
	mu        sync.Mutex
	subs      map[chan struct{}]struct{}
	streams   map[string]int
	prefs     map[string]int
	joinErr   map[string]string
	hideFuri  map[string]bool
	autoT     *time.Timer
	genID     int
	cancelGen context.CancelFunc
	starts    []time.Time

	Solo      bool
	Mode      string   // story or grammar
	ReadCheck string   // off, before, after: when a story turn's player reads their line to the pronunciation judge
	Point     *Grammar // the grammar point of a grammar game, chosen by the host in the lobby
	MaxGames  int

	Phase   string // lobby, generating, briefing, playing, finished
	Err     string
	Players []*Player
	Plan    *Plan
	Lines   []*LineState
	Turn    int
	Step    string // scene, reorder, reading, quiz, result
	Shuf    []int
	Placed  []int
	Wrong   map[int]bool
	Pick    int
	Auto    bool
	Log     []TurnLog
	Text    string   // grammar mode: the player's typed answer
	Verdict *Verdict // grammar mode: the result of a typed answer
	Pron    *Pron    // story mode: the judge's verdict on the reading aloud
	Reports map[string]bool

	hear    func(ctx context.Context, d *LineData, level, pos string, wav []byte) *Pron
	hearKey func() string // the Gemini key for the judge and the speaking drills

	// Busy says why a story cannot start now, such as a lesson at the same table, or "".
	Busy func() string

	logMu sync.Mutex
	Logs  []string
	logT0 time.Time

	w   *writer
	cfg Config
}

// New returns the story room, in the lobby. The game has one room per process.
func New(c Config) *Room {
	r := &Room{
		Phase: "lobby", Pick: -1, MaxGames: 10, Mode: "story", ReadCheck: "off", Reports: map[string]bool{},
		subs: map[chan struct{}]struct{}{}, streams: map[string]int{}, prefs: map[string]int{},
		joinErr: map[string]string{}, hideFuri: map[string]bool{},
	}
	if c.MaxGamesPerHour > 0 {
		r.MaxGames = c.MaxGamesPerHour
	}
	r.w, r.cfg = newWriter(c, r.logf), c
	r.hearKey = c.HearKey
	r.hear = (&hearer{key: c.HearKey, logf: r.logf}).judge
	return r
}

// readCheck is the room's reading check. Grammar games have no reading, so it is off for them.
func (r *Room) readCheck() string {
	if r.Mode != "story" {
		return "off"
	}
	return r.ReadCheck
}

// Writer names the story writer's provider and models, for the log.
func (r *Room) Writer() string { return r.w.describe() }

// Online reports whether the story writer has a key, so it does not play the offline mock.
func (r *Room) Online() bool { return !r.w.offline() }

// SetKeys switches the story writer, which also annotates readings, to the keys the admin
// saved. Stories and readings already being written finish with the old ones.
func (r *Room) SetKeys(k Keys) { r.w.use(r.cfg.withKeys(k)) }

// logf writes a line to the process log and to the game's own log.
func (r *Room) logf(format string, a ...any) {
	msg := fmt.Sprintf(format, a...)
	slog.Info(msg, "component", "story")
	r.addLog(msg)
}

func randHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func (r *Room) addLog(msg string) {
	r.logMu.Lock()
	if r.logT0.IsZero() {
		r.logT0 = time.Now()
	}
	r.Logs = append(r.Logs, fmt.Sprintf("%5.1fs  %s", time.Since(r.logT0).Seconds(), msg))
	if len(r.Logs) > 200 {
		r.Logs = r.Logs[len(r.Logs)-200:]
	}
	r.logMu.Unlock()
	// Only viewers with the log open need a new frame for a log line.
	go func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		for _, p := range r.Players {
			if p.Open["log"] {
				r.notify()
				return
			}
		}
	}()
}

func (r *Room) logLines() []string {
	r.logMu.Lock()
	defer r.logMu.Unlock()
	return append([]string(nil), r.Logs...)
}

func (r *Room) resetLog() {
	r.logMu.Lock()
	r.Logs, r.logT0 = nil, time.Now()
	r.logMu.Unlock()
}

func (r *Room) notify() {
	for ch := range r.subs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

// Idle reports that no story is under way: the lobby is empty.
func (r *Room) Idle() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.idle()
}

func (r *Room) idle() bool { return r.Phase == "lobby" && len(r.Players) == 0 }

// Present returns the tokens of everyone with the game's stream open.
func (r *Room) Present() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]string, 0, len(r.streams))
	for t := range r.streams {
		out = append(out, t)
	}
	return out
}

// Watch sends on the channel when the room changes, including who is present.
// Watching does not count as being present.
func (r *Room) Watch() (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	r.mu.Lock()
	r.subs[ch] = struct{}{}
	r.mu.Unlock()
	return ch, func() {
		r.mu.Lock()
		delete(r.subs, ch)
		r.mu.Unlock()
	}
}

func (r *Room) on(p *Player) bool { return !p.Left && r.streams[p.Token] > 0 }

func (r *Room) find(token string) (int, *Player) {
	for i, p := range r.Players {
		if p.Token == token && !p.Left {
			return i, p
		}
	}
	return -1, nil
}

// host is the first connected player; they can remove people and skip turns.
func (r *Room) host() *Player {
	for _, p := range r.Players {
		if r.on(p) {
			return p
		}
	}
	return nil
}

func (r *Room) isHost(token string) bool {
	h := r.host()
	return h != nil && h.Token == token
}

func (r *Room) active() *Player {
	if r.Phase != "playing" || r.Turn >= len(r.Lines) {
		return nil
	}
	pi := r.Lines[r.Turn].Plan.Player
	if pi >= len(r.Players) {
		return nil
	}
	return r.Players[pi]
}

func (r *Room) clearReady() {
	for _, p := range r.Players {
		p.Ready = false
	}
}

func (r *Room) prefLv(token string) int {
	if v, ok := r.prefs[token]; ok {
		return v
	}
	return 1
}

func (r *Room) connect(token string, ch chan struct{}) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.subs[ch] = struct{}{}
	r.streams[token]++
	r.notify()
}

func (r *Room) disconnect(token string, ch chan struct{}) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.subs, ch)
	if r.streams[token]--; r.streams[token] <= 0 {
		delete(r.streams, token)
		if _, p := r.find(token); p != nil {
			switch r.Phase {
			case "lobby":
				time.AfterFunc(10*time.Second, func() { r.dropIfGone(token) })
			case "playing":
				r.scheduleAuto(grace)
			case "generating", "briefing":
				time.AfterFunc(grace, r.abandonIfEmpty)
			}
			r.checkStart()
		}
	}
	r.notify()
}

func (r *Room) dropIfGone(token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if i, p := r.find(token); p != nil && !r.on(p) && r.Phase == "lobby" {
		r.Players = slices.Delete(r.Players, i, i+1)
		r.checkStart()
		r.notify()
	}
}

func (r *Room) Join(token, name string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Phase != "lobby" {
		return
	}
	name = strings.TrimSpace(name)
	if rs := []rune(name); len(rs) > 16 {
		name = string(rs[:16])
	}
	if name == "" {
		return
	}
	delete(r.joinErr, token)
	if r.Busy != nil {
		if msg := r.Busy(); msg != "" {
			r.joinErr[token] = msg
			r.notify()
			return
		}
	}
	level, pos := splitLv(r.prefLv(token))
	if _, p := r.find(token); p != nil {
		p.Name, p.Level, p.Pos = name, level, pos
	} else {
		if len(r.Players) >= maxPlayers {
			r.joinErr[token] = "The room is full"
			r.notify()
			return
		}
		r.Players = append(r.Players, &Player{Token: token, ID: randHex(6), Name: name, Level: level, Pos: pos, Open: map[string]bool{}})
	}
	r.Solo = len(r.Players) == 1 && r.Solo
	r.clearReady()
	r.notify()
}

// SetSolo lets a lone player in the lobby start a single-player reading game.
func (r *Room) SetSolo(token string, on bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, p := r.find(token); p != nil && r.Phase == "lobby" && len(r.Players) == 1 && r.Solo != on {
		r.Solo = on
		r.clearReady()
		r.notify()
	}
}

// SetMode lets the host switch the lobby between a story game and a grammar drill.
func (r *Room) SetMode(token, mode string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Phase != "lobby" || !r.isHost(token) || (mode != "story" && mode != "grammar") || r.Mode == mode {
		return
	}
	r.Mode = mode
	r.clearReady()
	r.notify()
}

// SetReadCheck lets the host choose whether players read their line to the pronunciation
// judge, and whether they do it before or after the quiz.
func (r *Room) SetReadCheck(token, mode string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Phase != "lobby" || !r.isHost(token) || !slices.Contains([]string{"off", "before", "after"}, mode) || r.ReadCheck == mode {
		return
	}
	r.ReadCheck = mode
	r.clearReady()
	r.notify()
}

// SetPoint lets the host choose the grammar point to practise.
func (r *Room) SetPoint(token, id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	g := grammarByID[id]
	if r.Phase != "lobby" || !r.isHost(token) || g == nil {
		return
	}
	r.Mode, r.Point = "grammar", g
	if _, p := r.find(token); p != nil {
		p.Open["pick"] = false
	}
	r.clearReady()
	r.notify()
}

// SetTab picks the level shown in a player's grammar list.
func (r *Room) SetTab(token, level string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, p := r.find(token); p != nil && slices.Contains(levels, level) {
		p.GTab = level
		r.notify()
	}
}

func (r *Room) SetLevel(token string, lv int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	lv = max(0, min(14, lv))
	r.prefs[token] = lv
	if _, p := r.find(token); p != nil && r.Phase == "lobby" {
		level, pos := splitLv(lv)
		if p.Level != level || p.Pos != pos {
			p.Level, p.Pos = level, pos
			r.clearReady()
		}
	}
	r.notify()
}

// Leave removes the player in the lobby. During a game the seat stays so lines keep their
// speakers: the player is marked as gone, their turns are played for them, and they become a watcher.
func (r *Room) Leave(token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	i, p := r.find(token)
	if p == nil {
		return
	}
	switch r.Phase {
	case "lobby":
		r.Players = slices.Delete(r.Players, i, i+1)
		r.Solo = r.Solo && len(r.Players) == 1
		r.checkStart()
	case "finished":
		return
	default:
		p.Left = true
		if r.Phase == "playing" {
			r.scheduleAuto(2 * time.Second)
		} else {
			time.AfterFunc(grace, r.abandonIfEmpty)
		}
		r.checkStart()
	}
	r.notify()
}

// abandonIfEmpty returns a game that has not started yet to the lobby when no player is
// connected, so the room is free for the next group.
func (r *Room) abandonIfEmpty() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, c := r.readyCount(); c == 0 && (r.Phase == "generating" || r.Phase == "briefing") {
		r.toLobby("Everyone left before the game started.")
		r.notify()
	}
}

// toLobby stops any running game and returns everyone still connected to a fresh lobby.
func (r *Room) toLobby(msg string) {
	r.genID++
	if r.cancelGen != nil {
		r.cancelGen()
		r.cancelGen = nil
	}
	if r.autoT != nil {
		r.autoT.Stop()
		r.autoT = nil
	}
	r.Phase, r.Err, r.Plan, r.Lines, r.Log, r.Solo = "lobby", msg, nil, nil, nil, false
	r.Text, r.Verdict, r.Reports = "", nil, map[string]bool{}
	r.Players = slices.DeleteFunc(r.Players, func(p *Player) bool { return !r.on(p) })
	for _, p := range r.Players {
		p.Ready, p.Step = false, 0
	}
}

// Abort lets the host end a running game for everyone.
func (r *Room) Abort(token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.isHost(token) || r.Phase == "lobby" || r.Phase == "finished" {
		return
	}
	r.toLobby("The host ended the game.")
	r.notify()
}

func (r *Room) Kick(token, id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Phase != "lobby" || !r.isHost(token) {
		return
	}
	for i, p := range r.Players {
		if p.ID == id && p.Token != token {
			r.Players = slices.Delete(r.Players, i, i+1)
			r.checkStart()
			r.notify()
			return
		}
	}
}

func (r *Room) ToggleReady(token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, p := r.find(token); p != nil && (r.Phase == "lobby" || r.Phase == "briefing") {
		p.Ready = !p.Ready
		r.checkStart()
		r.notify()
	}
}

func (r *Room) SetStep(token string, d int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, p := r.find(token); p != nil && r.Phase == "briefing" {
		p.Step = max(0, min(2, p.Step+d))
		r.notify()
	}
}

func (r *Room) Toggle(token, key string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, p := r.find(token); p != nil && (key == "log" || key == "en" || key == "tr" || key == "pick") {
		p.Open[key] = !p.Open[key]
		r.notify()
	}
}

func (r *Room) ToggleFuri(token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.hideFuri[token] = !r.hideFuri[token]
	r.notify()
}

func (r *Room) StartNow(token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Phase == "briefing" && r.isHost(token) {
		r.startPlay()
		r.notify()
	}
}

func (r *Room) readyCount() (int, int) {
	c, rd := 0, 0
	for _, p := range r.Players {
		if r.on(p) {
			c++
			if p.Ready {
				rd++
			}
		}
	}
	return rd, c
}

func (r *Room) checkStart() {
	if r.Phase != "lobby" && r.Phase != "briefing" {
		return
	}
	rd, c := r.readyCount()
	need := 1
	if r.Phase == "lobby" && !r.Solo && r.Mode == "story" {
		need = 2
	}
	if c < need || rd < c {
		return
	}
	if r.Phase == "lobby" && r.Mode == "grammar" && r.Point == nil {
		r.clearReady()
		return
	}
	if r.Phase == "briefing" {
		r.startPlay()
		return
	}
	cut := time.Now().Add(-time.Hour)
	r.starts = slices.DeleteFunc(r.starts, func(t time.Time) bool { return t.Before(cut) })
	if len(r.starts) >= r.MaxGames {
		r.Err = "Too many games were started this hour. Try again later."
		r.clearReady()
		return
	}
	r.starts = append(r.starts, time.Now())
	r.Players = slices.DeleteFunc(r.Players, func(p *Player) bool { return !r.on(p) })
	r.clearReady()
	r.genID++
	r.resetLog()
	if r.Mode == "grammar" {
		r.startGrammar()
		return
	}
	r.Phase, r.Err = "generating", ""
	var infos []PlayerInfo
	for i, p := range r.Players {
		p.Step = 0
		infos = append(infos, PlayerInfo{Index: i, Name: p.Name, Level: p.Level, Pos: p.Pos, LevelDesc: levelDesc[p.Level]})
	}
	go r.generate(infos, r.genID)
}

func (r *Room) startPlay() {
	r.Phase = "playing"
	r.Log = nil
	r.enterTurn(0)
}

func (r *Room) generate(ps []PlayerInfo, gen int) {
	n := nLinesFor(len(ps))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	r.mu.Lock()
	if gen == r.genID {
		r.cancelGen = cancel
	}
	r.mu.Unlock()
	r.logf("generating story: %d players, %d lines", len(ps), n)
	plan, err := r.w.genPlan(ctx, ps, n)
	r.mu.Lock()
	defer r.mu.Unlock()
	if gen != r.genID {
		cancel()
		return
	}
	if err != nil {
		r.logf("plan failed: %v", err)
		cancel()
		r.toLobby("Story generation failed: " + err.Error())
		r.notify()
		return
	}
	r.logf("plan ready: %q", plan.Scenario.Title)
	r.Plan = plan
	r.Lines = make([]*LineState, n)
	for i := range r.Lines {
		r.Lines[i] = &LineState{Status: "pending", Plan: plan.LinePlan[i]}
	}
	r.Phase = "briefing"
	r.notify()
	go func() {
		defer cancel()
		t := time.Now()
		var ok int
		r.w.genScript(ctx, plan, ps, func(i int, d *LineData) {
			r.mu.Lock()
			defer r.mu.Unlock()
			if gen != r.genID {
				return
			}
			if d == nil {
				r.Lines[i].Status = "failed"
				if r.Phase == "playing" && r.Step == "scene" && r.Turn == i {
					r.enterTurn(i)
				}
			} else {
				ok++
				r.Lines[i].Status, r.Lines[i].Data = "ready", d
				r.logf("line %d %s: %s", i, plan.Characters[plan.LinePlan[i].Player].Name, sentence(d, identity(len(d.Chunks))))
			}
			r.notify()
		})
		r.logf("script ready: %d/%d lines (%.1fs)", ok, n, time.Since(t).Seconds())
	}()
}

func (r *Room) enterTurn(i int) {
	for i < len(r.Lines) && r.Lines[i].Status == "failed" {
		r.Log = append(r.Log, TurnLog{Turn: i, Player: r.Lines[i].Plan.Player, Skipped: true})
		i++
	}
	if i >= len(r.Lines) {
		r.Phase, r.Step = "finished", ""
		return
	}
	r.Turn, r.Step = i, "scene"
	r.Shuf, r.Placed, r.Wrong, r.Pick, r.Auto = nil, nil, nil, -1, false
	r.Text, r.Verdict, r.Pron = "", nil, nil
	if ex := r.Lines[i].Ex; ex != nil && r.Lines[i].Status == "ready" {
		r.Step = map[string]string{"choice": "quiz", "write": "write"}[ex.Kind]
	}
	r.scheduleAuto(1500 * time.Millisecond)
}

// scheduleAuto plays the turn of a disconnected active player after d: it fills in the
// answers, or ends the turn when they had answered before they went.
func (r *Room) scheduleAuto(d time.Duration) {
	if r.Step == "result" && r.Auto && r.autoT != nil {
		return // autoNext's timer already moves this auto-played turn on
	}
	if r.autoT != nil {
		r.autoT.Stop()
		r.autoT = nil
	}
	if r.Phase != "playing" {
		return
	}
	if p := r.active(); p == nil || r.on(p) {
		return
	}
	turn := r.Turn
	r.autoT = time.AfterFunc(d, func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.Phase != "playing" || r.Turn != turn {
			return
		}
		if p := r.active(); p == nil || r.on(p) {
			return
		}
		if r.Step == "result" {
			r.enterTurn(turn + 1)
			r.notify()
			return
		}
		if r.Lines[turn].Status != "ready" {
			r.scheduleAuto(2 * time.Second)
			return
		}
		r.autoFill(turn)
	})
}

// autoFill plays the turn with the right answers. The turn is logged as auto and earns no star.
func (r *Room) autoFill(turn int) {
	// The quiz is already answered: only the reading is left, so the turn just ends.
	if r.readCheck() == "after" && r.reading() {
		r.enterTurn(turn + 1)
		r.notify()
		return
	}
	if ex := r.Lines[turn].Ex; ex != nil {
		r.Auto, r.Step, r.Text = true, "result", ""
		if ex.Kind == "choice" {
			r.Pick = ex.Answer
		} else {
			r.Verdict = &Verdict{OK: true, Auto: true}
		}
		r.Log = append(r.Log, TurnLog{Turn: turn, Player: r.Lines[turn].Plan.Player, Auto: true})
		r.autoNext(turn)
		return
	}
	l := r.Lines[turn].Data
	r.Placed = identity(len(l.Chunks))
	r.Pick, r.Auto, r.Step, r.Wrong = l.Quiz.Answer, true, "result", nil
	r.Log = append(r.Log, TurnLog{Turn: turn, Player: r.Lines[turn].Plan.Player, Auto: true})
	r.autoNext(turn)
}

// autoNext shows an auto-played turn for a few seconds, then moves on.
func (r *Room) autoNext(turn int) {
	r.notify()
	if r.autoT != nil {
		r.autoT.Stop()
	}
	r.autoT = time.AfterFunc(4*time.Second, func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.Phase == "playing" && r.Turn == turn && r.Step == "result" && r.Auto {
			r.enterTurn(turn + 1)
			r.notify()
		}
	})
}

// Skip lets the host move on when the active player is idle.
func (r *Room) Skip(token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p := r.active()
	if p == nil || p.Token == token || !r.isHost(token) {
		return
	}
	switch {
	case r.Step == "result":
		r.enterTurn(r.Turn + 1)
	case r.Lines[r.Turn].Status == "ready":
		r.autoFill(r.Turn)
	default:
		return
	}
	r.notify()
}

// act runs fn when token is the active player and the turn is in the given step.
func (r *Room) act(token, step string, fn func(l *LineData)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p := r.active()
	if p == nil || p.Token != token || r.Step != step || r.Lines[r.Turn].Status != "ready" {
		return
	}
	fn(r.Lines[r.Turn].Data)
	r.notify()
}

// gact is act for a grammar game.
func (r *Room) gact(token, step string, fn func(ex *Exercise)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p := r.active()
	if p == nil || p.Token != token || r.Step != step || r.Lines[r.Turn].Status != "ready" || r.Lines[r.Turn].Ex == nil {
		return
	}
	fn(r.Lines[r.Turn].Ex)
	r.notify()
}

const maxAnswerRunes = 120

// Write takes the player's own sentence ending and has a model check it. The turn waits in the
// judging step; everyone sees the answer as soon as it is sent.
func (r *Room) Write(token, text string) {
	text = strings.TrimSpace(text)
	if rs := []rune(text); len(rs) > maxAnswerRunes {
		text = string(rs[:maxAnswerRunes])
	}
	if text == "" {
		return
	}
	r.gact(token, "write", func(ex *Exercise) {
		r.Text, r.Step = text, "judging"
		turn, gen, g := r.Turn, r.genID, r.Point
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
			defer cancel()
			v := r.w.judgeWrite(ctx, g, ex, text)
			r.mu.Lock()
			defer r.mu.Unlock()
			if gen != r.genID || r.Turn != turn || r.Step != "judging" {
				return
			}
			r.Verdict, r.Step = v, "result"
			// A turn that no one could check earns no star and counts as skipped.
			r.Log = append(r.Log, TurnLog{Turn: turn, Player: r.Lines[turn].Plan.Player, Correct: v.OK, Skipped: !v.Checked})
			r.notify()
		}()
	})
}

// Report removes the question on screen from the cache, so it is never asked again.
func (r *Room) Report(token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, p := r.find(token); p == nil || r.Phase != "playing" || r.Step != "result" || r.Mode != "grammar" || r.Lines[r.Turn].Ex == nil {
		return
	}
	ex := r.Lines[r.Turn].Ex
	if !r.Reports[ex.ID] {
		r.Reports[ex.ID] = true
		r.w.cache.remove(poolID(r.Point, ex.Level), ex.ID)
		r.logf("question %s reported", ex.ID)
		r.notify()
	}
}

func (r *Room) Begin(token string) {
	r.act(token, "scene", func(l *LineData) {
		n := len(l.Chunks)
		for range 30 {
			r.Shuf = mrand.Perm(n)
			if !acceptedOrder(l, r.Shuf) {
				break
			}
		}
		r.Placed, r.Wrong, r.Step = []int{}, nil, "reorder"
	})
}

func acceptedOrder(l *LineData, o []int) bool {
	return slices.ContainsFunc(l.AcceptedOrders, func(a []int) bool { return slices.Equal(a, o) })
}

func (r *Room) Place(token string, c int) {
	r.act(token, "reorder", func(l *LineData) {
		if c >= 0 && c < len(l.Chunks) && !slices.Contains(r.Placed, c) {
			r.Placed = append(r.Placed, c)
			r.Wrong = nil
		}
	})
}

func (r *Room) Unplace(token string, c int) {
	r.act(token, "reorder", func(l *LineData) {
		if i := slices.Index(r.Placed, c); i >= 0 {
			r.Placed = slices.Delete(r.Placed, i, i+1)
			r.Wrong = nil
		}
	})
}

func (r *Room) Confirm(token string) {
	r.act(token, "reorder", func(l *LineData) {
		if len(r.Placed) != len(l.Chunks) {
			return
		}
		if acceptedOrder(l, r.Placed) {
			r.Step, r.Wrong = "reading", nil
			if r.readCheck() == "after" {
				r.Step = "quiz"
			}
			return
		}
		best, bestMiss := l.AcceptedOrders[0], 1<<30
		for _, a := range l.AcceptedOrders {
			miss := 0
			for k := range a {
				if a[k] != r.Placed[k] {
					miss++
				}
			}
			if miss < bestMiss {
				best, bestMiss = a, miss
			}
		}
		r.Wrong = map[int]bool{}
		for k := range best {
			if best[k] != r.Placed[k] {
				r.Wrong[r.Placed[k]] = true
			}
		}
	})
}

// reading reports whether the turn is in one of the read-aloud steps.
func (r *Room) reading() bool {
	return r.Step == "reading" || r.Step == "hearing" || r.Step == "heard"
}

// ReadDone ends the reading, with or without a verdict: on to the quiz, or to the next turn
// when the reading comes after the quiz.
func (r *Room) ReadDone(token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if p := r.active(); p == nil || p.Token != token || !r.reading() {
		return
	}
	if r.readCheck() == "after" {
		r.enterTurn(r.Turn + 1)
	} else {
		r.Step = "quiz"
	}
	r.notify()
}

// SubmitReading takes the active player's reading aloud as a WAV file and has a model judge
// their pronunciation. Everyone sees the verdict.
func (r *Room) SubmitReading(token string, wav []byte) {
	if len(wav) <= 44 || string(wav[:4]) != "RIFF" {
		return
	}
	r.act(token, "reading", func(l *LineData) {
		if r.readCheck() == "off" {
			return
		}
		r.Step, r.Pron = "hearing", nil
		turn, gen := r.Turn, r.genID
		p := r.Players[r.Lines[turn].Plan.Player]
		level, pos := p.Level, p.Pos
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
			defer cancel()
			v := r.hear(ctx, l, level, pos, wav)
			r.mu.Lock()
			defer r.mu.Unlock()
			if gen != r.genID || r.Turn != turn || r.Step != "hearing" {
				return
			}
			r.Pron, r.Step = v, "heard"
			r.notify()
		}()
	})
}

func (r *Room) Answer(token string, o int) {
	if r.Mode == "grammar" {
		r.gact(token, "quiz", func(ex *Exercise) {
			if o >= 0 && o < len(ex.Options) {
				r.Pick, r.Step = o, "result"
				r.Log = append(r.Log, TurnLog{Turn: r.Turn, Player: r.Lines[r.Turn].Plan.Player, Correct: o == ex.Answer})
			}
		})
		return
	}
	r.act(token, "quiz", func(l *LineData) {
		if o < 0 || o >= len(l.Quiz.Options) {
			return
		}
		r.Pick, r.Step = o, "result"
		r.Log = append(r.Log, TurnLog{Turn: r.Turn, Player: r.Lines[r.Turn].Plan.Player, Correct: o == l.Quiz.Answer})
	})
}

func (r *Room) Next(token string) {
	r.act(token, "result", func(*LineData) {
		if r.readCheck() == "after" {
			r.Step = "reading"
			return
		}
		r.enterTurn(r.Turn + 1)
	})
}

// Reset starts a new lobby after a finished game. Anyone can do it, including people who left.
func (r *Room) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Phase != "finished" {
		return
	}
	r.toLobby("")
	r.notify()
}

// Close ends a finished story for everyone and frees the table.
func (r *Room) Close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Phase != "finished" {
		return
	}
	r.toLobby("")
	r.Players = nil
	r.notify()
}

// score counts stars: correct quiz answers on turns the player played themselves.
func (r *Room) score(i int) (ok, n int) {
	for _, l := range r.Log {
		if l.Player == i && !l.Skipped && !l.Auto {
			n++
			if l.Correct {
				ok++
			}
		}
	}
	return
}

func (r *Room) autoCount(i int) (n int) {
	for _, l := range r.Log {
		if l.Player == i && l.Auto {
			n++
		}
	}
	return
}

// turnMissed reports whether the turn was played and its quiz answered wrong.
func (r *Room) turnMissed(turn int) bool {
	for _, l := range r.Log {
		if l.Turn == turn && !l.Auto && !l.Skipped && !l.Correct {
			return true
		}
	}
	return false
}

func (r *Room) linesReady() int {
	n := 0
	for _, l := range r.Lines {
		if l.Status != "pending" {
			n++
		}
	}
	return n
}

func (r *Room) progressPct() int {
	steps := map[string]int{"scene": 0, "reorder": 20, "reading": 55, "hearing": 60, "heard": 65, "quiz": 70, "write": 30, "judging": 70, "result": 95}
	if r.readCheck() == "after" {
		steps = map[string]int{"scene": 0, "reorder": 20, "quiz": 40, "result": 55, "reading": 70, "hearing": 80, "heard": 90}
	}
	frac := steps[r.Step]
	return (r.Turn*100 + frac) / len(r.Lines)
}

func (r *Room) String() string { return fmt.Sprintf("room(%s, %d players)", r.Phase, len(r.Players)) }

// startGrammar opens the briefing with the grammar card and writes the questions while the players read it.
func (r *Room) startGrammar() {
	n := nLinesFor(len(r.Players))
	r.Err, r.Phase = "", "briefing"
	r.Plan = &Plan{}
	r.Plan.Scenario.Title = r.Point.Pattern
	for i, p := range r.Players {
		r.Plan.Characters = append(r.Plan.Characters, Character{Player: i, Name: p.Name, Emoji: avatarEmojis[i%len(avatarEmojis)]})
		r.Plan.Briefings = append(r.Plan.Briefings, Briefing{Player: i})
	}
	r.Lines = make([]*LineState, n)
	for i := range r.Lines {
		r.Lines[i] = &LineState{Status: "pending", Plan: LinePlan{Index: i, Player: i % len(r.Players), Mood: "calm"}}
	}
	levels := make([]string, len(r.Players))
	for i, p := range r.Players {
		levels[i] = p.Level
	}
	go r.generateGrammar(r.Point, levels, n, r.genID)
}

// generateGrammar writes the questions for every turn. A turn's vocabulary follows the level of the
// player who answers it, so each level is asked for only the questions its turns need.
func (r *Room) generateGrammar(g *Grammar, levels []string, n, gen int) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	r.mu.Lock()
	if gen == r.genID {
		r.cancelGen = cancel
	}
	r.mu.Unlock()
	type slot struct{ level, kind string }
	slotOf := func(i int) slot { return slot{levels[i%len(levels)], exKind(i)} }
	need := map[slot]int{}
	for i := range n {
		need[slotOf(i)]++
	}
	t0 := time.Now()
	r.logf("grammar %s (%s): %d turns", g.Pattern, g.Level, n)
	var (
		mu   sync.Mutex
		got  = map[slot][]*Exercise{}
		last error
		wg   sync.WaitGroup
	)
	for s, c := range need {
		wg.Add(1)
		go func() {
			defer wg.Done()
			es, err := r.w.questionsFor(ctx, g, s.level, s.kind, c)
			mu.Lock()
			defer mu.Unlock()
			got[s] = es
			if err != nil {
				last = err
			}
		}()
	}
	wg.Wait()
	r.mu.Lock()
	defer r.mu.Unlock()
	if gen != r.genID {
		return
	}
	ok := 0
	for i, l := range r.Lines {
		src := got[slotOf(i)]
		if len(src) == 0 {
			l.Status = "failed"
			continue
		}
		l.Ex, l.Status = src[0], "ready"
		got[slotOf(i)] = src[1:]
		ok++
	}
	if ok == 0 {
		r.logf("questions failed: %v", last)
		r.toLobby("Question generation failed: " + fmt.Sprint(last))
		r.notify()
		return
	}
	r.logf("questions ready: %d/%d (%.1fs)", ok, n, time.Since(t0).Seconds())
	if r.Phase == "playing" && r.Step == "scene" {
		r.enterTurn(r.Turn)
	}
	r.notify()
	if !r.w.offline() {
		for _, lv := range slices.Sorted(maps.Keys(levelSet(levels))) {
			r.w.topUp(g, lv, "choice")
			r.w.topUp(g, lv, "write")
		}
	}
}

func levelSet(ls []string) map[string]bool {
	m := map[string]bool{}
	for _, l := range ls {
		m[l] = true
	}
	return m
}

// seedLevel starts a player's level picker at their profile level. A level
// they already picked in this room wins.
func (r *Room) seedLevel(token string, lv int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.prefs[token]; !ok && lv >= 0 && lv <= 14 {
		r.prefs[token] = lv
	}
}
