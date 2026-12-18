package game

import (
	"cmp"
	"context"
	"crypto/sha1" //nolint:gosec // an id for a cache file name, not a security use
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	mrand "math/rand"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

//go:embed grammar/*.json
var grammarFS embed.FS

// Grammar is one practisable grammar point. The list is fixed data, never written by a model:
// the files grammar/n5.json to grammar/n1.json, each ordered from most to least useful.
type Grammar struct {
	ID      string `json:"-"`
	Level   string `json:"-"`
	Pattern string `json:"pattern"`
	Meaning string `json:"meaning"`
	Form    string `json:"form"`
}

var (
	grammarPoints = loadGrammar()
	grammarByID   = func() map[string]*Grammar {
		m := map[string]*Grammar{}
		for i := range grammarPoints {
			m[grammarPoints[i].ID] = &grammarPoints[i]
		}
		return m
	}()
)

// loadGrammar reads the embedded files. The id comes from the pattern, not the position, so
// reordering the list never points a cached question at the wrong grammar.
func loadGrammar() []Grammar {
	var out []Grammar
	for _, lv := range levels {
		b, err := grammarFS.ReadFile("grammar/" + strings.ToLower(lv) + ".json")
		if err != nil {
			panic(err) // the files are embedded at build time
		}
		var gs []Grammar
		if err := json.Unmarshal(b, &gs); err != nil {
			panic(fmt.Sprintf("grammar/%s.json: %v", strings.ToLower(lv), err))
		}
		for _, g := range gs {
			sum := sha1.Sum([]byte(g.Pattern)) //nolint:gosec // see the import
			g.Level, g.ID = lv, strings.ToLower(lv)+"-"+hex.EncodeToString(sum[:4])
			out = append(out, g)
		}
	}
	return out
}

func grammarLevel(level string) []Grammar {
	var out []Grammar
	for _, g := range grammarPoints {
		if g.Level == level {
			out = append(out, g)
		}
	}
	return out
}

// Exercise is one question about a grammar point. A choice is a JLPT-style blank with four options.
// A write asks the player to finish a sentence in their own words, and a model checks the answer.
// Japanese text is in furigana notation, like 学校[がっこう].
type Exercise struct {
	ID          string   `json:"id,omitempty"`
	Kind        string   `json:"kind,omitempty"` // choice or write
	Sentence    string   `json:"sentence,omitempty"`
	Options     []string `json:"options,omitempty"`
	Answer      int      `json:"answer,omitempty"`
	Stem        string   `json:"stem,omitempty"`
	Task        string   `json:"task,omitempty"`
	Model       string   `json:"model,omitempty"`
	Level       string   `json:"level,omitempty"` // the vocabulary level it was written for
	English     string   `json:"english"`
	Explanation string   `json:"explanation,omitempty"`
}

// Verdict is the result of a write turn.
type Verdict struct {
	OK       bool   `json:"ok"`
	Fixed    string `json:"fixed"`
	Feedback string `json:"feedback"`
	Checked  bool   `json:"-"` // false when no model could check the answer
	Auto     bool   `json:"-"`
}

const blank = "＿＿"

var (
	blankRun = regexp.MustCompile(`＿+`)
	jaGap    = regexp.MustCompile(`([^\x00-\x7f])[ \t]+([^\x00-\x7f])`)
)

// joinJa removes spaces between two Japanese characters, which models add at lower levels.
// Spaces next to ASCII, as in "A: ...", stay.
func joinJa(s string) string {
	s = strings.ReplaceAll(s, "　", " ")
	for jaGap.MatchString(s) {
		s = jaGap.ReplaceAllString(s, "$1$2")
	}
	return s
}

// exKind says what kind of question a turn is: every third turn is open-ended.
func exKind(turn int) string {
	if turn%3 == 2 {
		return "write"
	}
	return "choice"
}

func fillBlank(sentence, opt string) string { return strings.Replace(sentence, blank, opt, 1) }

func checkNotation(s string) error {
	for _, sg := range parseNotation(s) {
		if strings.ContainsFunc(sg.T, isHan) && sg.R == "" {
			return fmt.Errorf("%q has kanji but no furigana. Write it like 学校[がっこう]", sg.T)
		}
		if sg.R != "" && !isKana(sg.R) {
			return fmt.Errorf("furigana %q must be hiragana or katakana only", sg.R)
		}
	}
	return nil
}

func exID(e *Exercise) string {
	sum := sha1.Sum([]byte(e.Kind + "|" + e.Sentence + "|" + e.Stem)) //nolint:gosec // see the import
	return hex.EncodeToString(sum[:5])
}

func checkChoice(e *Exercise) error {
	e.Kind = "choice"
	e.Sentence = blankRun.ReplaceAllString(joinJa(strings.TrimSpace(e.Sentence)), blank)
	if strings.Count(e.Sentence, blank) != 1 {
		return fmt.Errorf("the sentence needs exactly one blank, written ＿＿")
	}
	if len(e.Options) != 4 {
		return fmt.Errorf("exactly 4 options are needed")
	}
	seen := map[string]bool{}
	for i, o := range e.Options {
		o = strings.TrimSpace(o)
		e.Options[i] = o
		if o == "" || seen[o] {
			return fmt.Errorf("options must be non-empty and distinct")
		}
		if err := checkNotation(o); err != nil {
			return err
		}
		seen[o] = true
	}
	if e.Answer < 0 || e.Answer > 3 {
		return fmt.Errorf("answer must be 0 to 3")
	}
	if strings.TrimSpace(e.English) == "" || strings.TrimSpace(e.Explanation) == "" {
		return fmt.Errorf("english and explanation are required")
	}
	if err := checkNotation(e.Sentence); err != nil {
		return err
	}
	e.ID = exID(e)
	return nil
}

func checkWrite(e *Exercise) error {
	e.Kind = "write"
	e.Stem, e.Model = joinJa(e.Stem), joinJa(e.Model)
	for _, f := range []*string{&e.Stem, &e.Task, &e.Model, &e.English} {
		if *f = strings.TrimSpace(*f); *f == "" {
			return fmt.Errorf("stem, task, model and english are required")
		}
	}
	if err := checkNotation(e.Stem); err != nil {
		return err
	}
	if err := checkNotation(e.Model); err != nil {
		return err
	}
	e.ID = exID(e)
	return nil
}

// pool is the cache of checked questions for one grammar point.
type pool struct {
	Choice []*Exercise `json:"choice"`
	Write  []*Exercise `json:"write"`
}

func (p *pool) of(kind string) *[]*Exercise {
	if kind == "write" {
		return &p.Write
	}
	return &p.Choice
}

const (
	poolChoice = 16 // the pool is topped up to this many choice questions per point
	poolWrite  = 8
)

// exStore keeps the questions that were generated, in memory and in one JSON file per grammar
// point, so a point is generated once and every later game reuses it.
type exStore struct {
	dir     string
	mu      sync.Mutex
	pools   map[string]*pool
	filling map[string]bool
	logf    func(string, ...any)
}

func newExStore(dir string, logf func(string, ...any)) *exStore {
	if dir != "" {
		if err := os.MkdirAll(dir, 0o755); err != nil { //nolint:gosec // a cache of public questions
			logf("question cache disabled: %v", err)
			dir = ""
		}
	}
	return &exStore{dir: dir, pools: map[string]*pool{}, filling: map[string]bool{}, logf: logf}
}

// get returns the pool for a point. Callers hold s.mu.
func (s *exStore) get(id string) *pool {
	if p := s.pools[id]; p != nil {
		return p
	}
	p := &pool{}
	if s.dir != "" {
		if b, err := os.ReadFile(filepath.Join(s.dir, id+".json")); err == nil {
			if json.Unmarshal(b, p) != nil {
				p = &pool{}
			}
		}
	}
	s.pools[id] = p
	return p
}

// save writes the pool through a temporary file so a crash never leaves half a file. Callers hold s.mu.
func (s *exStore) save(id string) {
	if s.dir == "" {
		return
	}
	b, _ := json.Marshal(s.pools[id])
	tmp := filepath.Join(s.dir, id+".json.tmp")
	if err := os.WriteFile(tmp, b, 0o644); err != nil { //nolint:gosec // a cache of public questions
		s.logf("question cache: %v", err)
		return
	}
	if err := os.Rename(tmp, filepath.Join(s.dir, id+".json")); err != nil {
		s.logf("question cache: %v", err)
	}
}

// add stores new questions and skips any whose sentence the pool already has.
func (s *exStore) add(id, kind string, es []*Exercise) {
	s.mu.Lock()
	defer s.mu.Unlock()
	dst := s.get(id).of(kind)
	for _, e := range es {
		if !slices.ContainsFunc(*dst, func(x *Exercise) bool { return x.ID == e.ID }) {
			*dst = append(*dst, e)
		}
	}
	s.save(id)
}

func (s *exStore) list(id, kind string) []*Exercise {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(*s.get(id).of(kind))
}

// remove drops a reported question from every pool of the point.
func (s *exStore) remove(id, exID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.get(id)
	for _, kind := range []string{"choice", "write"} {
		l := p.of(kind)
		*l = slices.DeleteFunc(*l, func(x *Exercise) bool { return x.ID == exID })
	}
	s.save(id)
}

// questionsFor returns n questions of one kind for a point, in random order. It generates only
// when the pool is too small. After the game starts, a background call tops the pool up so later
// games see new questions.
func (w *writer) questionsFor(ctx context.Context, g *Grammar, level, kind string, n int) ([]*Exercise, error) {
	if w.offline() {
		return mockExercises(kind, n), nil
	}
	pid := poolID(g, level)
	have := w.cache.list(pid, kind)
	if len(have) < n {
		if err := w.fillPool(ctx, g, level, kind, n-len(have)); err != nil && len(have) == 0 {
			return nil, err
		}
		have = w.cache.list(pid, kind)
	}
	if len(have) == 0 {
		return nil, errors.New("no questions could be written")
	}
	shuffle(have)
	for len(have) < n { // a thin pool repeats questions rather than failing the game
		have = append(have, have[:min(n-len(have), len(have))]...)
	}
	return have[:n], nil
}

// topUp fills a point's pool toward its target in the background. One run per point and kind at a time.
func (w *writer) topUp(g *Grammar, level, kind string) {
	target := poolChoice
	if kind == "write" {
		target = poolWrite
	}
	pid := poolID(g, level)
	key := pid + "/" + kind
	w.cache.mu.Lock()
	if w.cache.filling[key] {
		w.cache.mu.Unlock()
		return
	}
	w.cache.filling[key] = true
	w.cache.mu.Unlock()
	go func() {
		defer func() {
			w.cache.mu.Lock()
			delete(w.cache.filling, key)
			w.cache.mu.Unlock()
		}()
		if need := target - len(w.cache.list(pid, kind)); need > 0 {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
			defer cancel()
			if err := w.fillPool(ctx, g, level, kind, need); err != nil {
				w.logf("top up %s %s: %v", g.Pattern, kind, err)
			}
		}
	}()
}

type exBatch struct {
	Items []*Exercise `json:"items"`
}

// fillPool asks the model for questions, checks each one, and stores the ones that pass.
func (w *writer) fillPool(ctx context.Context, g *Grammar, level, kind string, need int) error {
	pid := poolID(g, level)
	batch := min(max(need, 4), 8)
	var existing []string
	for _, e := range w.cache.list(pid, kind) {
		existing = append(existing, strings.TrimSpace(e.Sentence+e.Stem))
	}
	prompt, err := render("grammar_"+kind+".txt", map[string]any{
		"G": g, "N": batch, "Existing": existing, "Vocab": levelDesc[level], "VocabLevel": level,
	})
	if err != nil {
		return err
	}
	res, err := generate(ctx, w, "grammar "+kind, prompt, func(r *exBatch) error {
		var good []*Exercise
		var last error
		for _, e := range r.Items {
			if e == nil {
				continue
			}
			check := checkChoice
			if kind == "write" {
				check = checkWrite
			}
			if err := check(e); err != nil {
				last = err
				continue
			}
			good = append(good, e)
		}
		r.Items = good
		if len(good) == 0 {
			return fmt.Errorf("no usable item: %w", last)
		}
		return nil
	})
	if err != nil {
		return err
	}
	var (
		mu   sync.Mutex
		keep []*Exercise
		wg   sync.WaitGroup
	)
	for _, e := range res.Items {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if kind == "choice" {
				if err := w.verifyChoice(ctx, g, e); err != nil {
					w.logf("question rejected: %v", err)
					return
				}
			}
			mu.Lock()
			keep = append(keep, e)
			mu.Unlock()
		}()
	}
	wg.Wait()
	for _, e := range keep {
		e.Level = level
	}
	w.cache.add(pid, kind, keep)
	w.logf("grammar %s: stored %d/%d %s questions", g.Pattern, len(keep), len(res.Items), kind)
	if len(keep) == 0 {
		return errors.New("every question was rejected by the reviewer")
	}
	return nil
}

