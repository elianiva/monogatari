package web

import (
	"fmt"
	"monogatari/internal/game"
	"monogatari/internal/store"
	"net/http"
	"strconv"
	"strings"
)

// player tells the story game who is signed in. The admin plays as "Admin".
func (s *Server) player(r *http.Request) (game.Who, bool) {
	v, ok := s.viewer(r)
	if !ok {
		return game.Who{}, false
	}
	if v.Admin {
		return game.Who{Token: "admin", Name: "Admin", Level: -1}, true
	}
	u, err := s.store.User(v.UserID)
	if err != nil {
		return game.Who{}, false
	}
	return game.Who{Token: fmt.Sprintf("u%d", u.ID), Name: u.Name, Level: game.LevelIndex(u.Level)}, true
}

// savePlayerLevel keeps a level picked in the story lobby on the student's profile.
func (s *Server) savePlayerLevel(r *http.Request, lv int) {
	v, ok := s.viewer(r)
	if !ok || v.Admin {
		return
	}
	u, err := s.store.User(v.UserID)
	if err != nil || u.Level == game.Levels()[lv] {
		return
	}
	u.Level = game.Levels()[lv]
	if err := s.store.SaveUser(u); err == nil {
		s.engine.Reconfigure()
	}
}

// busy says why an activity cannot start: one thing happens at the table at a time.
func (s *Server) busy(what string) string {
	switch {
	case s.engine.Snapshot().Lesson:
		return "A lesson is running. Start " + what + " when it ends."
	case what != "a story" && !s.story.Idle():
		return "A story is under way. Start " + what + " when it ends."
	case what != "a reading" && !s.reader.Idle():
		return "A reading is under way. Start " + what + " when it ends."
	}
	return ""
}

// saveLookups keeps the words each student looked up while reading as review items on their profile.
func (s *Server) saveLookups(byToken map[string][]game.RWord) {
	for tok, words := range byToken {
		id, err := strconv.ParseInt(strings.TrimPrefix(tok, "u"), 10, 64)
		if err != nil || !strings.HasPrefix(tok, "u") {
			continue // the admin has no profile
		}
		for _, w := range words {
			note := "Looked up while reading"
			if g := w.Gloss; g != "" {
				note += ": " + g
			}
			if err := s.store.AddNote(id, store.Note{Target: w.Text(), Outcome: store.ReviewOutcome, Note: note}); err != nil {
				return
			}
		}
	}
}

// saveMistakes keeps a graded drill's worst mistakes on the student's profile to review.
func (s *Server) saveMistakes(tok, kind string, g *game.DrillGrade) {
	id, err := strconv.ParseInt(strings.TrimPrefix(tok, "u"), 10, 64)
	if err != nil || !strings.HasPrefix(tok, "u") {
		return // the admin has no profile
	}
	saved := 0
	for _, m := range g.Mistakes {
		if m.Said == "" || saved == 5 {
			continue // a silent answer has nothing to correct
		}
		saved++
		note := fmt.Sprintf("Speaking drill (%s): said %s. %s", kind, m.Said, m.Why)
		if err := s.store.AddNote(id, store.Note{Target: m.Fix, Outcome: store.ReviewOutcome, Note: note}); err != nil {
			return
		}
	}
}
