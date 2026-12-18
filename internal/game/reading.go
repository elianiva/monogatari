package game

import (
	"bytes"
	"context"
	"fmt"
	"html"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/starfederation/datastar-go/datastar"
)

// Reading: the group reads a text someone pasted. The AI annotates it once
// with furigana, glosses, grammar points, and translations, and each reader
// turns that help on and off. Sentences rotate around the table: the reader
// reads one aloud on the call, and everyone follows it.

const (
	maxReadRunes = 2000 // the longest text a group can paste
	maxReadSents = 60
	readBatch    = 5 // sentences per annotation request
)

// RSentence is an annotated sentence.
type RSentence struct {
	Words   []RWord    `json:"words"`
	EN      string     `json:"en"`
	Grammar []RGrammar `json:"grammar"`
}

type RWord struct {
	Segs  []Seg  `json:"segs"`
	Gloss string `json:"gloss"`
	Level string `json:"level"`
}

type RGrammar struct {
	Pattern string `json:"pattern"`
	Level   string `json:"level"`
	Meaning string `json:"meaning"`
	Note    string `json:"note"`
	From    int    `json:"from"`
	To      int    `json:"to"`
}

// Text is the word as written.
func (w RWord) Text() string {
	var b strings.Builder
	for _, s := range w.Segs {
		b.WriteString(s.T)
	}
	return b.String()
}

func (w RWord) reading() string {
	var b strings.Builder
	for _, s := range w.Segs {
		b.WriteString(cmpOr(s.R, s.T))
	}
	return b.String()
}

func (w RWord) hasKanji() bool {
	for _, s := range w.Segs {
		if s.R != "" {
			return true
		}
	}
	return false
}

// lookable words have something to show: a reading or a meaning.
func (w RWord) lookable() bool { return w.hasKanji() || w.Gloss != "" }

