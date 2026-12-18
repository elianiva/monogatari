package tutor

import (
	"cmp"
	"context"
	"errors"

	"google.golang.org/genai"
)

// Say speaks text in Sensei's voice from Settings and returns it as a WAV file:
// Fish Audio when the hybrid engine uses it, otherwise Gemini TTS. A Fish
// failure falls back to Gemini, as it does in a lesson.
func (e *Engine) Say(ctx context.Context, text string) ([]byte, error) {
	s, err := e.store.Settings()
	if err != nil {
		return nil, err
	}
	var pcm []byte
	add := func(p []byte) { pcm = append(pcm, p...) }
	if s.Live.Engine == "hybrid" && s.Live.TTS == "fish" && s.FishKey != "" {
		f := &fishVoice{key: s.FishKey, voice: cmp.Or(s.Live.FishVoice, DefaultFishVoice), model: cmp.Or(s.Live.FishModel, "s3-pro")}
		if err := f.stream(ctx, text, add); err == nil && len(pcm) > 0 {
			return wavFile(pcm, ttsSampleRate), nil
		} else if err != nil {
			e.logger.Warn("fish speech failed, using Gemini TTS", "err", err)
		}
		pcm = nil
	}
	if s.GeminiKey == "" {
		return nil, errors.New("no Gemini key")
	}
	// Speech output is served on v1beta, as for the Live models.
	client, err := genai.NewClient(ctx, &genai.ClientConfig{APIKey: s.GeminiKey, Backend: genai.BackendGeminiAPI, HTTPOptions: genai.HTTPOptions{APIVersion: "v1beta"}})
	if err != nil {
		return nil, err
	}
	cfg := &genai.GenerateContentConfig{ResponseModalities: []string{"AUDIO"}, SpeechConfig: e.speechConfig(s)}
	for resp, err := range client.Models.GenerateContentStream(ctx, ttsModel, genai.Text(text), cfg) {
		if err != nil {
			return nil, err
		}
		if len(resp.Candidates) == 0 || resp.Candidates[0].Content == nil {
			continue
		}
		for _, p := range resp.Candidates[0].Content.Parts {
			if p.InlineData != nil {
				add(p.InlineData.Data)
			}
		}
	}
	if len(pcm) == 0 {
		return nil, errors.New("no audio")
	}
	return wavFile(pcm, ttsSampleRate), nil
}
