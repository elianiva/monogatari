package web

import (
	"net/http"
	"time"

	"github.com/starfederation/datastar-go/datastar"
)

func (s *Server) logsPage(w http.ResponseWriter, r *http.Request, v Viewer) {
	lines, _ := s.engine.Logs().Lines()
	s.render(w, "logs", v, lines)
}

func (s *Server) logsStream(w http.ResponseWriter, r *http.Request, v Viewer) {
	sse := datastar.NewSSE(w, r)
	tick := time.NewTicker(500 * time.Millisecond)
	defer tick.Stop()
	lastSeq := -1
	for {
		lines, seq := s.engine.Logs().Lines()
		if seq != lastSeq {
			if err := sse.PatchElements(s.fragment("log-lines", lines)); err != nil {
				return
			}
			lastSeq = seq
		}
		select {
		case <-r.Context().Done():
			return
		case <-tick.C:
		}
	}
}
