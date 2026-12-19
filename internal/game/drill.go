package game

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/starfederation/datastar-go/datastar"
	"google.golang.org/genai"
)

// Speaking drills: one student, alone, outside the Room. The student gets a
// prompt, speaks against a timer, and at the end Hydrogen, the model the
// hybrid Sensei hears students with, hears every clip and grades it strictly.

// DrillKind is one kind of drill. Rule is the one line the setup shows for it.
type DrillKind struct{ ID, JP, Name, Rule string }

var drillKinds = []DrillKind{
	{"talk", "スピーチ", "Talk", "Talk about one topic until the time runs out."},
	{"pressure", "4・3・2", "Pressure set", "Say the same thing three times, with less time each round."},
	{"quick", "瞬間作文", "Quick response", "Say each English line in Japanese before the time runs out."},
	{"register", "敬語", "Register shift", "Say each casual sentence again in polite Japanese."},
	{"repro", "リプロダクション", "Reproduction", "Listen to Sensei once, then say the same sentences from memory."},
}

// drillLengths are the talk lengths a student can pick, in seconds.
var drillLengths = []int{30, 60, 120}

// pressureSecs are the rounds of a pressure set: the 4/3/2 drill in seconds.
var pressureSecs = []int{90, 60, 40}

const (
	drillCards = 6 // prompts in a quick response or register shift drill
	reproCards = 3 // passages in a reproduction drill
)

func drillKind(id string) (DrillKind, bool) {
	i := slices.IndexFunc(drillKinds, func(k DrillKind) bool { return k.ID == id })
	if i < 0 {
		return DrillKind{}, false
	}
	return drillKinds[i], true
}

// cardSecs is the time for one card: less as the level rises.
func cardSecs(kind string, level int) int {
	s := 12 - level/3*3/2 // 12, 11, 9, 8, 6 from N5 to N1
	if kind == "register" {
		s += 2
	}
	return s
}

// DrillItem is one prompt.
type DrillItem struct {
	Prompt  string `json:"prompt"`  // what the student sees
	Reading string `json:"reading"` // the prompt in kana, when it is Japanese
	Hint    string `json:"hint"`    // the prompt in English, or the register to use
	Model   string `json:"model"`   // a good answer, shown after grading
}

// DrillMistake is one error the grader heard.
type DrillMistake struct {
	Item int    `json:"item"`
	Kind string `json:"kind"`
	Said string `json:"said"`
	Fix  string `json:"fix"`
	Why  string `json:"why"`
}

// DrillAnswer is what the grader heard for one clip.
type DrillAnswer struct {
	Heard  string `json:"heard"`
	Better string `json:"better"`
}

// DrillGrade is the verdict on a whole drill.
type DrillGrade struct {
	Score    int            `json:"score"`
	Verdict  string         `json:"verdict"`
	Grammar  int            `json:"grammar"`
	Vocab    int            `json:"vocabulary"`
	Fluency  int            `json:"fluency"`
	Pron     int            `json:"pronunciation"`
	Task     int            `json:"task"`
	Answers  []DrillAnswer  `json:"answers"`
	Mistakes []DrillMistake `json:"mistakes"`
	Next     string         `json:"next"`
}

// drill is one student's drill.
type drill struct {
	Kind   string
	Level  int
	Length int // talk length in seconds
	Phase  string
	Items  []DrillItem
	Secs   []int // time for each clip
	Clips  [][]byte
	Audio  [][]byte  // reproduction: each passage in Sensei's voice, as WAV
	Spoke  []float64 // seconds of audio in each clip
	Grade  *DrillGrade
	Prev   int // the score before a retry, or -1
	Err    string
	gen    int
}

// item is the prompt for clip i. A pressure set repeats its one prompt.
func (d *drill) item(i int) DrillItem {
	if len(d.Items) == 0 {
		return DrillItem{}
	}
	return d.Items[min(i, len(d.Items)-1)]
}

// Drills holds every student's drill, in memory.
type Drills struct {
	mu     sync.Mutex
	ds     map[string]*drill
	subs   map[string]map[chan struct{}]struct{}
	key    func() string
	logf   func(format string, a ...any)
	prompt func(ctx context.Context, kind string, level int) ([]DrillItem, error)
	grade  func(ctx context.Context, d *drill) (*DrillGrade, error)
	// Voice speaks a text in Sensei's voice and returns a WAV file.
	Voice func(ctx context.Context, text string) ([]byte, error)
	// OnGrade gets a student's graded drill, to save its mistakes.
	OnGrade func(token string, kind string, g *DrillGrade)
}

