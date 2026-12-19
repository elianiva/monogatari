package game

import (
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/starfederation/datastar-go/datastar"
)

// maxClipBytes caps a reading: about 2 minutes of 16 kHz 16-bit mono.
const maxClipBytes = 4 << 20

// maxDrillBytes caps all the answers of one speaking drill, sent together.
const maxDrillBytes = 8 * maxClipBytes

// Who is the signed-in person behind a request. Token identifies their seat,
// Name is the name they join with, and Level is their level step (0 to 14).
type Who struct {
	Token, Name string
	Level       int
}

// Mount adds the game's stream and actions under /story. who identifies the
// signed-in person. saveLevel stores a level the player picks in the lobby.
func (room *Room) Mount(mux *http.ServeMux, who func(*http.Request) (Who, bool), saveLevel func(*http.Request, int)) {
	mux.HandleFunc("GET /story/stream", func(w http.ResponseWriter, r *http.Request) {
		if u, ok := who(r); ok {
			room.stream(w, r, u)
		} else {
			http.Error(w, "sign in", http.StatusUnauthorized)
		}
	})
	post := func(path string, fn func(u Who, r *http.Request)) {
		mux.HandleFunc("POST /story/"+path, func(w http.ResponseWriter, r *http.Request) {
			u, ok := who(r)
			if !ok {
				http.Error(w, "sign in", http.StatusUnauthorized)
				return
			}
			fn(u, r)
			datastar.NewSSE(w, r)
		})
	}
	tok := func(fn func(t string, r *http.Request)) func(Who, *http.Request) {
		return func(u Who, r *http.Request) { fn(u.Token, r) }
	}
	post("join", func(u Who, r *http.Request) { room.Join(u.Token, u.Name) })
	post("level", func(u Who, r *http.Request) {
		if lv := qint(r, "lv"); lv >= 0 && lv <= 14 {
			room.SetLevel(u.Token, lv)
			saveLevel(r, lv)
		}
	})
	post("solo", tok(func(t string, r *http.Request) { room.SetSolo(t, r.URL.Query().Get("on") == "1") }))
	post("mode", tok(func(t string, r *http.Request) { room.SetMode(t, r.URL.Query().Get("m")) }))
	post("point", tok(func(t string, r *http.Request) { room.SetPoint(t, r.URL.Query().Get("id")) }))
	post("tab", tok(func(t string, r *http.Request) { room.SetTab(t, r.URL.Query().Get("l")) }))
	post("write", tok(func(t string, r *http.Request) {
		var s struct {
			Text string `json:"_text"`
		}
		_ = datastar.ReadSignals(r, &s) // bad input leaves the answer empty, which Write ignores
		room.Write(t, s.Text)           //nolint:contextcheck // the room outlives any one request, so its goroutines must not use the request context
	}))
	post("report", tok(func(t string, _ *http.Request) { room.Report(t) }))
	post("ready", tok(func(t string, _ *http.Request) { room.ToggleReady(t) })) //nolint:contextcheck // the room outlives any one request
	post("leave", tok(func(t string, _ *http.Request) { room.Leave(t) }))       //nolint:contextcheck // the room outlives any one request
	post("abort", tok(func(t string, _ *http.Request) { room.Abort(t) }))
	post("kick", tok(func(t string, r *http.Request) { room.Kick(t, r.URL.Query().Get("id")) })) //nolint:contextcheck // the room outlives any one request
	post("brief", tok(func(t string, r *http.Request) { room.SetStep(t, qint(r, "d")) }))
	post("toggle", tok(func(t string, r *http.Request) { room.Toggle(t, r.URL.Query().Get("k")) }))
	post("furi", tok(func(t string, _ *http.Request) { room.ToggleFuri(t) }))
	post("startnow", tok(func(t string, _ *http.Request) { room.StartNow(t) }))
	post("skip", tok(func(t string, _ *http.Request) { room.Skip(t) }))
	post("begin", tok(func(t string, _ *http.Request) { room.Begin(t) }))
	post("place", tok(func(t string, r *http.Request) { room.Place(t, qint(r, "c")) }))
	post("unplace", tok(func(t string, r *http.Request) { room.Unplace(t, qint(r, "c")) }))
	post("confirm", tok(func(t string, _ *http.Request) { room.Confirm(t) }))
	post("readdone", tok(func(t string, _ *http.Request) { room.ReadDone(t) }))
	post("readcheck", tok(func(t string, r *http.Request) { room.SetReadCheck(t, r.URL.Query().Get("m")) }))
	// hear takes the recording as a raw WAV body, not Datastar signals.
	mux.HandleFunc("POST /story/hear", func(w http.ResponseWriter, r *http.Request) {
		u, ok := who(r)
		if !ok {
			http.Error(w, "sign in", http.StatusUnauthorized)
			return
		}
		wav, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxClipBytes))
		if err != nil {
			http.Error(w, "the recording is too long", http.StatusRequestEntityTooLarge)
			return
		}
		room.SubmitReading(u.Token, wav) //nolint:contextcheck // the room outlives any one request
		w.WriteHeader(http.StatusNoContent)
	})
	post("answer", tok(func(t string, r *http.Request) { room.Answer(t, qint(r, "o")) }))
	post("next", tok(func(t string, _ *http.Request) { room.Next(t) }))
	post("reset", func(Who, *http.Request) { room.Reset() })
	post("close", func(Who, *http.Request) { room.Close() })
}

func (room *Room) stream(w http.ResponseWriter, r *http.Request, u Who) {
	room.seedLevel(u.Token, u.Level)
	sse := datastar.NewSSE(w, r, datastar.WithCompression(datastar.WithBrotli(datastar.WithBrotliLevel(4)), datastar.WithGzip()))
	ch := make(chan struct{}, 1)
	room.connect(u.Token, ch)
	defer room.disconnect(u.Token, ch) //nolint:contextcheck // the room outlives any one request, so its goroutines must not use the request context
	tick := time.NewTicker(20 * time.Second)
	defer tick.Stop()
	// send patches the page only when this viewer's HTML changed since the last frame.
	var last string
	send := func(force bool) bool { //nolint:contextcheck // rendering only builds a string and needs no cancellation
		v := room.View(u.Token)
		if v == last && !force {
			return true
		}
		last = v
		return sse.PatchElements(v) == nil
	}
	if !send(true) {
		return
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ch:
			if !send(false) {
				return
			}
		case <-tick.C:
			// A forced frame doubles as a keep-alive: raw writes would bypass the compressor.
			if !send(true) {
				return
			}
		}
	}
}

func qint(r *http.Request, k string) int {
	n, err := strconv.Atoi(r.URL.Query().Get(k))
	if err != nil {
		return -1
	}
	return n
}