func cmpOr(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

type readPlayer struct {
	Token string
	Name  string
	Level int // 0 (Low N5) to 14 (High N1)
	Left  bool
	Read  int // sentences they read aloud
	Stuck int // words they marked stuck on their turn
}

// readView is one viewer's help settings.
type readView struct {
	Furi    string // all, above (only words above my level), off
	Grammar bool
	EN      bool
	Peek    int // the word whose meaning is open, or -1
}

// Reader is the reading activity. The app has one, at the Room table.
type Reader struct {
	mu      sync.Mutex
	subs    map[chan struct{}]struct{}
	streams map[string]int
	views   map[string]*readView
	w       *writer
	genID   int
	cancel  context.CancelFunc

	// Busy says why reading cannot start now, such as a lesson at the table, or "".
	Busy func() string
	// OnFinish gets the words each reader looked up, by player token, when a text ends.
	OnFinish func(map[string][]RWord)

	Phase   string // lobby, annotating, reading, finished
	Err     string
	Source  string
	Players []*readPlayer
	Raw     []string     // the text split into sentences
	Sents   []*RSentence // annotations; nil until a sentence's batch arrives
	Cur     int          // the sentence being read
	Stuck   map[int]string
	Looks   map[int][]string // word id: tokens of everyone who looked it up
}

// NewReader returns the reading activity. It annotates with the story's writer.
func (r *Room) NewReader() *Reader {
	return &Reader{w: r.w, Phase: "lobby", subs: map[chan struct{}]struct{}{}, streams: map[string]int{}, views: map[string]*readView{}}
}

// wordID numbers a word across the text.
func wordID(sent, word int) int { return sent*1000 + word }

func (r *Reader) notify() {
	for ch := range r.subs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

// Idle reports that nobody is reading: the lobby is empty.
func (r *Reader) Idle() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.idle()
}

func (r *Reader) idle() bool { return r.Phase == "lobby" && len(r.Players) == 0 }

// Watch sends on the channel when the reading changes.
func (r *Reader) Watch() (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	r.mu.Lock()
	r.subs[ch] = struct{}{}
	r.mu.Unlock()
	return ch, func() {
		r.mu.Lock()
		delete(r.subs, ch)
		r.mu.Unlock()
	}
}

func (r *Reader) find(token string) (int, *readPlayer) {
	for i, p := range r.Players {
		if p.Token == token && !p.Left {
			return i, p
		}
	}
	return -1, nil
}

func (r *Reader) on(p *readPlayer) bool { return !p.Left && r.streams[p.Token] > 0 }

// host is the first connected reader; they choose the text and can skip and end.
func (r *Reader) host() *readPlayer {
	for _, p := range r.Players {
		if r.on(p) {
			return p
		}
	}
	return nil
}

func (r *Reader) isHost(token string) bool {
	h := r.host()
	return h != nil && h.Token == token
}

func (r *Reader) view(token string) *readView {
	v := r.views[token]
	if v == nil {
		v = &readView{Furi: "all", Grammar: true, Peek: -1}
		r.views[token] = v
	}
	return v
}

// readerOf is the player who reads sentence i: the players take turns, and
// those who left are skipped.
func (r *Reader) readerOf(i int) *readPlayer {
	var in []*readPlayer
	for _, p := range r.Players {
		if !p.Left {
			in = append(in, p)
		}
	}
	if len(in) == 0 {
		return nil
	}
	return in[i%len(in)]
}

// Join seats a player in the lobby.
func (r *Reader) Join(token, name string, level int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Phase != "lobby" {
		return
	}
	if r.Busy != nil {
		if msg := r.Busy(); msg != "" {
			r.Err = msg
			r.notify()
			return
		}
	}
	if _, p := r.find(token); p == nil {
		if len(r.Players) >= maxPlayers {
			r.Err = "The table is full"
			r.notify()
			return
		}
		r.Players = append(r.Players, &readPlayer{Token: token, Name: name, Level: max(0, min(14, level))})
	}
	r.Err = ""
	r.notify()
}

// Start takes the host's text, splits it into sentences, and annotates them.
// Reading starts as soon as the first sentences are ready.
func (r *Reader) Start(token, text string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Phase != "lobby" || !r.isHost(token) {
		return
	}
	text = strings.TrimSpace(text)
	if utf8.RuneCountInString(text) > maxReadRunes {
		text = string([]rune(text)[:maxReadRunes])
	}
	r.Source = text
	raw := splitSentences(text)
	if len(raw) == 0 {
		r.Err = "Paste a Japanese text first."
		r.notify()
		return
	}
	if len(raw) > maxReadSents {
		raw = raw[:maxReadSents]
	}
	low := 14
	for _, p := range r.Players {
		low = min(low, p.Level)
	}
	level, _ := splitLv(low)
	r.Raw, r.Sents, r.Cur, r.Err = raw, make([]*RSentence, len(raw)), 0, ""
	r.Stuck, r.Looks = map[int]string{}, map[int][]string{}
	for _, p := range r.Players {
		p.Read, p.Stuck = 0, 0
	}
	for _, v := range r.views {
		v.Peek = -1
	}
	r.Phase = "annotating"
	r.genID++
	ctx, cancel := context.WithCancel(context.Background())
	r.cancel = cancel
	go r.annotate(ctx, r.genID, raw, level)
	r.notify()
}

// annotate runs the batches, three at a time, and fills Sents as they arrive.
func (r *Reader) annotate(ctx context.Context, gen int, raw []string, level string) {
	sem := make(chan struct{}, 3)
	var wg sync.WaitGroup
	for from := 0; from < len(raw); from += readBatch {
		to := min(from+readBatch, len(raw))
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			sents, err := r.w.annotate(ctx, raw[from:to], level)
			r.mu.Lock()
			defer r.mu.Unlock()
			if gen != r.genID {
				return
			}
			if err != nil {
				r.w.logf("annotate %d-%d: %v", from, to-1, err)
				r.toLobby("The text could not be annotated. Try again, or try a shorter text.")
				r.notify()
				return
			}
			copy(r.Sents[from:to], sents)
			if r.Phase == "annotating" && r.Sents[0] != nil {
				r.Phase = "reading"
			}
			r.notify()
		}()
	}
	wg.Wait()
}

