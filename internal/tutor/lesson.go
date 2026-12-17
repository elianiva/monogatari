package tutor

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"monogatari/internal/store"
	"slices"
	"strings"
	"time"

	"github.com/disgoorg/snowflake/v2"
	"google.golang.org/genai"
)

// Pause puts the lesson on a break. Sensei stops talking, no mic opens, and
// the turn in progress is dropped. The rotation, topic, and model history
// stay, so Resume carries on where the lesson left off.
func (e *Engine) Pause() {
	e.mu.Lock()
	if !e.lesson || e.paused {
		e.mu.Unlock()
		return
	}
	e.paused = true
	e.turn, e.lastFloor, e.ended, e.undo, e.prev = nil, nil, nil, nil, nil
	e.tries = 0
	p := e.player
	e.mu.Unlock()
	if p != nil {
		p.Clear()
	}
	e.logger.Info("lesson paused")
	e.Notify()
}

// Resume ends the break. Sensei welcomes everyone back and asks the student
// on deck.
func (e *Engine) Resume() {
	e.mu.Lock()
	if !e.lesson || !e.paused {
		e.mu.Unlock()
		return
	}
	e.paused = false
	e.mu.Unlock()
	e.logger.Info("lesson resumed")
	e.Notify()
	e.askNext("The lesson goes on after a short break. Welcome everyone back in one short sentence and continue on the same topic.")
}

// GiveTurn hands the floor to one student now, as the admin asked. Sensei
// drops what it was doing and asks them.
func (e *Engine) GiveTurn(id snowflake.ID) error {
	var who *Participant
	for _, p := range e.participants() {
		if p.UserID == id {
			who = &p
		}
	}
	e.mu.Lock()
	switch {
	case !e.lesson || e.paused:
		e.mu.Unlock()
		return errors.New("Start or resume the lesson first.")
	case who == nil:
		e.mu.Unlock()
		return errors.New("That student is not playing.")
	}
	// Close the open turn without a result, so next_turn is not refused.
	e.turn, e.lastFloor, e.ended, e.undo, e.prev = nil, nil, nil, nil, nil
	e.tries = 0
	e.rot.onDeck = id
	p := e.player
	e.mu.Unlock()
	if p != nil {
		p.Clear()
	}
	e.logger.Info("admin gave the turn", "student", who.Name)
	e.Notify()
	e.askNext("The teacher running the call gives the floor to " + spoken(who.Name, who.Reading) + " now. Drop what you were saying.")
	return nil
}

// askNext tells Sensei to move the turn to the student on deck.
func (e *Engine) askNext(why string) {
	if e.isHybrid() {
		next := e.preview(0)
		e.sendText("(app: " + why + " Ask " + next + " one question by name, then end the reply with the line NEXT: {}.)")
		return
	}
	next := e.upNext(0)
	e.sendText("(" + why + " Call next_turn; it goes to " + next + ". Ask them one question by name.)")
}

// saveLesson keeps a finished lesson, then asks the model for a short recap
// per student and saves each "practise" line as a review item on their
// profile, so the next lesson brings it back.
func (e *Engine) saveLesson(l store.Lesson) {
	if len(l.Transcript) == 0 {
		return
	}
	id, err := e.store.AddLesson(l)
	if err != nil {
		e.logger.Warn("save lesson", "err", err)
		return
	}
	e.logger.Info("lesson saved", "id", id, "lines", len(l.Transcript), "usd", fmt.Sprintf("%.4f", l.CostUSD))
	recap, usd, err := e.makeRecap(l)
	if err != nil {
		e.logger.Warn("lesson recap", "err", err)
		return
	}
	if err := e.store.SetLessonRecap(id, recap, usd); err != nil {
		e.logger.Warn("save recap", "err", err)
	}
	for _, r := range recap {
		if r.Profile != 0 && strings.TrimSpace(r.Practise) != "" {
			if err := e.store.AddNote(r.Profile, store.Note{Target: r.Practise, Outcome: store.ReviewOutcome, Note: "from the lesson recap"}); err != nil {
				e.logger.Warn("save review item", "student", r.Name, "err", err)
			}
		}
	}
	e.logger.Info("lesson recap saved", "id", id, "students", len(recap), "usd", fmt.Sprintf("%.4f", usd))
}

