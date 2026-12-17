package game

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"google.golang.org/genai"
)

// hearModel is the model the hybrid tutor hears students with. Low thinking
// keeps it from flagging correct long vowels as wrong.
const hearModel = "gemini-4-hydrogen"

// Tip is one thing to fix in a reading.
type Tip struct {
	Part string `json:"part"`
	Note string `json:"note"`
}

// Pron is the judge's verdict on one reading aloud.
type Pron struct {
	Score   int    `json:"score"`
	Heard   string `json:"heard"`
	Summary string `json:"summary"`
	Tips    []Tip  `json:"tips"`
	Checked bool   `json:"-"` // false when no model heard the reading
}

// hearer judges a reading aloud with Gemini. key returns the Gemini key at
// call time, so a key saved in Settings applies without a restart.
type hearer struct {
	key  func() string
	logf func(format string, a ...any)
}

// kana is a line's reading: the furigana of each kanji and the kana around it.
func kana(d *LineData) string {
	var b strings.Builder
	for _, c := range d.Chunks {
		for _, s := range c {
			if s.R != "" {
				b.WriteString(s.R)
			} else {
				b.WriteString(s.T)
			}
		}
	}
	return b.String()
}

var pronSchema = &genai.Schema{
	Type: genai.TypeObject,
	Properties: map[string]*genai.Schema{
		"score":   {Type: genai.TypeInteger},
		"heard":   {Type: genai.TypeString},
		"summary": {Type: genai.TypeString},
		"tips": {Type: genai.TypeArray, Items: &genai.Schema{
			Type:       genai.TypeObject,
			Properties: map[string]*genai.Schema{"part": {Type: genai.TypeString}, "note": {Type: genai.TypeString}},
			Required:   []string{"part", "note"},
		}},
	},
	Required: []string{"score", "heard", "summary", "tips"},
}

// judge sends the clip (a WAV file) and the line to the model. It always
// returns a verdict: one with Checked false when no model could hear it.
func (h *hearer) judge(ctx context.Context, d *LineData, level, pos string, wav []byte) *Pron {
	key := ""
	if h.key != nil {
		key = h.key()
	}
	if key == "" {
		return &Pron{Summary: "No Gemini key is set, so no one checked your reading."}
	}
	unchecked := &Pron{Summary: "No one could check your reading this time."}
	prompt, err := render("hear.txt", map[string]any{
		"Level": level, "Pos": pos, "Sentence": sentence(d, identity(len(d.Chunks))), "Kana": kana(d), "English": d.English,
	})
	if err != nil {
		return unchecked
	}
	client, err := genai.NewClient(ctx, &genai.ClientConfig{APIKey: key, Backend: genai.BackendGeminiAPI})
	if err != nil {
		h.logf("reading judge: %v", err)
		return unchecked
	}
	cfg := &genai.GenerateContentConfig{
		ResponseMIMEType: "application/json",
		ResponseSchema:   pronSchema,
		ThinkingConfig:   &genai.ThinkingConfig{ThinkingLevel: genai.ThinkingLevelLow},
	}
	contents := []*genai.Content{{Role: genai.RoleUser, Parts: []*genai.Part{
		genai.NewPartFromText(prompt), genai.NewPartFromBytes(wav, "audio/wav"),
	}}}
	var last error
	for range 2 {
		t0 := time.Now()
		res, err := client.Models.GenerateContent(ctx, hearModel, contents, cfg)
		if err != nil {
			last = err
			continue
		}
		var p Pron
		if err := json.Unmarshal([]byte(extractJSON(res.Text())), &p); err != nil || strings.TrimSpace(p.Summary) == "" {
			last = errors.New("invalid verdict")
			continue
		}
		p.Score, p.Checked = max(0, min(100, p.Score)), true
		p.Tips = p.Tips[:min(3, len(p.Tips))]
		h.logf("reading judged in %.1fs: %d, heard %s", time.Since(t0).Seconds(), p.Score, p.Heard)
		return &p
	}
	h.logf("reading judge failed: %v", last)
	return unchecked
}