// NewDrills uses the Gemini key the pronunciation judge uses.
func (r *Room) NewDrills() *Drills {
	g := &Drills{ds: map[string]*drill{}, subs: map[string]map[chan struct{}]struct{}{}, key: r.hearKey}
	g.logf = func(format string, a ...any) { slog.Info(fmt.Sprintf(format, a...), "component", "drill") }
	g.prompt, g.grade = g.genPrompts, g.genGrade
	return g
}

func (g *Drills) notify(token string) {
	for ch := range g.subs[token] {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

func (g *Drills) get(token string, level int) *drill {
	d := g.ds[token]
	if d == nil {
		d = &drill{Kind: "talk", Level: max(0, min(14, level)), Length: 60, Phase: "setup", Prev: -1}
		g.ds[token] = d
	}
	return d
}

// Start makes new prompts for the chosen drill.
func (g *Drills) Start(token, kind string, level, length int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	d := g.get(token, level)
	if d.Phase == "preparing" || d.Phase == "grading" {
		return
	}
	if _, ok := drillKind(kind); !ok {
		return
	}
	if g.key == nil || g.key() == "" {
		d.Err = "No Gemini key is set. The admin can add one in Settings."
		g.notify(token)
		return
	}
	d.Kind, d.Level, d.Err, d.Prev = kind, max(0, min(14, level)), "", -1
	if slices.Contains(drillLengths, length) {
		d.Length = length
	}
	d.Phase, d.Items, d.Audio, d.Clips, d.Spoke, d.Grade = "preparing", nil, nil, nil, nil, nil
	d.gen++
	gen := d.gen
	g.notify(token)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		defer cancel()
		items, err := g.prompt(ctx, kind, d.Level)
		var audio [][]byte
		what, msg := "prompts", "Could not make a prompt. Try again."
		if err == nil && kind == "repro" {
			audio, err = g.speakAll(ctx, items)
			what, msg = "voice", "Sensei's voice failed. Try again."
		}
		g.mu.Lock()
		defer g.mu.Unlock()
		if d.gen != gen || d.Phase != "preparing" {
			return
		}
		if err != nil {
			g.logf("drill %s: %v", what, err)
			d.Phase, d.Err = "setup", msg
			g.notify(token)
			return
		}
		d.Items, d.Audio, d.Secs = items, audio, drillSecs(kind, d.Level, d.Length, len(items))
		if kind == "repro" {
			for i, a := range audio {
				d.Secs[i] = reproSecs(wavSecs(a))
			}
		}
		d.Phase = "ready"
		g.notify(token)
	}()
}

func drillSecs(kind string, level, length, n int) []int {
	switch kind {
	case "talk":
		return []int{length}
	case "pressure":
		return slices.Clone(pressureSecs)
	}
	s := make([]int, n)
	for i := range s {
		s[i] = cardSecs(kind, level)
	}
	return s
}

// speakAll speaks every passage in Sensei's voice, all at once.
func (g *Drills) speakAll(ctx context.Context, items []DrillItem) ([][]byte, error) {
	if g.Voice == nil {
		return nil, errors.New("no voice")
	}
	out, errs := make([][]byte, len(items)), make([]error, len(items))
	var wg sync.WaitGroup
	for i, it := range items {
		wg.Go(func() { out[i], errs[i] = g.Voice(ctx, it.Prompt) })
	}
	wg.Wait()
	return out, errors.Join(errs...)
}

// reproSecs is the time to say a passage from memory: a learner speaks more
// slowly than Sensei, and needs a moment to start.
func reproSecs(heard float64) int { return int(heard*1.6+0.5) + 4 }

// wavSecs is the length of a 16-bit WAV, from the byte rate in its header.
func wavSecs(wav []byte) float64 {
	if len(wav) <= 44 {
		return 0
	}
	rate := int(wav[28]) | int(wav[29])<<8 | int(wav[30])<<16 | int(wav[31])<<24
	if rate == 0 {
		return 0
	}
	return float64(len(wav)-44) / float64(rate)
}

// Submit stores every answer of the drill, in order, and starts grading. The browser
// records all of them first, so no upload waits between prompts. It reports false when
// the drill is not waiting for answers or the clips do not match its rounds.
func (g *Drills) Submit(token string, wavs [][]byte) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	d := g.ds[token]
	if d == nil || d.Phase != "ready" || len(wavs) != len(d.Secs) {
		return false
	}
	spoke := make([]float64, len(wavs))
	for i, wav := range wavs {
		if len(wav) <= 44 {
			return false
		}
		spoke[i] = min(wavSecs(wav), float64(d.Secs[i]))
	}
	d.Clips, d.Spoke = wavs, spoke
	g.gradeLocked(token, d)
	g.notify(token)
	return true
}

