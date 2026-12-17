package web

import (
	"monogatari/internal/store"
	"net/http"
	"strconv"
)

type lessonView struct {
	store.Lesson
	Notes map[string][]store.Note // by student name, only for the students the viewer may see
}

func (s *Server) lessonsPage(w http.ResponseWriter, r *http.Request, v Viewer) {
	all, err := s.store.Lessons(100)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	var mine []store.Lesson
	for _, l := range all {
		if v.Admin || l.Has(v.UserID) {
			mine = append(mine, l)
		}
	}
	s.render(w, "lessons", v, mine)
}

func (s *Server) lessonPage(w http.ResponseWriter, r *http.Request, v Viewer) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	l, err := s.store.Lesson(id)
	if err != nil || (!v.Admin && !l.Has(v.UserID)) {
		http.Redirect(w, r, "/lessons", http.StatusSeeOther)
		return
	}
	d := lessonView{Lesson: l, Notes: map[string][]store.Note{}}
	for _, st := range l.Students {
		if st.Profile != 0 && (v.Admin || st.Profile == v.UserID) {
			d.Notes[st.Name], _ = s.store.LessonNotes(st.Profile, l)
		}
	}
	if !v.Admin { // a student sees only their own recap
		var own []store.Recap
		for _, rc := range l.Recap {
			if rc.Profile == v.UserID {
				own = append(own, rc)
			}
		}
		d.Recap = own
	}
	s.render(w, "lesson", v, d)
}
