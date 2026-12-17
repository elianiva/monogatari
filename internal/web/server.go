// Package web serves the Datastar dashboard.
package web

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html/template"
	"io/fs"
	"monogatari/internal/game"
	"monogatari/internal/store"
	"monogatari/internal/tutor"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/disgoorg/snowflake/v2"
	"github.com/starfederation/datastar-go/datastar"
)

//go:embed templates/*.html
var templateFS embed.FS

//go:embed static
var staticFS embed.FS

type Server struct {
	store      *store.Store
	engine     *tutor.Engine
	story      *game.Room
	password   string
	passphrase string // students must enter it to sign in, when set
	secret     []byte
	tmpl       *template.Template

	failMu sync.Mutex
	fails  map[string][]time.Time // failed sign-ins by client address
}

// levelGroups splits the 15 level steps into their five JLPT levels, for the level picker.
func levelGroups() [][]string {
	ls := game.Levels()
	return [][]string{ls[0:3], ls[3:6], ls[6:9], ls[9:12], ls[12:15]}
}

// New builds the dashboard. A non-empty passphrase is asked of students when they sign in.
func New(st *store.Store, eng *tutor.Engine, story *game.Room, adminPassword, passphrase string) (*Server, error) {
	secret, err := sessionSecret(st)
	if err != nil {
		return nil, err
	}
	version := staticVersion()
	tmpl, err := template.New("").Funcs(template.FuncMap{
		// asset adds a content hash so browsers load new files after a deploy.
		"asset":       func(name string) string { return "/static/" + name + "?v=" + version },
		"initials":    initials,
		"levelGroups": levelGroups,
		"guide": func() (template.HTML, error) {
			var b bytes.Buffer
			err := game.Guide().Render(context.Background(), &b)
			return template.HTML(b.String()), err //nolint:gosec // templ escapes the guide's text
		},
		"json":     toJSON,
		"contains": strings.Contains,
		"mod":      func(a, b int) int { return a % b },
		"usd":      func(v float64) string { return fmt.Sprintf("$%.2f", v) },
		"when":     func(t time.Time) string { return t.Local().Format("Mon 2 Jan, 15:04") },
		"mins":     func(a, b time.Time) int { return int(b.Sub(a).Minutes() + 0.5) },
		"pageLabel": func(nav string) string {
			return map[string]string{"room": "Room", "story": "Story", "profile": "Profile", "students": "Students", "student": "Students", "settings": "Settings", "logs": "Logs", "lessons": "Lessons", "lesson": "Lessons"}[nav]
		},
		"userSignals": func(u store.User) string {
			return toJSON(map[string]string{"name": u.Name, "reading": u.Reading, "discord": u.Discord, "level": u.Level, "goals": u.Goals})
		},
	}).ParseFS(templateFS, "templates/*.html")
	if err != nil {
		return nil, err
	}
	return &Server{store: st, engine: eng, story: story, password: adminPassword, passphrase: passphrase, secret: secret, tmpl: tmpl, fails: map[string][]time.Time{}}, nil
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

// sessionSecret keeps one signing key in the database so sessions survive restarts.
func sessionSecret(st *store.Store) ([]byte, error) {
	if v, err := st.Get("session_secret"); err == nil && v != "" {
		return hex.DecodeString(v)
	}
	b := make([]byte, 32)
	rand.Read(b)
	return b, st.Set(map[string]string{"session_secret": hex.EncodeToString(b)})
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

	mux.HandleFunc("GET /{$}", s.auth(false, s.roomPage))
	mux.HandleFunc("GET /story", s.auth(false, func(w http.ResponseWriter, r *http.Request, v Viewer) { s.render(w, "story", v, nil) }))
	s.story.Mount(mux, s.player, s.savePlayerLevel)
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

type handler func(http.ResponseWriter, *http.Request, Viewer)

func (s *Server) auth(admin bool, h handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		v, ok := s.viewer(r)
		if !ok {
			if r.Header.Get("Datastar-Request") != "" {
				_ = datastar.NewSSE(w, r).Redirect("/login")
				return
			}
			http.Redirect(w, r, "/login", http.StatusSeeOther)
			return
		}
		if admin && !v.Admin {
			http.Error(w, "Admins only", http.StatusForbidden)
			return
		}
		h(w, r, v)
	}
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

func (s *Server) loginPage(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.viewer(r); ok {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	s.render(w, "login", Viewer{}, s.passphrase != "")
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Mode     string `json:"mode"`
		Name     string `json:"name"`
		Reading  string `json:"reading"`
		Password string `json:"password"`
		Pass     string `json:"pass"`
	}
	if err := datastar.ReadSignals(r, &in); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	fail := func(msg string) {
		_ = datastar.NewSSE(w, r).PatchElements(`<p id="login-error" class="form-error">` + template.HTMLEscapeString(msg) + `</p>`)
	}
	ip := clientIP(r)
	if s.blocked(ip) {
		fail("Too many wrong tries. Try again in a few minutes.")
		return
	}
	if in.Mode == "admin" {
		if subtle.ConstantTimeCompare([]byte(in.Password), []byte(s.password)) != 1 {
			s.failed(ip)
			fail("Wrong password.")
			return
		}
		s.setSession(w, Viewer{Admin: true})
	} else {
		name := strings.TrimSpace(in.Name)
		if name == "" {
			fail("Enter your name.")
			return
		}
		if s.passphrase != "" && subtle.ConstantTimeCompare([]byte(in.Pass), []byte(s.passphrase)) != 1 {
			s.failed(ip)
			fail("Wrong passphrase.")
			return
		}
		u, err := s.store.UserByName(name)
		if err != nil {
			fail(err.Error())
			return
		}
		if r := strings.TrimSpace(in.Reading); r != "" && r != u.Reading {
			u.Reading = r
			if err := s.store.SaveUser(u); err != nil {
				fail(err.Error())
				return
			}
			s.engine.Reconfigure()
		}
		s.setSession(w, Viewer{UserID: u.ID})
		s.engine.Notify()
	}
	_ = datastar.NewSSE(w, r).Redirect("/")
}

// ---- Room ----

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

// ---- Lessons ----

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

// ---- Profiles ----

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

// ---- Settings ----

type settingsData struct {
	store.Settings
	HasToken, HasKey, HasFishKey bool
	Voices, FishVoices           [][2]string
	Models                       []string
	Signals                      string
}

// voices are Gemini's prebuilt voices with Google's one-word description.
var voices = [][2]string{
	{"Zephyr", "Bright"},
	{"Puck", "Upbeat"},
	{"Charon", "Informative"},
	{"Kore", "Firm"},
	{"Fenrir", "Excitable"},
	{"Leda", "Youthful"},
	{"Orus", "Firm"},
	{"Aoede", "Breezy"},
	{"Callirrhoe", "Easy-going"},
	{"Autonoe", "Bright"},
	{"Enceladus", "Breathy"},
	{"Iapetus", "Clear"},
	{"Umbriel", "Easy-going"},
	{"Algieba", "Smooth"},
	{"Despina", "Smooth"},
	{"Erinome", "Clear"},
	{"Algenib", "Gravelly"},
	{"Rasalgethi", "Informative"},
	{"Laomedeia", "Upbeat"},
	{"Achernar", "Soft"},
	{"Alnilam", "Firm"},
	{"Schedar", "Even"},
	{"Gacrux", "Mature"},
	{"Pulcherrima", "Forward"},
	{"Achird", "Friendly"},
	{"Zubenelgenubi", "Casual"},
	{"Vindemiatrix", "Gentle"},
	{"Sadachbia", "Lively"},
	{"Sadaltager", "Knowledgeable"},
	{"Sulafat", "Warm"},
}

// fishVoices are popular Japanese voices in Fish Audio's library.
var fishVoices = [][2]string{
	{"5161d41404314212af1254556477c17d", "元気な女性 · Cheerful, female"},
	{"46745543e52548238593a3962be77e3a", "ふうか · Energetic, female"},
	{"b2d9d8db057042688a5e318b8f405bc2", "きょうこ · Calm teacher, female"},
	{"0089dce5fefb4c6ba9b9f2f0debe1ddc", "落ち着いた女性 · Calm, female"},
	{"297a6fd278df47c3b9da9bfdf55ac89a", "さとる · Calm, male"},
	{"45c5d3723c9c42f598e4776dcfd5f02d", "落ち着いた男性 · Calm, male"},
}

// presetVoices lists Gemini 4 Live's Japanese preset voices (ja-jp-tutor-1
// and so on), tutors first. It caches the first successful answer.
var presetVoices = struct {
	sync.Mutex
	list [][2]string
}{}

func japaneseVoices(key string) [][2]string {
	presetVoices.Lock()
	defer presetVoices.Unlock()
	if presetVoices.list != nil || key == "" {
		return presetVoices.list
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://generativelanguage.googleapis.com/v1beta/voices?type=prebuilt&languageCode=ja-JP&pageSize=1000", nil)
	req.Header.Set("x-goog-api-key", key)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil
	}
	defer func() { _ = res.Body.Close() }()
	var body struct {
		Voices []struct {
			ID          string `json:"id"`
			DisplayName string `json:"display_name"`
			Accent      string `json:"accent"`
			Gender      string `json:"gender"`
		} `json:"voices"`
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(res.Body).Decode(&body) != nil {
		return nil
	}
	var tutors, rest [][2]string
	for _, v := range body.Voices {
		item := [2]string{v.ID, v.DisplayName + ", " + v.Gender + ", " + strings.TrimSuffix(v.Accent, " Japanese")}
		if strings.Contains(v.ID, "-tutor-") {
			tutors = append(tutors, item)
		} else {
			rest = append(rest, item)
		}
	}
	num := func(id string) int { n, _ := strconv.Atoi(id[strings.LastIndex(id, "-")+1:]); return n }
	sort.SliceStable(tutors, func(i, j int) bool { return num(tutors[i][0]) < num(tutors[j][0]) })
	presetVoices.list = slices.Concat(tutors, rest)
	return presetVoices.list
}

// models are the Live models the Gemini API lists for bidiGenerateContent.
var models = []string{"gemini-4-live", "gemini-3.8-live", "gemini-3.8-live-extended-thinking", "gemini-3.1-flash-live-preview", "gemini-2.5-flash-native-audio-latest"}

func (s *Server) settingsPage(w http.ResponseWriter, r *http.Request, v Viewer) {
	set, err := s.store.Settings()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	d := settingsData{
		Settings: set, HasToken: set.DiscordToken != "", HasKey: set.GeminiKey != "", HasFishKey: set.FishKey != "", FishVoices: fishVoices, Voices: append(japaneseVoices(set.GeminiKey), voices...), Models: models,
		Signals: toJSON(map[string]any{
			"discordToken": "", "geminiKey": "", "fishKey": "", "guildId": set.GuildID, "channelId": set.ChannelID,
			"model": set.Model, "voice": set.Voice, "thinking": set.Thinking, "prompt": set.Prompt,
			"turnSeconds": set.TurnSeconds, "silenceMs": set.SilenceMs, "live": set.Live, "focus": set.Focus, "topics": set.Topics,
		}),
	}
	s.render(w, "settings", v, d)
}

func (s *Server) saveSettings(w http.ResponseWriter, r *http.Request, v Viewer) {
	var in struct {
		DiscordToken string     `json:"discordToken"`
		GeminiKey    string     `json:"geminiKey"`
		FishKey      string     `json:"fishKey"`
		GuildID      string     `json:"guildId"`
		ChannelID    string     `json:"channelId"`
		Model        string     `json:"model"`
		Voice        string     `json:"voice"`
		Thinking     string     `json:"thinking"`
		Prompt       string     `json:"prompt"`
		TurnSeconds  any        `json:"turnSeconds"`
		SilenceMs    any        `json:"silenceMs"`
		Live         store.Live `json:"live"`
		Focus        string     `json:"focus"`
		Topics       string     `json:"topics"`
	}
	if err := datastar.ReadSignals(r, &in); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	sse := datastar.NewSSE(w, r)
	turn, err1 := strconv.Atoi(fmt.Sprint(in.TurnSeconds))
	silence, err2 := strconv.Atoi(fmt.Sprint(in.SilenceMs))
	if err1 != nil || err2 != nil || turn < 0 || (turn > 0 && turn < 5) || silence < 0 || (silence > 0 && silence < 300) {
		s.toast(sse, "Answer time must be 0 (no limit) or at least 5 s. Silence must be 0 (off) or at least 300 ms.", true)
		return
	}
	err := s.store.Set(map[string]string{
		"discord_token": in.DiscordToken, "gemini_key": in.GeminiKey, "fish_key": in.FishKey,
		"guild_id": in.GuildID, "channel_id": in.ChannelID,
		"model": in.Model, "voice": in.Voice, "thinking": in.Thinking, "prompt": in.Prompt,
		"turn_seconds": strconv.Itoa(turn), "silence_ms": strconv.Itoa(silence),
		"live": toJSON(in.Live), "focus": in.Focus, "topics": in.Topics,
	})
	if err != nil {
		s.toast(sse, err.Error(), true)
		return
	}
	s.engine.Reconfigure()
	_ = sse.MarshalAndPatchSignals(map[string]any{"discordToken": "", "geminiKey": "", "fishKey": ""})
	msg := "Saved"
	if s.engine.Snapshot().Status != tutor.Offline {
		msg = "Saved. Prompt, speed, and turn timing apply now. Engine, voice, model, and turn ending apply when you restart the bot."
	}
	s.toast(sse, msg, false)
}

// discordOptions fills the server and channel pickers from the Discord API.
func (s *Server) discordOptions(w http.ResponseWriter, r *http.Request, v Viewer) {
	var in struct {
		DiscordToken string `json:"discordToken"`
		GuildID      string `json:"guildId"`
		ChannelID    string `json:"channelId"`
	}
	_ = datastar.ReadSignals(r, &in) // bad input leaves the fields empty, which is handled below
	sse := datastar.NewSSE(w, r)
	token := in.DiscordToken
	if token == "" {
		set, _ := s.store.Settings()
		token = set.DiscordToken
	}
	if token == "" {
		return
	}
	guilds, err := listGuilds(token)
	if err != nil {
		s.toast(sse, "Could not list servers: "+err.Error(), true)
		return
	}
	var channels []option
	if in.GuildID != "" {
		if channels, err = listVoiceChannels(token, in.GuildID); err != nil {
			s.toast(sse, "Could not list channels: "+err.Error(), true)
		}
	}
	_ = sse.PatchElements(s.fragment("discord-pickers", map[string]any{
		"Guilds": guilds, "Channels": channels, "GuildID": in.GuildID, "ChannelID": in.ChannelID,
	}))
}

// ---- Logs ----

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

// ---- Story game ----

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