func (g *Drills) gradeLocked(token string, d *drill) {
	d.Phase, d.Err, d.Grade = "grading", "", nil
	d.gen++
	gen := d.gen
	snap := *d
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
		defer cancel()
		gr, err := g.grade(ctx, &snap)
		g.mu.Lock()
		defer g.mu.Unlock()
		if d.gen != gen || d.Phase != "grading" {
			return
		}
		d.Phase = "result"
		if err != nil {
			g.logf("drill grade: %v", err)
			d.Err = "Could not grade your answers. Your recordings are kept, so you can try grading again."
		} else {
			d.Grade = gr
			if g.OnGrade != nil {
				go g.OnGrade(token, d.Kind, gr)
			}
		}
		g.notify(token)
	}()
}

// Regrade grades the same clips again after a failed grading.
func (g *Drills) Regrade(token string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if d := g.ds[token]; d != nil && d.Phase == "result" && d.Grade == nil && len(d.Clips) == len(d.Secs) {
		g.gradeLocked(token, d)
		g.notify(token)
	}
}

// Retry runs the same prompts again and keeps the last score to compare.
func (g *Drills) Retry(token string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	d := g.ds[token]
	if d == nil || d.Phase != "result" {
		return
	}
	if d.Grade != nil {
		d.Prev = d.Grade.Score
	}
	d.Phase, d.Clips, d.Spoke, d.Grade, d.Err = "ready", nil, nil, nil, ""
	d.gen++
	g.notify(token)
}

// Setup goes back to choosing a drill. It cancels any drill in progress.
func (g *Drills) Setup(token string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if d := g.ds[token]; d != nil {
		d.Phase, d.Clips, d.Spoke, d.Grade, d.Err = "setup", nil, nil, nil, ""
		d.gen++
		g.notify(token)
	}
}

// ---- Model calls ----

var drillItemsSchema = &genai.Schema{
	Type: genai.TypeObject,
	Properties: map[string]*genai.Schema{"items": {Type: genai.TypeArray, Items: &genai.Schema{
		Type: genai.TypeObject,
		Properties: map[string]*genai.Schema{
			"prompt": {Type: genai.TypeString}, "reading": {Type: genai.TypeString},
			"hint": {Type: genai.TypeString}, "model": {Type: genai.TypeString},
		},
		Required: []string{"prompt", "reading", "hint", "model"},
	}}},
	Required: []string{"items"},
}

var drillGradeSchema = func() *genai.Schema {
	str, num := &genai.Schema{Type: genai.TypeString}, &genai.Schema{Type: genai.TypeInteger}
	return &genai.Schema{
		Type: genai.TypeObject,
		Properties: map[string]*genai.Schema{
			"score": num, "verdict": str, "grammar": num, "vocabulary": num, "fluency": num, "pronunciation": num, "task": num, "next": str,
			"answers": {Type: genai.TypeArray, Items: &genai.Schema{
				Type: genai.TypeObject, Properties: map[string]*genai.Schema{"heard": str, "better": str}, Required: []string{"heard", "better"},
			}},
			"mistakes": {Type: genai.TypeArray, Items: &genai.Schema{
				Type:       genai.TypeObject,
				Properties: map[string]*genai.Schema{"item": num, "kind": str, "said": str, "fix": str, "why": str},
				Required:   []string{"item", "kind", "said", "fix", "why"},
			}},
		},
		Required: []string{"score", "verdict", "grammar", "vocabulary", "fluency", "pronunciation", "task", "answers", "mistakes", "next"},
	}
}()