// toLobby stops annotating and keeps the connected players for the next text.
func (r *Reader) toLobby(msg string) {
	r.genID++
	if r.cancel != nil {
		r.cancel()
		r.cancel = nil
	}
	r.Phase, r.Err, r.Raw, r.Sents = "lobby", msg, nil, nil
	r.Players = slices.DeleteFunc(r.Players, func(p *readPlayer) bool { return !r.on(p) })
}

// Done ends the current sentence: its reader finished it, or the host skips it.
func (r *Reader) Done(token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Phase != "reading" || r.Cur >= len(r.Sents) || r.Sents[r.Cur] == nil {
		return
	}
	p := r.readerOf(r.Cur)
	if p == nil || (p.Token != token && !r.isHost(token)) {
		return
	}
	if p.Token == token {
		p.Read++
	}
	r.Cur++
	r.Stuck = map[int]string{}
	if r.Cur >= len(r.Sents) {
		r.finish()
	}
	r.notify()
}

// End stops the reading for everyone and shows the recap.
func (r *Reader) End(token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.isHost(token) {
		return
	}
	switch r.Phase {
	case "annotating":
		r.toLobby("")
	case "reading":
		r.finish()
	}
	r.notify()
}

func (r *Reader) finish() {
	r.genID++
	if r.cancel != nil {
		r.cancel()
		r.cancel = nil
	}
	r.Phase = "finished"
	if r.OnFinish == nil {
		return
	}
	byTok := map[string][]RWord{}
	for _, id := range r.lookedIDs() {
		w := r.word(id)
		for _, t := range r.Looks[id] {
			byTok[t] = append(byTok[t], w)
		}
	}
	go r.OnFinish(byTok)
}

// Tap opens or closes a word's meaning for the viewer, and counts the lookup.
// On their own turn a reader's first tap marks the word stuck for the whole
// table instead, so the others can help before anyone looks it up.
func (r *Reader) Tap(token string, id int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Phase != "reading" {
		return
	}
	si, wi := id/1000, id%1000
	if si >= len(r.Sents) || r.Sents[si] == nil || wi >= len(r.Sents[si].Words) || !r.Sents[si].Words[wi].lookable() {
		return
	}
	v := r.view(token)
	if v.Peek == id {
		v.Peek = -1
		r.notify()
		return
	}
	if p := r.readerOf(r.Cur); si == r.Cur && p != nil && p.Token == token {
		if _, ok := r.Stuck[id]; !ok {
			r.Stuck[id] = p.Name
			p.Stuck++
			r.notify()
			return
		}
	}
	v.Peek = id
	if _, p := r.find(token); p != nil && !slices.Contains(r.Looks[id], token) {
		r.Looks[id] = append(r.Looks[id], token)
	}
	r.notify()
}

// SetView changes one of the viewer's help settings.
func (r *Reader) SetView(token, key, val string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	v := r.view(token)
	switch key {
	case "furi":
		if val == "all" || val == "above" || val == "off" {
			v.Furi = val
		}
	case "grammar":
		v.Grammar = val == "1"
	case "en":
		v.EN = val == "1"
	}
	r.notify()
}

// Leave takes the player out. During a reading their turns pass to the others.
func (r *Reader) Leave(token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	i, p := r.find(token)
	if p == nil {
		return
	}
	if r.Phase == "lobby" {
		r.Players = slices.Delete(r.Players, i, i+1)
	} else {
		p.Left = true
		r.emptyCheck()
	}
	r.notify()
}

// Close ends a finished reading for everyone and frees the table.
func (r *Reader) Close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Phase != "finished" {
		return
	}
	r.toLobby("")
	r.Players, r.Source = nil, ""
	r.notify()
}

// Again starts a new text with the same readers.
func (r *Reader) Again() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Phase != "finished" {
		return
	}
	r.toLobby("")
	r.Source = ""
	r.notify()
}

