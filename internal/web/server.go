// Package web serves the Datastar dashboard.
package web

import (
	"bytes"
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"fmt"
	"html/template"
	"io/fs"
	"monogatari/internal/game"
	"monogatari/internal/store"
	"monogatari/internal/tutor"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/starfederation/datastar-go/datastar"
)

//go:embed templates/*.html
var templateFS embed.FS

//go:embed static
var staticFS embed.FS

type Server struct {
	store    *store.Store
	engine   *tutor.Engine
	story    *game.Room
	reader   *game.Reader
	drills   *game.Drills
	password string
	secret   []byte
	tmpl     *template.Template

	failMu sync.Mutex
	fails  map[string][]time.Time // failed sign-ins by client address
}

// New builds the dashboard.
func New(st *store.Store, eng *tutor.Engine, story *game.Room, adminPassword string) (*Server, error) {
	secret, err := sessionSecret(st)
	if err != nil {
		return nil, err
	}
	version := staticVersion()
	tmpl, err := template.New("").Funcs(template.FuncMap{
		// asset adds a content hash so browsers load new files after a deploy.
		"asset":    func(name string) string { return "/static/" + name + "?v=" + version },
		"initials": initials,
		"guide": func() (template.HTML, error) {
			var b bytes.Buffer
			err := game.Guide().Render(context.Background(), &b)
			return template.HTML(b.String()), err //nolint:gosec // templ escapes the guide's text
		},
		"json":     toJSON,
		"contains": strings.Contains,
		"mod":      func(a, b int) int { return a % b },
		"add":      func(a, b int) int { return a + b },
		"usd":      func(v float64) string { return fmt.Sprintf("$%.2f", v) },
		"when":     func(t time.Time) string { return t.Local().Format("Mon 2 Jan, 15:04") },
		"mins":     func(a, b time.Time) int { return int(b.Sub(a).Minutes() + 0.5) },
		"pageLabel": func(nav string) string {
			return map[string]string{"room": "Room", "profile": "Profile", "students": "Students", "student": "Students", "settings": "Settings", "logs": "Logs", "lessons": "Lessons", "lesson": "Lessons", "speak": "Speak"}[nav]
		},
		"userSignals": func(u store.User) string {
			return toJSON(map[string]string{"name": u.Name, "reading": u.Reading, "discord": u.Discord, "level": u.Level, "goals": u.Goals})
		},
	}).ParseFS(templateFS, "templates/*.html")
	if err != nil {
		return nil, err
	}
	// One activity at a time: a story cannot start while a lesson runs at the same table.
	reader := story.NewReader()
	s := &Server{store: st, engine: eng, story: story, reader: reader, drills: story.NewDrills(), password: adminPassword, secret: secret, tmpl: tmpl, fails: map[string][]time.Time{}}
	story.Busy = func() string { return s.busy("a story") }
	reader.Busy = func() string { return s.busy("a reading") }
	reader.OnFinish = s.saveLookups
	s.drills.OnGrade = s.saveMistakes
	s.drills.Voice = eng.Say
	set, err := st.Settings()
	if err != nil {
		return nil, err
	}
	story.SetKeys(writerKeys(set))
	return s, nil
}

// staticVersion hashes the embedded static files.
func staticVersion() string {
	h := sha256.New()
	_ = fs.WalkDir(staticFS, "static", func(path string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			b, _ := staticFS.ReadFile(path)
			h.Write(b)
		}
		return nil
	})
	return hex.EncodeToString(h.Sum(nil))[:10]
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	static, _ := fs.Sub(staticFS, "static")
	mux.Handle("GET /static/", http.StripPrefix("/static/", http.FileServerFS(static)))

	mux.HandleFunc("GET /login", s.loginPage)
	mux.HandleFunc("POST /login", s.login)
	mux.HandleFunc("POST /logout", func(w http.ResponseWriter, r *http.Request) {
		clearSession(w)
		_ = datastar.NewSSE(w, r).Redirect("/login")
	})

	mux.HandleFunc("GET /{$}", s.auth(false, s.homePage))
	mux.HandleFunc("GET /room", s.auth(false, s.roomPage))
	mux.HandleFunc("GET /story", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/room", http.StatusMovedPermanently)
	})
	s.story.Mount(mux, s.player, s.savePlayerLevel)
	s.reader.Mount(mux, s.player)
	s.drills.Mount(mux, s.player)
	mux.HandleFunc("GET /speak", s.auth(false, func(w http.ResponseWriter, _ *http.Request, v Viewer) { s.render(w, "speak", v, nil) }))
	mux.HandleFunc("GET /sse/room", s.auth(false, s.roomStream))
	mux.HandleFunc("GET /profile", s.auth(false, s.profilePage))
	mux.HandleFunc("POST /api/turn/done", s.auth(false, func(w http.ResponseWriter, r *http.Request, v Viewer) {
		if !s.engine.FinishTurn(v.UserID) {
			s.toast(datastar.NewSSE(w, r), "It is not your turn.", true)
		}
	}))
	mux.HandleFunc("POST /api/users/{id}", s.auth(false, s.saveUser))
	mux.HandleFunc("POST /api/seat/{id}/{action}", s.auth(false, s.seatAction))
	mux.HandleFunc("GET /lessons", s.auth(false, s.lessonsPage))
	mux.HandleFunc("GET /lessons/{id}", s.auth(false, s.lessonPage))

	mux.HandleFunc("GET /students", s.auth(true, s.studentsPage))
	mux.HandleFunc("GET /students/{id}", s.auth(true, s.profilePage))
	mux.HandleFunc("POST /api/users", s.auth(true, s.addUser))
	mux.HandleFunc("DELETE /api/users/{id}", s.auth(true, s.deleteUser))
	mux.HandleFunc("GET /settings", s.auth(true, s.settingsPage))
	mux.HandleFunc("POST /api/settings", s.auth(true, s.saveSettings))
	mux.HandleFunc("GET /api/discord/channels", s.auth(true, s.discordOptions))
	mux.HandleFunc("GET /logs", s.auth(true, s.logsPage))
	mux.HandleFunc("GET /sse/logs", s.auth(true, s.logsStream))
	mux.HandleFunc("POST /api/bot/{action}", s.auth(true, s.botAction))
	return mux
}

type page struct {
	Viewer Viewer
	Name   string // the viewer's display name
	Nav    string
	Data   any
}

func (s *Server) render(w http.ResponseWriter, name string, v Viewer, data any) {
	p := page{Viewer: v, Nav: name, Data: data, Name: "Admin"}
	if !v.Admin {
		if u, err := s.store.User(v.UserID); err == nil {
			p.Name = u.Name
		}
	}
	var buf bytes.Buffer
	if err := s.tmpl.ExecuteTemplate(&buf, name, p); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = buf.WriteTo(w) // the client went away
}

func (s *Server) fragment(name string, data any) string {
	var buf bytes.Buffer
	if err := s.tmpl.ExecuteTemplate(&buf, name, data); err != nil {
		return fmt.Sprintf(`<div id="toast" class="toast error">%s</div>`, template.HTMLEscapeString(err.Error()))
	}
	return buf.String()
}

func (s *Server) toast(sse *datastar.ServerSentEventGenerator, msg string, isErr bool) {
	cls := "toast"
	if isErr {
		cls += " error"
	}
	_ = sse.PatchElements(fmt.Sprintf(`<div id="toast" class="%s">%s</div>`, cls, template.HTMLEscapeString(msg)), datastar.WithModeReplace())
}

// ---- Login ----