// askGemini sends one request to Hydrogen and decodes its JSON into out. It
// tries twice, and check can reject an answer to make it try again.
func (g *Drills) askGemini(ctx context.Context, what string, parts []*genai.Part, schema *genai.Schema, level genai.ThinkingLevel, out any, check func() error) error {
	client, err := genai.NewClient(ctx, &genai.ClientConfig{APIKey: g.key(), Backend: genai.BackendGeminiAPI})
	if err != nil {
		return err
	}
	cfg := &genai.GenerateContentConfig{
		ResponseMIMEType: "application/json", ResponseSchema: schema,
		ThinkingConfig: &genai.ThinkingConfig{ThinkingLevel: level},
	}
	contents := []*genai.Content{{Role: genai.RoleUser, Parts: parts}}
	var last error
	for range 2 {
		t0 := time.Now()
		res, err := client.Models.GenerateContent(ctx, hearModel, contents, cfg)
		if err == nil {
			err = json.Unmarshal([]byte(extractJSON(res.Text())), out)
		}
		if err == nil {
			err = check()
		}
		if err == nil {
			g.logf("drill %s in %.1fs", what, time.Since(t0).Seconds())
			return nil
		}
		last = err
	}
	return last
}

func (g *Drills) genPrompts(ctx context.Context, kind string, level int) ([]DrillItem, error) {
	lv, pos := splitLv(level)
	n := drillCards
	switch kind {
	case "talk", "pressure":
		n = 1
	case "repro":
		n = reproCards
	}
	prompt, err := render("drill_prompt.txt", map[string]any{"Kind": kind, "Level": lv, "Pos": pos, "Desc": levelDesc[lv], "N": n})
	if err != nil {
		return nil, err
	}
	var out struct {
		Items []DrillItem `json:"items"`
	}
	err = g.askGemini(ctx, "prompts", []*genai.Part{genai.NewPartFromText(prompt)}, drillItemsSchema, genai.ThinkingLevelLow, &out, func() error {
		out.Items = slices.DeleteFunc(out.Items, func(it DrillItem) bool { return strings.TrimSpace(it.Prompt) == "" })
		if len(out.Items) < n {
			return fmt.Errorf("got %d prompts, want %d", len(out.Items), n)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out.Items[:n], nil
}

func (g *Drills) genGrade(ctx context.Context, d *drill) (*DrillGrade, error) {
	lv, pos := splitLv(d.Level)
	k, _ := drillKind(d.Kind)
	type clip struct {
		N          int
		Item       DrillItem
		Secs       int
		Spoke      string
		Round      int
		Repetition bool
	}
	clips := make([]clip, len(d.Clips))
	for i := range d.Clips {
		clips[i] = clip{N: i + 1, Item: d.item(i), Secs: d.Secs[i], Spoke: fmt.Sprintf("%.0f", d.Spoke[i]), Round: i + 1, Repetition: d.Kind == "pressure"}
	}
	prompt, err := render("drill_grade.txt", map[string]any{"Kind": d.Kind, "Name": k.Name, "Rule": k.Rule, "Level": lv, "Pos": pos, "Desc": levelDesc[lv], "Clips": clips})
	if err != nil {
		return nil, err
	}
	parts := []*genai.Part{genai.NewPartFromText(prompt)}
	for i, wav := range d.Clips {
		parts = append(parts, genai.NewPartFromText(fmt.Sprintf("Clip %d:", i+1)), genai.NewPartFromBytes(wav, "audio/wav"))
	}
	var gr DrillGrade
	err = g.askGemini(ctx, "grade", parts, drillGradeSchema, genai.ThinkingLevelMedium, &gr, func() error {
		if strings.TrimSpace(gr.Verdict) == "" || len(gr.Answers) != len(d.Clips) {
			return errors.New("invalid grade")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	gr.Score = max(0, min(100, gr.Score))
	for _, p := range []*int{&gr.Grammar, &gr.Vocab, &gr.Fluency, &gr.Pron, &gr.Task} {
		*p = max(0, min(10, *p))
	}
	gr.Mistakes = slices.DeleteFunc(gr.Mistakes, func(m DrillMistake) bool { return m.Fix == "" })
	for i := range gr.Mistakes {
		gr.Mistakes[i].Item = max(0, min(len(d.Clips)-1, gr.Mistakes[i].Item-1))
	}
	return &gr, nil
}

// ---- Web ----

func (g *Drills) render(token string, level int) string {
	g.mu.Lock()
	defer g.mu.Unlock()
	var b bytes.Buffer
	if err := DrillRoot(g.get(token, level)).Render(context.Background(), &b); err != nil {
		g.logf("render drill: %v", err)
	}
	return b.String()
}

// Mount adds the drill's stream and actions under /speak.
func (g *Drills) Mount(mux *http.ServeMux, who func(*http.Request) (Who, bool)) {
	mux.HandleFunc("GET /speak/stream", func(w http.ResponseWriter, req *http.Request) {
		u, ok := who(req)
		if !ok {
			http.Error(w, "sign in", http.StatusUnauthorized)
			return
		}
		sse := datastar.NewSSE(w, req)
		ch := make(chan struct{}, 1)
		g.mu.Lock()
		if g.subs[u.Token] == nil {
			g.subs[u.Token] = map[chan struct{}]struct{}{}
		}
		g.subs[u.Token][ch] = struct{}{}
		g.mu.Unlock()
		defer func() {
			g.mu.Lock()
			delete(g.subs[u.Token], ch)
			g.mu.Unlock()
		}()
		last := ""
		for {
			if v := g.render(u.Token, u.Level); v != last { //nolint:contextcheck // rendering only builds a string
				if sse.PatchElements(v) != nil {
					return
				}
				last = v
			}
			select {
			case <-req.Context().Done():
				return
			case <-ch:
			}
		}
	})
	post := func(path string, fn func(u Who, req *http.Request)) {
		mux.HandleFunc("POST /speak/"+path, func(w http.ResponseWriter, req *http.Request) {
			u, ok := who(req)
			if !ok {
				http.Error(w, "sign in", http.StatusUnauthorized)
				return
			}
			fn(u, req)
			datastar.NewSSE(w, req)
		})
	}
	post("start", func(u Who, req *http.Request) {
		var s struct {
			Kind   string `json:"_dk"`
			Level  int    `json:"_dl"`
			Length int    `json:"_dn"`
		}
		_ = datastar.ReadSignals(req, &s)           // bad input leaves an unknown kind, which Start refuses
		g.Start(u.Token, s.Kind, s.Level, s.Length) //nolint:contextcheck // the prompts outlive the request
	})
	post("retry", func(u Who, _ *http.Request) { g.Retry(u.Token) })
	post("regrade", func(u Who, _ *http.Request) { g.Regrade(u.Token) }) //nolint:contextcheck // grading outlives the request
	post("setup", func(u Who, _ *http.Request) { g.Setup(u.Token) })
	mux.HandleFunc("GET /speak/audio", func(w http.ResponseWriter, req *http.Request) {
		u, ok := who(req)
		if !ok {
			http.Error(w, "sign in", http.StatusUnauthorized)
			return
		}
		i := qint(req, "i")
		g.mu.Lock()
		var wav []byte
		if d := g.ds[u.Token]; d != nil && i >= 0 && i < len(d.Audio) {
			wav = d.Audio[i]
		}
		g.mu.Unlock()
		if wav == nil {
			http.NotFound(w, req)
			return
		}
		w.Header().Set("Content-Type", "audio/wav")
		w.Header().Set("Cache-Control", "private, no-store")
		_, _ = w.Write(wav) // the client went away
	})
	// clips takes every answer at once as WAV files in a multipart form, not Datastar signals.
	mux.HandleFunc("POST /speak/clips", func(w http.ResponseWriter, req *http.Request) {
		u, ok := who(req)
		if !ok {
			http.Error(w, "sign in", http.StatusUnauthorized)
			return
		}
		req.Body = http.MaxBytesReader(w, req.Body, maxDrillBytes)
		if err := req.ParseMultipartForm(maxDrillBytes); err != nil {
			http.Error(w, "the recordings are too long", http.StatusRequestEntityTooLarge)
			return
		}
		defer func() { _ = req.MultipartForm.RemoveAll() }()
		var wavs [][]byte
		for _, fh := range req.MultipartForm.File["clip"] {
			if fh.Size > maxClipBytes {
				http.Error(w, "a recording is too long", http.StatusRequestEntityTooLarge)
				return
			}
			f, err := fh.Open()
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			wav, err := io.ReadAll(f)
			_ = f.Close()
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			wavs = append(wavs, wav)
		}
		if !g.Submit(u.Token, wavs) { //nolint:contextcheck // grading outlives the request
			http.Error(w, "the drill is not waiting for these answers", http.StatusConflict)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
}
