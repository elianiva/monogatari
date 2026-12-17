package tutor

import (
	"fmt"
	"sync"

	"google.golang.org/genai"
)

// usage adds up the token counts Gemini reports and estimates the bill.
type usage struct {
	mu    sync.Mutex
	usd   float64
	turns int
}

// price is a paid-tier rate card in USD per million tokens. Thinking tokens
// bill at the text output rate.
type price struct {
	in, out map[genai.MediaModality]float64
	cached  float64 // rate for cached prompt tokens; 0 when not billed apart
}

func flat(usd float64) map[genai.MediaModality]float64 {
	return map[genai.MediaModality]float64{genai.MediaModalityText: usd, genai.MediaModalityAudio: usd, genai.MediaModalityImage: usd, genai.MediaModalityVideo: usd}
}

// prices, from Google's pricing page in December 2026. Flash-Lite TTS uses
// the rates that start January 1, 2027 (twice December's).
var prices = map[string]price{
	"live": {
		in:  map[genai.MediaModality]float64{genai.MediaModalityText: 0.75, genai.MediaModalityAudio: 3, genai.MediaModalityImage: 1, genai.MediaModalityVideo: 1},
		out: map[genai.MediaModality]float64{genai.MediaModalityText: 4.5, genai.MediaModalityAudio: 12},
	},
	hybridModel: {in: flat(1.5), out: flat(7.5), cached: 0.075},
	ttsModel: {
		in:  map[genai.MediaModality]float64{genai.MediaModalityText: 1},
		out: map[genai.MediaModality]float64{genai.MediaModalityAudio: 12},
	},
	// Fish bills UTF-8 bytes, which fishUsage reports as text tokens.
	"s3-pro":      {in: map[genai.MediaModality]float64{genai.MediaModalityText: 15}},
	"s3-pro-free": {},
}

func (u *usage) add(m *genai.UsageMetadata, p price) float64 {
	sum := func(details []*genai.ModalityTokenCount, rates map[genai.MediaModality]float64) float64 {
		var c float64
		for _, d := range details {
			c += float64(d.TokenCount) * rates[d.Modality]
		}
		return c
	}
	c := sum(m.PromptTokensDetails, p.in) + sum(m.ToolUsePromptTokensDetails, p.in) +
		sum(m.ResponseTokensDetails, p.out) +
		float64(m.ThoughtsTokenCount)*p.out[genai.MediaModalityText]
	if p.cached > 0 {
		for _, d := range m.CacheTokensDetails {
			c -= float64(d.TokenCount) * (p.in[d.Modality] - p.cached)
		}
	}
	c /= 1e6
	u.mu.Lock()
	defer u.mu.Unlock()
	u.usd += c
	u.turns++
	return c
}

func (e *Engine) logUsage(used *usage, model string, u *genai.UsageMetadata) {
	if u == nil {
		return
	}
	cost := used.add(u, prices[model])
	e.mu.Lock()
	e.botUSD += cost
	if e.lesson || e.wrapping {
		e.lessonUSD += cost
	}
	e.mu.Unlock()
	go e.Notify()
	used.mu.Lock()
	total, turns := used.usd, used.turns
	used.mu.Unlock()
	e.logger.Info("gemini usage", "model", model, "prompt_tokens", u.PromptTokenCount, "cached_tokens", u.CachedContentTokenCount,
		"response_tokens", u.ResponseTokenCount, "thinking_tokens", u.ThoughtsTokenCount,
		"turn_usd", fmt.Sprintf("%.4f", cost), "session_usd", fmt.Sprintf("%.4f", total), "calls", turns)
}