func (e *Engine) makeRecap(l store.Lesson) ([]store.Recap, float64, error) {
	spokeUp := map[string]bool{}
	var b strings.Builder
	for _, line := range l.Transcript {
		fmt.Fprintf(&b, "%s: %s\n", line.Who, line.Text)
		spokeUp[line.Who] = true
	}
	var names []string
	byName := map[string]store.LessonStudent{}
	for _, s := range l.Students {
		if spokeUp[s.Name] {
			names = append(names, s.Name)
			byName[s.Name] = s
		}
	}
	if len(names) == 0 {
		return nil, 0, nil
	}
	s, err := e.store.Settings()
	if err != nil {
		return nil, 0, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	client, err := genai.NewClient(ctx, &genai.ClientConfig{APIKey: s.GeminiKey, Backend: genai.BackendGeminiAPI})
	if err != nil {
		return nil, 0, err
	}
	prompt := "Below is the transcript of a Japanese speaking lesson. Sensei is the tutor. For each of these students: " +
		strings.Join(names, ", ") + ", write one thing they did well and one specific thing to practise next time " +
		"(a word, a grammar point, or a sound, short, e.g. \"past tense ました\" or \"particle で for places\"). " +
		"Base both only on what they said. Write in English. Use each name exactly as listed.\n\n" + b.String()
	cfg := &genai.GenerateContentConfig{
		ResponseMIMEType: "application/json",
		ThinkingConfig:   &genai.ThinkingConfig{ThinkingLevel: hybridThink},
		ResponseSchema: &genai.Schema{Type: genai.TypeArray, Items: &genai.Schema{
			Type: genai.TypeObject,
			Properties: map[string]*genai.Schema{
				"name":     {Type: genai.TypeString},
				"did_well": {Type: genai.TypeString},
				"practise": {Type: genai.TypeString},
			},
			Required: []string{"name", "did_well", "practise"},
		}},
	}
	res, err := client.Models.GenerateContent(ctx, hybridModel, genai.Text(prompt), cfg)
	if err != nil {
		return nil, 0, err
	}
	var used usage
	usd := 0.0
	if u := liveUsage(res.UsageMetadata); u != nil {
		usd = used.add(u, prices[hybridModel])
	}
	var out []store.Recap
	if err := json.Unmarshal([]byte(res.Text()), &out); err != nil {
		return nil, usd, fmt.Errorf("recap JSON: %w", err)
	}
	kept := out[:0]
	for _, r := range out {
		if st, ok := byName[r.Name]; ok {
			r.Profile = st.Profile
			kept = append(kept, r)
		}
	}
	return kept, usd, nil
}

// Begin starts a lesson with the students who are playing: a new rotation,
// a new topic, and an empty transcript.
func (e *Engine) Begin() error {
	players := e.participants()
	e.mu.Lock()
	switch {
	case e.status != Live:
		e.mu.Unlock()
		return errors.New("Sensei is not connected yet.")
	case e.lesson || e.wrapping:
		e.mu.Unlock()
		return errors.New("A lesson is already running.")
	case len(players) == 0:
		e.mu.Unlock()
		return errors.New("Nobody is playing. Add someone to the lesson first.")
	}
	e.resetLessonLocked()
	e.transcript, e.lesson, e.paused, e.problem = nil, true, false, ""
	e.lessonAt, e.lessonUSD = time.Now(), 0
	e.lessonWho = map[snowflake.ID]store.LessonStudent{}
	for _, p := range players {
		e.lessonWho[p.UserID] = store.LessonStudent{Profile: p.Profile, Name: p.Name}
	}
	e.mu.Unlock()
	e.logger.Info("lesson started", "students", len(players))
	e.Notify()
	if e.isHybrid() {
		e.mu.Lock()
		topic := e.suggestTopicLocked()
		e.mu.Unlock()
		first := ""
		if next := e.preview(0); next != "" {
			first = " Ask " + next + "."
		}
		e.sendText("(The lesson is starting. Greet everyone in one short sentence, say today's topic, \"" + topic + "\" (or a close variant that fits today's focus), and ask the first student one question about it by name." + first +
			" End the reply with the line TOPIC: and the topic, then the line NEXT: {}.)")
		return nil
	}
	first := ""
	if next := e.upNext(0); next != "" {
		first = " It goes to " + next + "; ask them the first question by name."
	}
	e.mu.Lock()
	topic := e.suggestTopicLocked()
	e.mu.Unlock()
	e.sendText("(The lesson is starting. Call set_topic with \"" + topic + "\" (or a close variant that fits today's focus), greet everyone in one short sentence and say the topic, then call next_turn." + first + ")")
	return nil
}

// EndLesson stops the lesson now and keeps the bot in the call. Sensei stops
// talking, no mic opens, and the model session restarts without the
// lesson's history, so the next lesson starts clean.
func (e *Engine) EndLesson() { e.endLesson(true) }

func (e *Engine) endLesson(cut bool) {
	e.mu.Lock()
	if !e.lesson && !e.wrapping {
		e.mu.Unlock()
		return
	}
	e.lesson, e.wrapping, e.fresh, e.paused = false, false, true, false
	e.turn, e.lastFloor, e.ended, e.undo = nil, nil, nil, nil
	e.pendingResp, e.replyText, e.askNames = nil, "", nil
	e.respGen++
	e.sittingOut = map[snowflake.ID]bool{} // everyone in the call plays in the next lesson
	p := e.player
	l := store.Lesson{Started: e.lessonAt, Ended: time.Now(), Topics: slices.Clone(e.topicsUsed), CostUSD: e.lessonUSD}
	for _, w := range e.lessonWho {
		l.Students = append(l.Students, w)
	}
	for _, line := range e.transcript {
		if strings.TrimSpace(line.Text) != "" {
			l.Transcript = append(l.Transcript, store.LessonLine{Who: line.Who, Text: strings.TrimSpace(line.Text)})
		}
	}
	e.mu.Unlock()
	go e.saveLesson(l)
	if cut && p != nil {
		p.Clear()
	}
	e.sendMu.Lock()
	if e.session != nil {
		_ = e.session.Close() // geminiLoop reconnects; fresh drops the old history
	}
	e.sendMu.Unlock()
	e.logger.Info("lesson ended", "cut_audio", cut)
	e.Notify()
}

// resetLessonLocked clears the turn, rotation, and topic state of the last
// lesson. Call with e.mu held.
func (e *Engine) resetLessonLocked() {
	e.rot = newRotation()
	e.ended, e.prev, e.lastFloor, e.turn, e.undo = nil, nil, nil, nil, nil
	e.topic, e.planned, e.topicHeard, e.topicTurns, e.topicsUsed, e.tries = "", "", map[snowflake.ID]bool{}, 0, nil, 0
}

// SetSittingOut takes a student out of the lesson or brings them back. A
// student who sits out leaves the rotation, and their mic is never forwarded.
// If it is their turn, the turn ends.
func (e *Engine) SetSittingOut(userID snowflake.ID, out bool) {
	e.mu.Lock()
	if out == e.sittingOut[userID] {
		e.mu.Unlock()
		return
	}
	if !out {
		delete(e.sittingOut, userID)
		e.mu.Unlock()
		e.logger.Info("student joined the lesson", "user", userID)
		e.Notify()
		return
	}
	e.sittingOut[userID] = true
	if e.ended != nil && e.ended.UserID == userID {
		e.ended = nil
	}
	if e.lastFloor != nil && e.lastFloor.UserID == userID {
		e.lastFloor = nil
	}
	if e.rot != nil && e.rot.onDeck == userID {
		e.rot.onDeck = 0
	}
	e.logger.Info("student is sitting out", "user", userID)
	if t := e.turn; t != nil && t.UserID == userID {
		e.endTurnLocked("(" + e.spoken(t.Name) + " is sitting out now. Move on to the next student.)") // releases e.mu
		return
	}
	e.mu.Unlock()
	e.Notify()
}

// WrapUp closes any unanswered turn and asks the tutor for the closing recap.
func (e *Engine) WrapUp() {
	e.mu.Lock()
	if !e.lesson {
		e.mu.Unlock()
		return
	}
	if t := e.turn; t != nil && !t.started {
		e.turn = nil
	}
	e.lastFloor = nil
	// The recap ends the break: a paused lesson drops Sensei's audio.
	e.lesson, e.wrapping, e.paused = false, true, false
	e.mu.Unlock()
	e.Notify()
	rule := "Do not call any tools."
	if e.isHybrid() {
		rule = "Do not write TOPIC, NEXT, or GIVE lines."
	}
	e.sendText("(Time to wrap up. " + rule + " For each student, by name, say one thing they did well today and one thing to practise before next time. Then say goodbye.)")
}

// FinishTurn lets the student whose turn it is end it from the dashboard.
// It reports whether that student had the floor.
func (e *Engine) FinishTurn(profile int64) bool {
	e.mu.Lock()
	t := e.turn
	if t == nil || profile == 0 || t.profile != profile || !t.Open {
		e.mu.Unlock()
		return false
	}
	t.done = true
	if t.started {
		e.endTurnLocked("")
	} else {
		e.endTurnLocked("(" + e.spoken(t.Name) + " passed this turn.)")
	}
	return true
}

// Skip ends the current turn now.
func (e *Engine) Skip() {
	e.mu.Lock()
	t := e.turn
	if t == nil {
		e.mu.Unlock()
		return
	}
	e.endTurnLocked("(" + e.spoken(t.Name) + " passed this turn.)")
}

// Reconfigure sends the current prompt and roster to a running session, and
// applies the speaking speed.
func (e *Engine) Reconfigure() {
	s, err := e.store.Settings()
	if err != nil {
		return
	}
	e.mu.Lock()
	if e.player != nil {
		e.player.SetSpeed(s.Live.SpeedValue())
	}
	e.mu.Unlock()
	e.send(func(sess liveSession) error {
		return sess.SendContextUpdate(genai.LiveClientContextUpdate{
			SystemInstruction: genai.NewContentFromText(e.instruction(s), genai.RoleUser),
		})
	})
}
