package web

import (
	"fmt"
	"monogatari/internal/store"
	"net/http"
	"strconv"
	"strings"

	"github.com/starfederation/datastar-go/datastar"
)

func (s *Server) profilePage(w http.ResponseWriter, r *http.Request, v Viewer) {
	id := v.UserID
	if v.Admin {
		id, _ = strconv.ParseInt(r.PathValue("id"), 10, 64)
	}
	u, err := s.store.User(id)
	if err != nil {
		if v.Admin {
			http.Redirect(w, r, "/students", http.StatusSeeOther)
			return
		}
		http.NotFound(w, r)
		return
	}
	nav := "profile"
	if v.Admin {
		nav = "student"
	}
	notes, _ := s.store.Notes(u.ID, 20)
	s.render(w, nav, v, profileData{User: u, Notes: notes})
}

type profileData struct {
	User  store.User
	Notes []store.Note
}

func (s *Server) saveUser(w http.ResponseWriter, r *http.Request, v Viewer) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	sse := func() *datastar.ServerSentEventGenerator { return datastar.NewSSE(w, r) }
	if !v.Admin && id != v.UserID {
		http.Error(w, "You can only edit your own profile", http.StatusForbidden)
		return
	}
	var in struct {
		Name    string `json:"name"`
		Discord string `json:"discord"`
		Reading string `json:"reading"`
		Level   string `json:"level"`
		Goals   string `json:"goals"`
	}
	if err := datastar.ReadSignals(r, &in); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(in.Name) == "" {
		s.toast(sse(), "Name can't be empty.", true)
		return
	}
	u := store.User{ID: id, Name: strings.TrimSpace(in.Name), Discord: in.Discord, Reading: strings.TrimSpace(in.Reading), Level: in.Level, Goals: strings.TrimSpace(in.Goals)}
	if err := s.store.SaveUser(u); err != nil {
		msg := err.Error()
		if strings.Contains(msg, "UNIQUE") {
			msg = "Someone already uses that name."
		}
		s.toast(sse(), msg, true)
		return
	}
	s.engine.Reconfigure()
	s.engine.Notify()
	s.toast(sse(), "Saved", false)
}

func (s *Server) studentsPage(w http.ResponseWriter, r *http.Request, v Viewer) {
	users, err := s.store.Users()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	s.render(w, "students", v, users)
}

func (s *Server) addUser(w http.ResponseWriter, r *http.Request, v Viewer) {
	var in struct {
		NewName string `json:"newName"`
	}
	_ = datastar.ReadSignals(r, &in) // bad input leaves the fields empty, which is handled below
	sse := datastar.NewSSE(w, r)
	if strings.TrimSpace(in.NewName) == "" {
		return
	}
	u, err := s.store.UserByName(strings.TrimSpace(in.NewName))
	if err != nil {
		s.toast(sse, err.Error(), true)
		return
	}
	_ = sse.Redirect(fmt.Sprintf("/students/%d", u.ID))
}

func (s *Server) deleteUser(w http.ResponseWriter, r *http.Request, v Viewer) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	sse := datastar.NewSSE(w, r)
	if err := s.store.DeleteUser(id); err != nil {
		s.toast(sse, err.Error(), true)
		return
	}
	s.engine.Notify()
	_ = sse.Redirect("/students")
}
