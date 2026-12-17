package tutor

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"monogatari/internal/store"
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