// emptyCheck frees the table when every reader has gone.
func (r *Reader) emptyCheck() {
	for _, p := range r.Players {
		if r.on(p) {
			return
		}
	}
	r.toLobby("")
	r.Players, r.Source = nil, ""
}

func (r *Reader) connect(token string, ch chan struct{}) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.subs[ch] = struct{}{}
	r.streams[token]++
	r.notify()
}

func (r *Reader) disconnect(token string, ch chan struct{}) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.subs, ch)
	if r.streams[token]--; r.streams[token] <= 0 {
		delete(r.streams, token)
		if _, p := r.find(token); p != nil {
			time.AfterFunc(grace, func() {
				r.mu.Lock()
				defer r.mu.Unlock()
				if _, p := r.find(token); p != nil && !r.on(p) {
					if r.Phase == "lobby" {
						r.Players = slices.DeleteFunc(r.Players, func(q *readPlayer) bool { return q == p })
					} else {
						r.emptyCheck()
					}
					r.notify()
				}
			})
		}
	}
	r.notify()
}

func (r *Reader) word(id int) RWord { return r.Sents[id/1000].Words[id%1000] }

// lookedIDs lists the looked-up words, most looked up first.
func (r *Reader) lookedIDs() []int {
	var ids []int
	for id := range r.Looks {
		if r.Sents[id/1000] != nil {
			ids = append(ids, id)
		}
	}
	slices.SortFunc(ids, func(a, b int) int {
		if d := len(r.Looks[b]) - len(r.Looks[a]); d != 0 {
			return d
		}
		return a - b
	})
	return ids
}

// splitSentences cuts a text after 。！？!? and line breaks, keeping closing
// brackets with their sentence.
func splitSentences(text string) []string {
	var out []string
	var b strings.Builder
	flush := func() {
		if s := strings.TrimSpace(b.String()); s != "" {
			out = append(out, s)
		}
		b.Reset()
	}
	rs := []rune(text)
	for i := 0; i < len(rs); i++ {
		c := rs[i]
		if c == '\n' || c == '\r' {
			flush()
			continue
		}
		b.WriteRune(c)
		if strings.ContainsRune("。！？!?", c) {
			for i+1 < len(rs) && strings.ContainsRune("」』）)】〉》\"'", rs[i+1]) {
				i++
				b.WriteRune(rs[i])
			}
			flush()
		}
	}
	flush()
	return out
}

func squash(s string) string {
	return strings.Map(func(c rune) rune {
		if unicode.IsSpace(c) {
			return -1
		}
		return c
	}, s)
}

// checkAnnotation makes sure the model kept the text and gave usable help.
func checkAnnotation(a []*RSentence, raw []string) error {
	if len(a) != len(raw) {
		return fmt.Errorf("%d sentences, but the text has %d. Return one entry per numbered sentence", len(a), len(raw))
	}
	for i, s := range a {
		if s == nil || len(s.Words) == 0 {
			return fmt.Errorf("sentence %d has no words", i)
		}
		var b strings.Builder
		for _, w := range s.Words {
			b.WriteString(w.Text())
			for _, sg := range w.Segs {
				if sg.R == "" && strings.IndexFunc(sg.T, isHan) >= 0 {
					return fmt.Errorf("sentence %d: %q has kanji without a reading", i, sg.T)
				}
			}
			if w.Level != "" && !slices.Contains(levels, w.Level) {
				return fmt.Errorf("sentence %d: level %q is not N5 to N1", i, w.Level)
			}
		}
		if got, want := squash(b.String()), squash(raw[i]); got != want {
			return fmt.Errorf("sentence %d: the words give %q, but the sentence is %q. Keep every character", i, got, want)
		}
		s.Grammar = slices.DeleteFunc(s.Grammar, func(g RGrammar) bool {
			return g.Pattern == "" || g.From < 0 || g.To < g.From || g.To >= len(s.Words)
		})
	}
	return nil
}

