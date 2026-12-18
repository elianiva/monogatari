package web

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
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

	"github.com/starfederation/datastar-go/datastar"
)

type settingsData struct {
	store.Settings
	HasToken, HasKey, HasFishKey                                bool
	HasOpenRouterKey, HasOpenCodeKey, HasSubQKey, HasProxyToken bool
	StoryModels                                                 []storyModels // the models of each provider that has a saved key
	WriterReady                                                 bool          // the story writer has a key, so it does not play the offline mock
	Voices, FishVoices                                          [][2]string
	Models                                                      []string
	Signals                                                     string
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
		Settings: set, HasToken: set.DiscordToken != "", HasKey: set.GeminiKey != "", HasFishKey: set.FishKey != "",
		WriterReady: s.story.Online(), StoryModels: pickableModels(set), HasOpenRouterKey: set.OpenRouterKey != "", HasOpenCodeKey: set.OpenCodeKey != "", HasSubQKey: set.SubQKey != "", HasProxyToken: set.ProxyToken != "",
		FishVoices: fishVoices, Voices: append(japaneseVoices(set.GeminiKey), voices...), Models: models,
		Signals: toJSON(map[string]any{
			"discordToken": "", "geminiKey": "", "fishKey": "", "guildId": set.GuildID, "channelId": set.ChannelID,
			"model": set.Model, "voice": set.Voice, "thinking": set.Thinking, "prompt": set.Prompt,
			"turnSeconds": set.TurnSeconds, "silenceMs": set.SilenceMs, "live": set.Live, "focus": set.Focus, "topics": set.Topics,
			"passphrase":    set.Passphrase,
			"openrouterKey": "", "opencodeKey": "", "subqKey": "", "proxyToken": "", "proxyUrl": set.ProxyURL, "storyModel": set.StoryModel,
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
		Passphrase   string     `json:"passphrase"`
		OpenRouter   string     `json:"openrouterKey"`
		OpenCode     string     `json:"opencodeKey"`
		SubQ         string     `json:"subqKey"`
		ProxyToken   string     `json:"proxyToken"`
		ProxyURL     string     `json:"proxyUrl"`
		StoryModel   string     `json:"storyModel"`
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
		"room_passphrase": in.Passphrase,
		"openrouter_key":  in.OpenRouter, "opencode_key": in.OpenCode, "subq_key": in.SubQ,
		"proxy_token": in.ProxyToken, "proxy_url": in.ProxyURL, "story_model": in.StoryModel,
	})
	if err != nil {
		s.toast(sse, err.Error(), true)
		return
	}
	s.engine.Reconfigure()
	if set, err := s.store.Settings(); err == nil {
		s.story.SetKeys(writerKeys(set))
		slog.Info("story writer", "llm", s.story.Writer())
	}
	_ = sse.MarshalAndPatchSignals(map[string]any{"discordToken": "", "geminiKey": "", "fishKey": "", "openrouterKey": "", "opencodeKey": "", "subqKey": "", "proxyToken": ""})
	msg := "Saved"
	if s.engine.Snapshot().Status != tutor.Offline {
		msg = "Saved. Prompt, speed, and turn timing apply now. Engine, voice, model, and turn ending apply when you restart the bot."
	}
	s.toast(sse, msg, false)
}

// writerKeys are the story writer's keys and model from the settings.
func writerKeys(set store.Settings) game.Keys {
	provider, model, _ := strings.Cut(set.StoryModel, ":")
	return game.Keys{
		OpenRouter: set.OpenRouterKey, Gemini: set.GeminiKey, OpenCode: set.OpenCodeKey,
		SubQ: set.SubQKey, Token: set.ProxyToken, BaseURL: set.ProxyURL,
		Provider: provider, Model: model,
	}
}

type storyModels struct {
	Provider, Name string
	Models         []game.StoryModel
}

// pickableModels lists the story models of each provider that has a saved key.
func pickableModels(set store.Settings) []storyModels {
	saved := map[string]bool{
		"openrouter": set.OpenRouterKey != "", "gemini": set.GeminiKey != "", "opencode-go": set.OpenCodeKey != "",
		"subq": set.SubQKey != "", "custom": set.ProxyToken != "",
	}
	var out []storyModels
	for _, p := range game.StoryModels {
		if saved[p.Provider] {
			out = append(out, storyModels{p.Provider, p.Name, p.Models})
		}
	}
	return out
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
