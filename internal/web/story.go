package web

import (
	"fmt"
	"monogatari/internal/game"
	"net/http"
)

// levelGroups splits the 15 level steps into their five JLPT levels, for the level picker.
func levelGroups() [][]string {
	ls := game.Levels()
	return [][]string{ls[0:3], ls[3:6], ls[6:9], ls[9:12], ls[12:15]}
}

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