func (w *writer) annotate(ctx context.Context, raw []string, level string) ([]*RSentence, error) {
	if w.offline() {
		time.Sleep(600 * time.Millisecond)
		return mockAnnotation(raw), nil
	}
	prompt, err := render("annotate.txt", map[string]any{"Sentences": raw, "Level": level})
	if err != nil {
		return nil, err
	}
	out, err := generate(ctx, w, "annotate", prompt, func(a *struct {
		Sentences []*RSentence `json:"sentences"`
	},
	) error {
		return checkAnnotation(a.Sentences, raw)
	})
	if err != nil {
		return nil, err
	}
	return out.Sentences, nil
}

// mockAnnotation splits each sentence into runs of one script, for offline play.
func mockAnnotation(raw []string) []*RSentence {
	var out []*RSentence
	for _, s := range raw {
		sent := &RSentence{EN: "(offline: no translation)"}
		kind := func(c rune) int {
			switch {
			case isHan(c):
				return 0
			case unicode.Is(unicode.Hiragana, c):
				return 1
			case unicode.IsPunct(c) || unicode.IsSymbol(c):
				return 3
			}
			return 2
		}
		rs := []rune(s)
		for i := 0; i < len(rs); {
			j := i + 1
			for j < len(rs) && kind(rs[j]) == kind(rs[i]) {
				j++
			}
			t := string(rs[i:j])
			w := RWord{Segs: []Seg{{T: t}}}
			if kind(rs[i]) == 0 {
				w.Segs[0].R, w.Gloss, w.Level = strings.Repeat("か", j-i), "(offline)", "N4"
			}
			sent.Words = append(sent.Words, w)
			i = j
		}
		if len(sent.Words) > 1 {
			sent.Grammar = []RGrammar{{Pattern: "〜です", Level: "N5", Meaning: "polite ending", Note: "Offline sample.", From: 0, To: 1}}
		}
		out = append(out, sent)
	}
	return out
}

// RV is what a reading render knows about the viewer. Me is nil for someone who has not joined.
type RV struct {
	R     *Reader
	Me    *readPlayer
	Token string
	V     *readView
}

func (v RV) isHost() bool { return v.Me != nil && v.R.host() == v.Me }

// myLevel is the viewer's JLPT level for "furigana above my level": N5 for watchers.
func (v RV) myLevel() string {
	if v.Me == nil {
		return "N5"
	}
	l, _ := splitLv(v.Me.Level)
	return l
}

// showFuri decides whether a word's furigana shows for this viewer.
func (v RV) showFuri(w RWord) bool {
	switch v.V.Furi {
	case "off":
		return false
	case "above":
		return w.Level == "" || slices.Index(levels, w.Level) > slices.Index(levels, v.myLevel())
	}
	return true
}

// grammarClass colors a word under the first grammar point that covers it.
func grammarClass(v RV, s *RSentence, j int) string {
	if !v.V.Grammar {
		return ""
	}
	for k, g := range s.Grammar {
		if g.From <= j && j <= g.To {
			return fmt.Sprintf("g%d", k%3)
		}
	}
	return ""
}

func flip(on bool) string {
	if on {
		return "0"
	}
	return "1"
}

func plural(n int, word string) string {
	if n == 1 {
		return "1 " + word
	}
	return fmt.Sprintf("%d %ss", n, word)
}

// lookCount is how many words a player looked up.
func (r *Reader) lookCount(token string) int {
	n := 0
	for _, ts := range r.Looks {
		if slices.Contains(ts, token) {
			n++
		}
	}
	return n
}

// grammarAll lists the text's grammar points once each, in reading order.
func (r *Reader) grammarAll() []RGrammar {
	var out []RGrammar
	seen := map[string]bool{}
	for _, s := range r.Sents {
		if s == nil {
			continue
		}
		for _, g := range s.Grammar {
			if !seen[g.Pattern] {
				seen[g.Pattern] = true
				out = append(out, g)
			}
		}
	}
	return out
}

