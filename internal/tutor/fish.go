package tutor

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"

	"google.golang.org/genai"
)

// DefaultFishVoice is 元気な女性, the most used Japanese voice in Fish
// Audio's library.
const DefaultFishVoice = "5161d41404314212af1254556477c17d"

// fishVoice speaks with Fish Audio S3 Pro. The HTTP response streams PCM, so
// audio starts in about 0.4 s.
type fishVoice struct {
	key, voice string
	model      string // s3-pro, or s3-pro-free ($0 under fair use)
}

// stream speaks text and calls play with each piece of 24 kHz 16-bit mono PCM.
func (f *fishVoice) stream(ctx context.Context, text string, play func([]byte)) error {
	body, _ := json.Marshal(map[string]any{
		"text": text, "reference_id": f.voice, "format": "pcm", "sample_rate": ttsSampleRate, "latency": "balanced",
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://api.fish.audio/v1/tts", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+f.key)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("model", f.model)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(res.Body, 500))
		return fmt.Errorf("fish: %d: %s", res.StatusCode, bytes.TrimSpace(msg))
	}
	buf := make([]byte, 8192)
	var odd []byte // a sample split across two reads
	for {
		n, err := res.Body.Read(buf)
		if n > 0 {
			pcm := slices.Concat(odd, buf[:n])
			odd = nil
			if len(pcm)%2 == 1 {
				odd = []byte{pcm[len(pcm)-1]}
				pcm = pcm[:len(pcm)-1]
			}
			if len(pcm) > 0 {
				play(pcm)
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

// fishUsage reports the UTF-8 bytes Fish bills as prompt tokens.
func fishUsage(text string) *genai.UsageMetadata {
	n := int32(len(text))
	return &genai.UsageMetadata{
		PromptTokenCount:    n,
		PromptTokensDetails: []*genai.ModalityTokenCount{{Modality: genai.MediaModalityText, TokenCount: n}},
	}
}