// verifyChoice asks a second call which options make a correct sentence. The question is kept only
// when exactly the marked option does. If the review itself fails, the question is kept.
func (w *writer) verifyChoice(ctx context.Context, g *Grammar, e *Exercise) error {
	if !w.judge {
		return nil
	}
	prompt, err := render("grammar_check.txt", map[string]any{"G": g, "E": e})
	if err != nil {
		return nil //nolint:nilerr // a broken review prompt must not reject a question that passed the checks
	}
	_, models := w.backend()
	txt, err := w.chatAuto(ctx, models[0], []map[string]string{{"role": "user", "content": prompt}})
	if err != nil {
		w.logf("question review skipped: %v", err)
		return nil
	}
	var v struct {
		Correct []int  `json:"correct"`
		Uses    bool   `json:"uses_grammar"`
		Note    string `json:"note"`
	}
	if json.Unmarshal([]byte(extractJSON(txt)), &v) != nil {
		return nil //nolint:nilerr // the review is advisory: if it fails, the question is kept
	}
	if len(v.Correct) != 1 || v.Correct[0] != e.Answer {
		return fmt.Errorf("%s: reviewer found correct options %v, marked %d. %s", g.Pattern, v.Correct, e.Answer, v.Note)
	}
	if !v.Uses {
		return fmt.Errorf("%s: the question does not test the grammar point. %s", g.Pattern, v.Note)
	}
	return nil
}