// sentenceHTML builds a sentence's words with explicit escaping, as segsHTML
// does, so no whitespace lands between them: Japanese has no spaces. Words with
// help to show are spans with a button role, not buttons, because a line can
// break only between buttons, so 。 could start a line.
func (v RV) sentenceHTML(i int, s *RSentence) string {
	var b strings.Builder
	for j, w := range s.Words {
		id := wordID(i, j)
		cls := "rw"
		if g := grammarClass(v, s, j); g != "" {
			cls += " " + g
		}
		if i == v.R.Cur && v.R.Stuck[id] != "" {
			cls += " st"
		}
		if len(v.R.Looks[id]) > 0 {
			cls += " lk"
		}
		if v.V.Peek == id {
			cls += " pk"
		}
		text := html.EscapeString(w.Text())
		if w.hasKanji() && v.showFuri(w) {
			text = segsHTML(w.Segs)
		}
		if w.lookable() {
			tap := fmt.Sprintf("@post('/read/tap?id=%d')", id)
			fmt.Fprintf(&b, `<span class="%s" role="button" tabindex="0" data-on:click="%s" data-on:keydown="(evt.key == 'Enter' || evt.key == ' ') &amp;&amp; (evt.preventDefault(), %s)">%s</span>`, cls, tap, tap, text)
		} else {
			fmt.Fprintf(&b, `<span class="%s">%s</span>`, cls, text)
		}
	}
	return b.String()
}

func (r *Reader) render(token string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, me := r.find(token)
	var b bytes.Buffer
	if err := ReadRoot(RV{R: r, Me: me, Token: token, V: r.view(token)}).Render(context.Background(), &b); err != nil {
		r.w.logf("render reading: %v", err)
	}
	return b.String()
}

// Mount adds the reading's stream and actions under /read.
func (r *Reader) Mount(mux *http.ServeMux, who func(*http.Request) (Who, bool)) {
	mux.HandleFunc("GET /read/stream", func(w http.ResponseWriter, req *http.Request) {
		u, ok := who(req)
		if !ok {
			http.Error(w, "sign in", http.StatusUnauthorized)
			return
		}
		sse := datastar.NewSSE(w, req, datastar.WithCompression(datastar.WithBrotli(datastar.WithBrotliLevel(4)), datastar.WithGzip()))
		ch := make(chan struct{}, 1)
		r.connect(u.Token, ch)
		defer r.disconnect(u.Token, ch)
		tick := time.NewTicker(20 * time.Second)
		defer tick.Stop()
		last := ""
		send := func(force bool) bool { //nolint:contextcheck // rendering only builds a string
			v := r.render(u.Token)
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
			case <-req.Context().Done():
				return
			case <-ch:
				if !send(false) {
					return
				}
			case <-tick.C:
				if !send(true) {
					return
				}
			}
		}
	})
	post := func(path string, fn func(u Who, req *http.Request)) {
		mux.HandleFunc("POST /read/"+path, func(w http.ResponseWriter, req *http.Request) {
			u, ok := who(req)
			if !ok {
				http.Error(w, "sign in", http.StatusUnauthorized)
				return
			}
			fn(u, req)
			datastar.NewSSE(w, req)
		})
	}
	post("join", func(u Who, _ *http.Request) { r.Join(u.Token, u.Name, max(u.Level, 0)) })
	post("start", func(u Who, req *http.Request) {
		var s struct {
			Text string `json:"_rtext"`
		}
		_ = datastar.ReadSignals(req, &s) // bad input leaves the text empty, which Start refuses
		r.Start(u.Token, s.Text)          //nolint:contextcheck // annotation outlives the request
	})
	post("done", func(u Who, _ *http.Request) { r.Done(u.Token) })
	post("tap", func(u Who, req *http.Request) { r.Tap(u.Token, qint(req, "id")) })
	post("view", func(u Who, req *http.Request) {
		r.SetView(u.Token, req.URL.Query().Get("k"), req.URL.Query().Get("v"))
	})
	post("leave", func(u Who, _ *http.Request) { r.Leave(u.Token) })
	post("end", func(u Who, _ *http.Request) { r.End(u.Token) })
	post("close", func(Who, *http.Request) { r.Close() })
	post("again", func(Who, *http.Request) { r.Again() })
}
