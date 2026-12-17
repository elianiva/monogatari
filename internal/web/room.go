package web

import (
	"monogatari/internal/tutor"
	"net/http"
	"time"

	"github.com/disgoorg/snowflake/v2"
	"github.com/starfederation/datastar-go/datastar"
)

type roomData struct {
	Viewer    Viewer
	Snap      tutor.Snapshot
	Remaining int
	Percent   int
	MyTurn    bool
	MeID      int64
	TurnIndex int         // seat of the student with the turn, for the pointer
	Playing   int         // students in the call who are not sitting out
	Latest    *tutor.Line // newest transcript line, shown as a subtitle
}

func (s *Server) roomData(v Viewer) roomData {
	snap := s.engine.Snapshot()
	d := roomData{Viewer: v, Snap: snap, MeID: v.UserID}
	for _, p := range snap.Participants {
		if !p.Out {
			d.Playing++
		}
	}
	if n := len(snap.Transcript); n > 0 {
		d.Latest = &snap.Transcript[n-1]
	}
	if t := snap.Turn; t != nil {
		for i, p := range snap.Participants {
			if p.HasTurn {
				d.TurnIndex = i
				d.MyTurn = !v.Admin && p.Profile == v.UserID
			}
		}
		if !t.Deadline.IsZero() {
			set, _ := s.store.Settings()
			left := time.Until(t.Deadline)
			d.Remaining = max(0, int(left.Seconds()+0.99))
			if set.TurnSeconds > 0 {
				d.Percent = max(0, min(100, int(left*100/(time.Duration(set.TurnSeconds)*time.Second))))
			}
		}
	}
	return d
}

func (s *Server) roomPage(w http.ResponseWriter, r *http.Request, v Viewer) {
	s.render(w, "room", v, s.roomData(v))
}

// roomStream pushes the room whenever the engine changes, at most every 150 ms,
// and once a second while a turn clock runs.
func (s *Server) roomStream(w http.ResponseWriter, r *http.Request, v Viewer) {
	sse := datastar.NewSSE(w, r)
	changes, unsub := s.engine.Subscribe()
	defer unsub()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	last := ""
	for {
		html := s.fragment("room-live", s.roomData(v))
		if html != last {
			if err := sse.PatchElements(html); err != nil {
				return
			}
			last = html
		}
		select {
		case <-r.Context().Done():
			return
		case <-changes:
		case <-tick.C:
		}
		time.Sleep(150 * time.Millisecond)
	}
}

func (s *Server) botAction(w http.ResponseWriter, r *http.Request, v Viewer) {
	sse := datastar.NewSSE(w, r)
	switch r.PathValue("action") {
	case "start":
		if err := s.engine.Start(); err != nil {
			s.toast(sse, err.Error(), true)
		}
	case "stop":
		s.engine.Stop()
	case "begin":
		if err := s.engine.Begin(); err != nil {
			s.toast(sse, err.Error(), true)
		}
	case "end":
		s.engine.EndLesson()
	case "pause":
		s.engine.Pause()
	case "resume":
		s.engine.Resume()
	case "skip":
		s.engine.Skip()
	case "wrap":
		s.engine.WrapUp()
	}
}

// seatAction runs a seat menu item. "out" takes a student out of the lesson
// or brings them back: an admin for anyone, a student for their own seat.
// "give" (admin only) hands them the floor now.
func (s *Server) seatAction(w http.ResponseWriter, r *http.Request, v Viewer) {
	id, err := snowflake.Parse(r.PathValue("id"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	sse := datastar.NewSSE(w, r)
	for _, p := range s.engine.Snapshot().Participants {
		if p.UserID != id {
			continue
		}
		switch action := r.PathValue("action"); {
		case action == "out" && (v.Admin || (v.UserID != 0 && p.Profile == v.UserID)):
			s.engine.SetSittingOut(id, !p.Out)
			return
		case action == "give" && v.Admin:
			if err := s.engine.GiveTurn(id); err != nil {
				s.toast(sse, err.Error(), true)
			}
			return
		}
	}
	s.toast(sse, "You can only change your own seat.", true)
}