// judgeWrite asks a model whether the player finished the sentence correctly with the grammar point.
func (w *writer) judgeWrite(ctx context.Context, g *Grammar, e *Exercise, answer string) *Verdict {
	if w.offline() {
		return &Verdict{OK: true, Feedback: "Offline mock: your answer was not checked. Compare it with the model answer."}
	}
	unchecked := &Verdict{Feedback: "No one could check this answer. Compare it with the model answer."}
	prompt, err := render("grammar_judge.txt", map[string]any{"G": g, "E": e, "Answer": answer, "Level": cmp.Or(e.Level, g.Level)})
	if err != nil {
		return unchecked
	}
	var last error
	_, models := w.backend()
	for attempt := range 2 {
		txt, err := w.chatAuto(ctx, models[attempt%len(models)], []map[string]string{{"role": "user", "content": prompt}})
		if err != nil {
			last = err
			continue
		}
		var v Verdict
		if err := json.Unmarshal([]byte(extractJSON(txt)), &v); err != nil || strings.TrimSpace(v.Feedback) == "" {
			last = errors.New("invalid verdict")
			continue
		}
		v.Checked = true
		return &v
	}
	w.logf("write judge failed: %v", last)
	return unchecked
}

func shuffle[T any](s []T) { mrand.Shuffle(len(s), func(i, j int) { s[i], s[j] = s[j], s[i] }) }

var avatarEmojis = []string{"🦊", "🐼", "🐰", "🐱", "🐸", "🐻"}

// poolID names the cache of one point at one vocabulary level, so a beginner and an expert
// playing the same point never share questions.
func poolID(g *Grammar, level string) string { return g.ID + "@" + level }
