// Package tutor runs the Discord voice connection, the Gemini Live session,
// and the drill turns between them.
package tutor

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"math/rand/v2"
	"monogatari/internal/store"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/disgoorg/disgo"
	"github.com/disgoorg/disgo/bot"
	"github.com/disgoorg/disgo/cache"
	"github.com/disgoorg/disgo/discord"
	"github.com/disgoorg/disgo/events"
	"github.com/disgoorg/disgo/gateway"
	"github.com/disgoorg/disgo/voice"
	"github.com/disgoorg/godave/golibdave"
	"github.com/disgoorg/snowflake/v2"
	"google.golang.org/genai"
	"gopkg.in/hraban/opus.v2"
)

const (
	speechRMS      = 350.0                   // frames above this level count as speech
	prefixFrames   = 15                      // 300 ms of audio kept from before speech starts
	batchFrames    = 5                       // send audio to Gemini in 100 ms chunks
	speakingGlow   = 300 * time.Millisecond  // how long a participant shows as speaking
	resumeWindow   = 2500 * time.Millisecond // a student who keeps talking this soon after their turn ended gets it back
	resumeFrames   = 5                       // 100 ms of steady speech, so a cough or echo does not reopen a turn
	transcriptMax  = 80
	geminiRate     = 16000                   // Gemini's input sample rate
	defaultPauseMs = 2000                    // pause that ends an answer when the setting is 0
	stallWait      = 1500 * time.Millisecond // Gemini quiet this long after a tool call: send the held result
	maxTries       = 5                       // answers one student may give before Sensei may move on without a correct sentence
	minTopicTurns  = 3                       // turns a topic lasts at least, so a small group does not change topics every minute

	// Context compression defaults. Every turn re-bills the whole context, so
	// a capped window caps the cost per turn; Sensei forgets the oldest talk.
	defaultCompressTrigger = 25000
	defaultCompressTarget  = 8000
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

type Status string

const (
	Offline    Status = "offline"
	Connecting Status = "connecting"
	Live       Status = "live"
)

// Participant is one person in the voice channel.
type Participant struct {
	UserID   snowflake.ID
	Name     string
	Username string
	Reading  string // how to say the name, from the profile
	Avatar   string
	Level    string
	Profile  int64 // 0 when no profile matches
	Speaking bool
	HasTurn  bool
	OnDeck   bool // announced as next
	Out      bool // sitting out: not in the rotation, mic never forwarded
}

// Turn is the drill turn on screen.
type Turn struct {
	ID       int
	UserID   snowflake.ID
	Name     string
	Phase    string    // "prompt": the tutor is asking; "answer": waiting for the student
	Open     bool      // the student's mic is forwarded to Gemini
	FollowUp bool      // the floor stayed with the last student because the tutor gave no turn
	Speaking bool      // the student's answer is being forwarded
	Deadline time.Time // zero when there is no answer time limit
}

type Line struct {
	Who  string
	Text string
	Done bool
}

// Snapshot is what the dashboard renders.
type Snapshot struct {
	Status        Status
	Error         string
	Lesson        bool // a lesson is running
	Paused        bool
	LessonUSD     float64
	BotUSD        float64
	Wrapping      bool // Sensei is giving the closing recap
	Channel       string
	Topic         string
	TutorSpeaking bool
	Participants  []Participant
	Turn          *Turn
	Transcript    []Line
}

type turnState struct {
	Turn
	profile   int64
	done      bool // the student ended it with the Done button
	started   bool
	startedAt time.Time
	lastVoice time.Time
	pending   [][]int16 // 20 ms mono 16 kHz frames
	lastFed   time.Time // last audio sent to Gemini, so tick can fill Discord's silent gaps
	answered  bool      // Gemini's voice detection ended the answer and Sensei is replying
}

// turnUndo is the state before a turn change, kept until Sensei's reply ends.
type turnUndo struct {
	rot        *rotation
	topicHeard map[snowflake.ID]bool
	topicTurns int
	topic      string
	topicsUsed []string
	tries      int
	prev       *floor
}

// floor is the last student who answered. When the tutor finishes talking
// without giving a turn, the floor returns to them so the call never goes deaf.
type floor struct {
	UserID  snowflake.ID
	Name    string
	Profile int64
	Turn    int // the turn number it came from
}

type Engine struct {
	store  *store.Store
	logs   *LogBuffer
	logger *slog.Logger

	hubMu sync.Mutex
	subs  map[chan struct{}]struct{}

	mu         sync.Mutex
	status     Status
	err        string
	cancel     context.CancelFunc
	done       chan struct{}
	client     *bot.Client
	guildID    snowflake.ID
	channelID  snowflake.ID
	channel    string
	player     *player
	lastFloor  *floor
	prev       *floor // the student whose turn ended last, for recording results
	ended      *floor // the last answer that ended on silence, which the student may resume
	endedAt    time.Time
	loudRun    map[snowflake.ID]int // consecutive loud frames per user
	conn       voice.Conn
	decoders   map[snowflake.ID]*opus.Decoder
	heard      map[snowflake.ID]time.Time
	members    map[snowflake.ID]discord.Member
	rot        *rotation
	topic      string                // the group's shared conversation topic
	planned    string                // the next round's topic, once Sensei has been told it
	topicHeard map[snowflake.ID]bool // students who had a turn on the topic
	topicTurns int                   // turns given on the topic
	topicsUsed []string              // topics set this lesson
	tries      int                   // answers the floor student gave since their turn was given
	turn       *turnState
	autoVAD    bool                  // this Gemini session ends answers with its own voice detection
	hybrid     bool                  // the hybrid engine (text model + TTS) runs instead of Live
	lesson     bool                  // a lesson is running: turns are given and mics open
	wrapping   bool                  // the closing recap is playing; the lesson ends when it does
	fresh      bool                  // the next model session starts without the old one's history
	sittingOut map[snowflake.ID]bool // students the admin or they themselves took out of the lesson
	paused     bool                  // the lesson is on a break: no turns, no mics, Sensei muted
	lessonAt   time.Time
	lessonUSD  float64                              // model and speech cost of the running lesson
	botUSD     float64                              // cost since the bot joined the call
	lessonWho  map[snowflake.ID]store.LessonStudent // students who played in the lesson
	replying   bool                                 // Gemini is sending a reply that has not completed or been interrupted
	stale      bool                                 // a student took the turn back mid-reply; drop that reply until Gemini stops it
	// Tool results wait until Sensei's reply ends: if the reply never asked the
	// picked student, the results go back with a prompt to speak.
	pendingResp []*genai.FunctionResponse
	replyText   string    // what Sensei said in the current reply
	askNames    []string  // forms of the picked student's name to look for in replyText
	respGen     int       // counts flushes, so a stale stall timer does nothing
	lastModelAt time.Time // last audio or text from Gemini
	awaitSpeak  int       // empty reply ends to skip after a stall flush asked Sensei to speak
	undo        *turnUndo // state before the latest turn change
	turnSeq     int
	transcript  []Line

	sendMu  sync.Mutex
	session liveSession
}

func New(st *store.Store) *Engine {
	logs := NewLogBuffer(400)
	return &Engine{
		store:  st,
		logs:   logs,
		logger: slog.New(slog.NewTextHandler(io.MultiWriter(os.Stderr, logs), &slog.HandlerOptions{Level: logLevel()})),
		subs:   map[chan struct{}]struct{}{},
		status: Offline,

		sittingOut: map[snowflake.ID]bool{},
	}
}

func (e *Engine) Logs() *LogBuffer { return e.logs }

// Logger writes to stderr and to the dashboard's log view.
func (e *Engine) Logger() *slog.Logger { return e.logger }

// Subscribe returns a channel that receives a signal after each change.
func (e *Engine) Subscribe() (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	e.hubMu.Lock()
	e.subs[ch] = struct{}{}
	e.hubMu.Unlock()
	return ch, func() {
		e.hubMu.Lock()
		delete(e.subs, ch)
		e.hubMu.Unlock()
	}
}

// Notify wakes every subscriber.
func (e *Engine) Notify() {
	e.hubMu.Lock()
	defer e.hubMu.Unlock()
	for ch := range e.subs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

func (e *Engine) setStatus(s Status, err string) {
	e.mu.Lock()
	e.status, e.err = s, err
	e.mu.Unlock()
	if err != "" {
		e.logger.Error(err)
	}
	e.Notify()
}

// Start connects the bot to the configured voice channel and opens Gemini.
func (e *Engine) Start() error {
	s, err := e.store.Settings()
	if err != nil {
		return err
	}
	switch {
	case s.DiscordToken == "":
		return errors.New("Add a Discord bot token in Settings.")
	case s.GeminiKey == "":
		return errors.New("Add a Gemini API key in Settings.")
	case s.GuildID == "" || s.ChannelID == "":
		return errors.New("Pick a server and a voice channel in Settings.")
	}
	guildID, err1 := snowflake.Parse(s.GuildID)
	channelID, err2 := snowflake.Parse(s.ChannelID)
	if err1 != nil || err2 != nil {
		return errors.New("The server or channel ID is not valid.")
	}

	e.mu.Lock()
	if e.status != Offline {
		e.mu.Unlock()
		return errors.New("The bot is already running.")
	}
	ctx, cancel := context.WithCancel(context.Background())
	e.status, e.err = Connecting, ""
	e.cancel, e.done = cancel, make(chan struct{})
	e.guildID, e.channelID = guildID, channelID
	e.decoders = map[snowflake.ID]*opus.Decoder{}
	e.heard = map[snowflake.ID]time.Time{}
	e.members = map[snowflake.ID]discord.Member{}
	e.loudRun = map[snowflake.ID]int{}
	e.resetLessonLocked()
	e.lesson, e.wrapping, e.fresh, e.paused = false, false, false, false
	e.transcript, e.botUSD, e.lessonUSD = nil, 0, 0
	e.sittingOut = map[snowflake.ID]bool{}
	done := e.done
	e.mu.Unlock()
	e.Notify()

	go func() {
		defer close(done)
		err := e.run(ctx, s)
		e.shutdown() //nolint:contextcheck // shutdown runs after ctx is cancelled, so it cannot use it
		if err != nil && ctx.Err() == nil {
			e.setStatus(Offline, err.Error())
			return
		}
		e.setStatus(Offline, "")
	}()
	return nil
}

// Stop disconnects and waits for the bot to shut down.
func (e *Engine) Stop() {
	e.mu.Lock()
	cancel, done := e.cancel, e.done
	e.mu.Unlock()
	if cancel == nil {
		return
	}
	cancel()
	select {
	case <-done:
	case <-time.After(15 * time.Second):
	}
}

func (e *Engine) run(ctx context.Context, s store.Settings) error {
	ready := make(chan struct{}, 1)
	client, err := disgo.New(s.DiscordToken,
		bot.WithLogger(e.logger),
		bot.WithGatewayConfigOpts(gateway.WithIntents(gateway.IntentGuilds, gateway.IntentGuildVoiceStates)),
		bot.WithCacheConfigOpts(cache.WithCaches(cache.FlagGuilds, cache.FlagChannels, cache.FlagVoiceStates, cache.FlagMembers)),
		bot.WithVoiceManagerConfigOpts(voice.WithDaveSessionCreateFunc(golibdave.NewSession)),
		bot.WithEventListenerFunc(func(*events.GuildsReady) {
			select {
			case ready <- struct{}{}:
			default:
			}
		}),
		bot.WithEventListenerFunc(func(ev *events.GuildVoiceStateUpdate) {
			e.mu.Lock()
			if e.members != nil {
				e.members[ev.Member.User.ID] = ev.Member
			}
			// Someone who joins the channel mid-lesson waits until an admin or
			// they themselves add them, so the rotation does not change under Sensei.
			joined := ev.VoiceState.ChannelID != nil && *ev.VoiceState.ChannelID == e.channelID &&
				(ev.OldVoiceState.ChannelID == nil || *ev.OldVoiceState.ChannelID != e.channelID)
			if joined && (e.lesson || e.wrapping) && !ev.Member.User.Bot {
				e.sittingOut[ev.Member.User.ID] = true
				e.logger.Info("late joiner is sitting out", "user", ev.Member.User.Username)
			}
			e.mu.Unlock()
			e.Notify()
		}),
	)
	if err != nil {
		return fmt.Errorf("Discord: %w", err)
	}
	e.mu.Lock()
	e.client = client
	e.mu.Unlock()

	e.logger.Info("connecting to Discord gateway")
	if err := client.OpenGateway(ctx); err != nil {
		return fmt.Errorf("Discord gateway: %w", err)
	}
	select {
	case <-ready:
	case <-time.After(20 * time.Second):
		return errors.New("Discord did not send the server list in 20 seconds.")
	case <-ctx.Done():
		return nil
	}
	if ch, ok := client.Caches.Channel(e.channelID); ok {
		e.mu.Lock()
		e.channel = ch.Name()
		e.mu.Unlock()
	}

	e.logger.Info("Discord ready, joining voice channel", "channel", e.channel)
	conn := client.VoiceManager.CreateConn(e.guildID)
	openCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err := conn.Open(openCtx, e.channelID, false, false); err != nil {
		return fmt.Errorf("Could not join the voice channel: %w", err)
	}
	p, err := newPlayer()
	if err != nil {
		return err
	}
	p.SetSpeed(s.Live.SpeedValue())
	e.mu.Lock()
	e.player, e.conn = p, conn
	e.mu.Unlock()
	conn.SetOpusFrameProvider(p)
	conn.SetOpusFrameReceiver(e)
	e.logger.Info("joined voice channel", "channel", e.channel)

	go e.geminiLoop(ctx, s)

	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
			e.tick()
		}
	}
}

func (e *Engine) shutdown() {
	e.sendMu.Lock()
	if e.session != nil {
		_ = e.session.Close()
		e.session = nil
	}
	e.sendMu.Unlock()

	e.mu.Lock()
	client := e.client
	e.client, e.player, e.conn, e.turn, e.cancel = nil, nil, nil, nil, nil
	e.mu.Unlock()
	if client != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		client.Close(ctx)
	}
}

// ---- Gemini ----

func (e *Engine) liveConfig(s store.Settings, handle string) *genai.LiveConnectConfig {
	// Non-blocking: Sensei speaks once while the tool runs. A blocking call
	// makes it say its line, wait, then say it again after the result.
	behavior := genai.BehaviorNonBlocking
	l := s.Live
	transcription := &genai.AudioTranscriptionConfig{LanguageCodes: splitList(l.TranscriptLangs, ","), CustomVocabulary: splitList(l.Vocabulary, "\n")}
	cfg := &genai.LiveConnectConfig{
		ResponseModalities: []genai.Modality{genai.ModalityAudio},
		SpeechConfig: &genai.SpeechConfig{
			VoiceConfig:       voiceConfig(s.Voice),
			LanguageCode:      l.Language,
			TextNormalization: genai.TextNormalization(l.TextNormalization),
		},
		ThinkingConfig:    &genai.ThinkingConfig{ThinkingLevel: genai.ThinkingLevel(s.Thinking)},
		SystemInstruction: genai.NewContentFromText(e.instruction(s), genai.RoleUser),
		Tools:             e.tools(behavior),
		// Timer mode gates turns by hand with activityStart/activityEnd. Automatic
		// mode lets Gemini hear the pause and answer by itself.
		RealtimeInputConfig: &genai.RealtimeInputConfig{
			AutomaticActivityDetection: e.vadConfig(s),
			ActivityHandling:           genai.ActivityHandling(l.ActivityHandling),
			TurnCoverage:               genai.TurnCoverage(l.TurnCoverage),
		},
		InputAudioTranscription:  transcription,
		OutputAudioTranscription: &genai.AudioTranscriptionConfig{},
		ContextWindowCompression: &genai.ContextWindowCompressionConfig{
			TriggerTokens: cmp.Or(parseNum[int64](l.CompressionTrigger), genai.Ptr[int64](defaultCompressTrigger)),
			SlidingWindow: &genai.SlidingWindow{TargetTokens: cmp.Or(parseNum[int64](l.CompressionTarget), genai.Ptr[int64](defaultCompressTarget))},
		},
		SessionResumption: &genai.SessionResumptionConfig{Handle: handle},
		Temperature:       parseNum[float32](l.Temperature),
		TopP:              parseNum[float32](l.TopP),
		TopK:              parseNum[float32](l.TopK),
		Seed:              parseNum[int32](l.Seed),
	}
	if n := parseNum[int32](l.MaxOutputTokens); n != nil {
		cfg.MaxOutputTokens = *n
	}
	if l.AffectiveDialog {
		cfg.EnableAffectiveDialog = genai.Ptr(true)
	}
	if l.ProactiveAudio {
		cfg.Proactivity = &genai.ProactivityConfig{ProactiveAudio: genai.Ptr(true)}
	}
	return cfg
}

// hybridConfig sets up the hybrid engine's text model with the Live knobs
// that apply to it.
func (e *Engine) hybridConfig(s store.Settings) *genai.GenerateContentConfig {
	l := s.Live
	cfg := &genai.GenerateContentConfig{
		SystemInstruction: genai.NewContentFromText(e.instruction(s), genai.RoleUser),
		ThinkingConfig:    &genai.ThinkingConfig{ThinkingLevel: hybridThink},
		Temperature:       parseNum[float32](l.Temperature),
		TopP:              parseNum[float32](l.TopP),
		TopK:              parseNum[float32](l.TopK),
		Seed:              parseNum[int32](l.Seed),
	}
	if n := parseNum[int32](l.MaxOutputTokens); n != nil {
		cfg.MaxOutputTokens = *n
	}
	return cfg
}

func (e *Engine) speechConfig(s store.Settings) *genai.SpeechConfig {
	return &genai.SpeechConfig{VoiceConfig: voiceConfig(s.Voice), LanguageCode: s.Live.Language}
}

// vadConfig sets up Gemini's voice detection and records the mode for this
// session, because it only changes when the bot reconnects.
func (e *Engine) vadConfig(s store.Settings) *genai.AutomaticActivityDetection {
	auto := s.Live.TurnEnd == "auto"
	e.mu.Lock()
	e.autoVAD = auto
	e.mu.Unlock()
	if !auto {
		return &genai.AutomaticActivityDetection{Disabled: true}
	}
	// Learners stop to think mid-sentence, so by default Gemini waits for a
	// long pause. Its own default answers after about half a second.
	end := genai.EndSensitivity(s.Live.EndSensitivity)
	if end == "" {
		end = genai.EndSensitivityLow
	}
	silence := int32(s.SilenceMs)
	if silence <= 0 {
		silence = defaultPauseMs
	}
	vad := &genai.AutomaticActivityDetection{
		// Low start sensitivity: background noise should not cut Sensei off.
		StartOfSpeechSensitivity: genai.StartSensitivityLow,
		EndOfSpeechSensitivity:   end,
		SilenceDurationMs:        genai.Ptr(silence),
	}
	return vad
}

// voiceConfig picks the field for the saved voice: preset IDs such as
// ja-jp-tutor-1 go in voice, classic names such as Kore in prebuiltVoiceConfig.
func voiceConfig(name string) *genai.VoiceConfig {
	if strings.Contains(name, "-") {
		return &genai.VoiceConfig{Voice: name}
	}
	return &genai.VoiceConfig{PrebuiltVoiceConfig: &genai.PrebuiltVoiceConfig{VoiceName: name}}
}

// parseNum returns nil for an empty or invalid value, so the model default applies.
func parseNum[T int32 | int64 | float32](v string) *T {
	f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
	if err != nil {
		return nil
	}
	n := T(f)
	return &n
}

func splitList(v, sep string) []string {
	var out []string
	for _, p := range strings.Split(v, sep) {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func (e *Engine) tools(behavior genai.Behavior) []*genai.Tool {
	return []*genai.Tool{{FunctionDeclarations: []*genai.FunctionDeclaration{
		{
			Name:        "next_turn",
			Parameters:  resultSchema(nil),
			Description: "Give the floor to the next student in the rotation and returns who it is. Then ask that student one question by name and stop talking. Call it only to start the lesson, or after the current student has said a correct sentence on their own and answered your follow-ups. Never call it in a reply that asks the current student a question, or that corrects, hints, or models a sentence.",
			Behavior:    behavior,
		},
		{
			Name:        "set_topic",
			Description: "Set the one conversation topic the whole group talks about, e.g. 'last weekend' or 'ordering at a restaurant'. Call it once, before the first next_turn. After that the app picks a new topic at the start of each round and the next_turn result tells you. Returns the topic.",
			Behavior:    behavior,
			Parameters: &genai.Schema{
				Type:       genai.TypeObject,
				Properties: map[string]*genai.Schema{"topic": {Type: genai.TypeString, Description: "Short topic, in English or Japanese"}},
				Required:   []string{"topic"},
			},
		},
		{
			Name:        "give_turn",
			Description: "Give the floor to one specific student, for a follow-up or retry, and returns who it is. Same rule as next_turn: only after the current student has answered.",
			Behavior:    behavior,
			Parameters:  resultSchema(map[string]*genai.Schema{"name": {Type: genai.TypeString, Description: "The student's name"}}),
		},
	}}}
}

// resultSchema adds the optional result of the previous answer to a turn tool,
// so the tutor records progress in the same call that moves on.
func resultSchema(extra map[string]*genai.Schema) *genai.Schema {
	props := map[string]*genai.Schema{
		"result_target":            {Type: genai.TypeString, Description: "What the student who just answered practised, short, e.g. 'て-form request' or 'に vs で'."},
		"result_outcome":           {Type: genai.TypeString, Enum: store.Outcomes, Description: "correct; self_corrected (fixed it after your prompt); needed_help (you gave the answer); missed (no usable answer)."},
		"result_note":              {Type: genai.TypeString, Description: "Optional. The specific error or strength, under 12 words."},
		"result_said_it_correctly": {Type: genai.TypeBoolean, Description: "true if the student's last answer got their meaning across in a sentence you would accept at their level; small slips you recast are fine. false if they did not answer, stopped mid-sentence, or you could not understand them. Moving on with false is refused until they have had several tries."},
	}
	var required []string
	for k, v := range extra {
		props[k] = v
		required = append(required, k)
	}
	return &genai.Schema{Type: genai.TypeObject, Properties: props, Required: required}
}

// recordResultLocked saves the tutor's note on the previous student's answer.
// A missed answer puts the student in line for a second try. Call with e.mu held.
func (e *Engine) recordResultLocked(args map[string]any) {
	target, _ := args["result_target"].(string)
	outcome, _ := args["result_outcome"].(string)
	note, _ := args["result_note"].(string)
	prev := e.prev
	if prev == nil || strings.TrimSpace(target) == "" || !slices.Contains(store.Outcomes, outcome) {
		return
	}
	if outcome == "missed" {
		e.rot.owed[prev.UserID] = prev.Turn
	}
	e.logger.Info("result", "student", prev.Name, "target", target, "outcome", outcome, "note", note)
	if prev.Profile == 0 {
		return
	}
	if err := e.store.AddNote(prev.Profile, store.Note{Target: strings.TrimSpace(target), Outcome: outcome, Note: strings.TrimSpace(note)}); err != nil {
		e.logger.Warn("save note", "err", err)
	}
}

// coaching turns a student's recent notes (newest first) into hints for the tutor:
// what they did lately, what to review, and whether to raise or lower difficulty.
func coaching(notes []store.Note) map[string]any {
	out := map[string]any{}
	// Recap notes from earlier lessons are things to practise, not graded answers.
	var graded []store.Note
	var review []string
	seen := map[string]bool{}
	for _, n := range notes {
		key := strings.ToLower(n.Target)
		if n.Outcome != store.ReviewOutcome {
			graded = append(graded, n)
		}
		if seen[key] {
			continue
		}
		seen[key] = true
		// A target is due for review when its latest result was weak.
		if (n.Outcome == "needed_help" || n.Outcome == "missed" || n.Outcome == store.ReviewOutcome) && len(review) < 3 {
			review = append(review, n.Target)
		}
	}
	if len(review) > 0 {
		out["review"] = review
	}
	var recent []string
	for _, n := range graded[:min(5, len(graded))] {
		line := n.Target + ": " + n.Outcome
		if n.Note != "" {
			line += " (" + n.Note + ")"
		}
		recent = append(recent, line)
	}
	if len(recent) > 0 {
		out["recent"] = recent
	}
	good := func(o string) bool { return o == "correct" || o == "self_corrected" }
	switch {
	case len(graded) == 0:
	case !good(graded[0].Outcome):
		out["adjust"] = "easier: last answer was weak, give a simpler question or a hint first"
	case len(graded) >= 2 && graded[0].Outcome == "correct" && graded[1].Outcome == "correct":
		out["adjust"] = "harder: two correct in a row, step up one level"
	}
	return out
}

func (e *Engine) instruction(s store.Settings) string {
	e.mu.Lock()
	hybrid := e.hybrid
	e.mu.Unlock()
	var b strings.Builder
	b.WriteString(s.Prompt)
	if hybrid {
		b.WriteString(hybridRules)
	} else {
		b.WriteString(liveRules)
	}
	b.WriteString(teachingRules)
	if s.Live.TurnEnd == "auto" && !hybrid {
		b.WriteString("\nIn this call there are no [Name] labels: every voice you hear belongs to the student the last next_turn or give_turn returned. Answer as soon as they finish.\n")
	}
	if f := strings.TrimSpace(s.Focus); f != "" {
		b.WriteString("\nToday's focus: " + f + "\n")
	} else {
		b.WriteString("\nToday's focus: none set. Pick useful everyday topics that fit each student's level.\n")
	}
	b.WriteString(`
Students:`)
	users, _ := e.store.Users()
	for _, u := range users {
		fmt.Fprintf(&b, "\n- %s", u.Spoken())
		fmt.Fprintf(&b, ", level %s", u.Level)
		if u.Goals != "" {
			fmt.Fprintf(&b, ", goals: %s", u.Goals)
		}
	}
	return b.String()
}

func (e *Engine) geminiLoop(ctx context.Context, s store.Settings) {
	client, err := genai.NewClient(ctx, &genai.ClientConfig{
		APIKey:  s.GeminiKey,
		Backend: genai.BackendGeminiAPI,
		// Live models are served on v1beta; v1 answers the handshake with 404.
		HTTPOptions: genai.HTTPOptions{APIVersion: "v1beta"},
	})
	if err != nil {
		e.setStatus(Connecting, "Gemini: "+err.Error())
		return
	}
	handle := ""
	var used usage
	hybrid := s.Live.Engine == "hybrid"
	e.mu.Lock()
	e.hybrid = hybrid
	e.mu.Unlock()
	for backoff := time.Second; ctx.Err() == nil; {
		var sess liveSession
		var err error
		model := s.Model
		if hybrid {
			model = hybridModel + " + " + ttsModel
			var fish *fishVoice
			if s.Live.TTS == "fish" {
				if s.FishKey == "" {
					e.setStatus(Connecting, "Fish Audio needs an API key. Add it in Settings.")
					return
				}
				fish = &fishVoice{key: s.FishKey, voice: cmp.Or(s.Live.FishVoice, DefaultFishVoice), model: cmp.Or(s.Live.FishModel, "s3-pro")}
				model = hybridModel + " + fish " + fish.model
			}
			e.mu.Lock()
			e.autoVAD = false // the app's silence timer ends each answer
			e.mu.Unlock()
			sess = newHybridSession(ctx, client, e.hybridConfig(s), e.speechConfig(s), fish, e.logger, func(m string, u *genai.UsageMetadata) {
				e.logUsage(&used, m, u)
			})
		} else {
			e.logger.Info("connecting to Gemini", "model", model, "api", "v1beta", "resume", handle != "")
			sess, err = client.Live.Connect(ctx, s.Model, e.liveConfig(s, handle))
		}
		if err != nil {
			e.logger.Error("gemini connect failed", "err", err, "retry_in", backoff)
			e.setStatus(Connecting, fmt.Sprintf("Gemini did not connect: %v. Retrying in %s.", err, backoff))
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			backoff = min(backoff*2, 30*time.Second)
			continue
		}
		backoff = time.Second
		e.sendMu.Lock()
		e.session = sess
		e.sendMu.Unlock()
		e.mu.Lock()
		e.pendingResp, e.replyText, e.askNames = nil, "", nil
		e.awaitSpeak, e.undo = 0, nil
		e.respGen++
		e.mu.Unlock()
		e.setStatus(Live, "")
		e.logger.Info("gemini session open", "model", model, "resumed", handle != "")

		handle = e.receive(ctx, sess, handle, &used)
		e.mu.Lock()
		if e.fresh {
			handle, e.fresh = "", false // the lesson ended: the next one starts clean
		}
		e.mu.Unlock()

		e.sendMu.Lock()
		if e.session == sess {
			e.session = nil
		}
		e.sendMu.Unlock()
		_ = sess.Close()
		if ctx.Err() == nil {
			e.setStatus(Connecting, "")
			e.logger.Info("gemini reconnecting")
		}
		// Reload settings so a reconnect picks up admin changes.
		if fresh, err := e.store.Settings(); err == nil {
			s = fresh
		}
	}
}

// receive handles server messages until the connection ends. It returns the
// latest session resumption handle.
func (e *Engine) receive(ctx context.Context, sess liveSession, handle string, used *usage) string {
	for ctx.Err() == nil {
		msg, err := sess.Receive()
		if err != nil {
			if ctx.Err() == nil {
				e.logger.Warn("gemini connection ended", "err", err)
			}
			return handle
		}
		if u := msg.UsageMetadata; u != nil {
			e.logUsage(used, "live", u)
		}
		if u := msg.SessionResumptionUpdate; u != nil && u.Resumable && u.NewHandle != "" {
			handle = u.NewHandle
		}
		if msg.GoAway != nil {
			e.logger.Info("gemini sent goAway", "time_left", msg.GoAway.TimeLeft)
			return handle
		}
		if sc := msg.ServerContent; sc != nil && (sc.ModelTurn != nil || sc.OutputTranscription != nil) {
			e.mu.Lock()
			e.lastModelAt = time.Now()
			e.mu.Unlock()
		}
		if sc := msg.ServerContent; msg.ToolCall != nil || (sc != nil && (sc.ModelTurn != nil || sc.OutputTranscription != nil)) {
			e.replyStarted()
		}
		if msg.ToolCall != nil {
			e.handleToolCalls(msg.ToolCall.FunctionCalls)
		}
		if sc := msg.ServerContent; sc != nil {
			e.handleContent(sc) //nolint:contextcheck // the lesson recap outlives the Live session that ends it
		}
	}
	return handle
}

// replyStarted closes the student's answer when, in automatic mode, Gemini
// decided they had finished and began its reply. If the student keeps talking,
// the resume window gives the turn back and Gemini stops its reply.
func (e *Engine) replyStarted() {
	e.mu.Lock()
	e.replying = true
	// Automatic mode keeps the student's mic open while Sensei replies, so
	// Gemini hears them if they barge in and stops by itself (Interrupted).
	// Ending the turn here would make the app guess at barge-ins and cut
	// replies that Gemini meant to keep playing.
	if t := e.turn; e.autoVAD && t != nil && t.Open && t.started && !t.answered {
		t.answered, t.started, t.Speaking = true, false, false
		e.prev = &floor{UserID: t.UserID, Name: t.Name, Profile: t.profile, Turn: t.ID}
		e.rot.talk[t.UserID] += t.lastVoice.Sub(t.startedAt)
		e.tries++
		e.logger.Info("answer ended by voice detection", "student", t.Name)
	}
	e.mu.Unlock()
}

func (e *Engine) handleContent(sc *genai.LiveServerContent) {
	e.mu.Lock()
	p := e.player
	stale := e.stale
	if sc.Interrupted || sc.TurnComplete {
		e.stale, e.replying = false, false
	}
	if t := e.turn; sc.Interrupted && t != nil && t.answered {
		t.answered = false // the student talked over Sensei: their answer goes on
	}
	e.mu.Unlock()
	if sc.Interrupted && p != nil {
		p.Clear()
	}
	e.mu.Lock()
	paused := e.paused
	e.mu.Unlock()
	if sc.ModelTurn != nil && p != nil && !stale && !paused {
		for _, part := range sc.ModelTurn.Parts {
			if part.InlineData != nil && strings.HasPrefix(part.InlineData.MIMEType, "audio/pcm") {
				p.Push(bytesPCM(part.InlineData.Data))
			}
		}
	}
	if t := sc.OutputTranscription; t != nil && t.Text != "" && !stale {
		e.mu.Lock()
		e.replyText += t.Text
		e.mu.Unlock()
		e.appendTranscript("Sensei", t.Text, t.Finished)
	}
	if t := sc.InputTranscription; t != nil && t.Text != "" {
		e.mu.Lock()
		// A turn still in its prompt phase has not been answered yet, so the
		// words belong to whoever answered last (the hybrid reports them late).
		who := "Student"
		if e.turn != nil && e.turn.Phase != "prompt" {
			who = e.turn.Name
		} else if e.prev != nil {
			who = e.prev.Name
		}
		e.mu.Unlock()
		e.appendTranscript(who, t.Text, t.Finished)
	}
	if sc.TurnComplete {
		if p != nil {
			p.EndReply()
		}
		e.logAudio("tutor turn complete")
		e.mu.Lock()
		waiting, spoke := e.awaitSpeak > 0, strings.TrimSpace(e.replyText) != ""
		e.awaitSpeak = 0
		e.mu.Unlock()
		speak := e.flushToolResponses()
		e.mu.Lock()
		wrapped := e.wrapping && spoke
		e.mu.Unlock()
		if wrapped {
			e.endLesson(false) // the recap is queued; let it play out
		}
		if waiting && !spoke && !speak {
			speak = true // the stalled reply ended empty; Sensei asks in the next one
		}
		if speak {
			e.logger.Info("sensei called the turn without asking, prompting it to ask now")
		}
		e.mu.Lock()
		if len(e.transcript) > 0 {
			e.transcript[len(e.transcript)-1].Done = true
		}
		switch t := e.turn; {
		case speak:
			// Sensei is about to ask; the mic opens after that reply.
		case t != nil && t.Phase == "prompt":
			t.Phase = "answer" // the mic opens in tick once the tutor's audio has played
		case t != nil && t.answered:
			t.answered, t.FollowUp = false, true
			e.logger.Info("floor stays with last student", "student", t.Name)
		case t == nil && e.lesson && e.lastFloor != nil && e.inCallLocked(e.lastFloor.UserID):
			e.turnSeq++
			e.turn = &turnState{Turn: Turn{ID: e.turnSeq, UserID: e.lastFloor.UserID, Name: e.lastFloor.Name, Phase: "answer", FollowUp: true}, profile: e.lastFloor.Profile}
			e.logger.Info("floor stays with last student", "student", e.lastFloor.Name)
		}
		e.mu.Unlock()
		e.Notify()
	}
}

func (e *Engine) appendTranscript(who, text string, done bool) {
	e.mu.Lock()
	n := len(e.transcript)
	if n > 0 && e.transcript[n-1].Who == who && !e.transcript[n-1].Done {
		e.transcript[n-1].Text += text
		e.transcript[n-1].Done = done
	} else {
		e.transcript = append(e.transcript, Line{Who: who, Text: strings.TrimLeft(text, " "), Done: done})
		if len(e.transcript) > transcriptMax {
			e.transcript = e.transcript[len(e.transcript)-transcriptMax:]
		}
	}
	e.mu.Unlock()
	e.Notify()
}

func (e *Engine) handleToolCalls(calls []*genai.FunctionCall) {
	var responses []*genai.FunctionResponse
	var names []string
	for _, c := range calls {
		var res map[string]any
		refused := false
		switch c.Name {
		case "next_turn", "give_turn":
			res, refused = e.assignTurn(c.Args)
		case "set_topic":
			topic, _ := c.Args["topic"].(string)
			res, refused = e.setTopic(topic)
		default:
			res = map[string]any{"error": "unknown function"}
		}
		e.logger.Info("tool call", "name", c.Name, "args", c.Args, "result", res, "refused", refused)
		r := &genai.FunctionResponse{ID: c.ID, Name: c.Name, Response: res}
		switch {
		case refused && res["say_now"] != nil:
			// Sensei moved on too early: it must speak to put it right.
			r.Scheduling = genai.FunctionResponseSchedulingWhenIdle
		case refused:
			// Keep quiet so the student can still answer the open question.
			r.Scheduling = genai.FunctionResponseSchedulingSilent
		case c.Name != "set_topic":
			if pick, _ := res["student"].(string); pick != "" {
				e.mu.Lock()
				if t := e.turn; t != nil {
					names = append(names, t.Name)
				}
				e.mu.Unlock()
				names = append(names, pick)
			}
		}
		responses = append(responses, r)
	}
	e.mu.Lock()
	e.pendingResp = append(e.pendingResp, responses...)
	e.askNames = append(e.askNames, names...)
	e.lastModelAt = time.Now()
	gen := e.respGen
	e.mu.Unlock()
	time.AfterFunc(stallWait, func() { e.checkStall(gen) })
}

// checkStall sends held tool results when Gemini has gone quiet after a tool
// call. Gemini sometimes waits for the result before it ends its reply, and
// the app holds results until the reply ends, so neither side would move.
func (e *Engine) checkStall(gen int) {
	e.mu.Lock()
	if e.respGen != gen || len(e.pendingResp) == 0 {
		e.mu.Unlock()
		return
	}
	if quiet := time.Since(e.lastModelAt); quiet < stallWait {
		e.mu.Unlock()
		time.AfterFunc(stallWait-quiet, func() { e.checkStall(gen) })
		return
	}
	e.mu.Unlock()
	e.logger.Info("gemini went quiet after a tool call, sending held results")
	if e.flushToolResponses() {
		e.mu.Lock()
		e.awaitSpeak = 1 // the stalled reply may still end empty before Sensei asks
		e.mu.Unlock()
	}
}

// flushToolResponses sends the held tool results when Sensei's reply ends.
// It reports whether Sensei was asked to speak, because the reply skipped
// the question (it called the tools before saying anything useful).
func (e *Engine) flushToolResponses() (speak bool) {
	e.mu.Lock()
	pend, said, names := e.pendingResp, e.replyText, e.askNames
	e.pendingResp, e.replyText, e.askNames = nil, "", nil
	e.respGen++
	e.mu.Unlock()
	if len(pend) == 0 {
		return false
	}
	kept := e.keepFloorAfterQuestion(said, names, pend)
	if !kept {
		if to := e.followAsked(said, pend); to != "" {
			names = append(names, to)
		}
	}
	asked := kept || mentions(said, names)
	if len(names) == 0 {
		asked = strings.TrimSpace(said) != ""
	}
	for _, r := range pend {
		if r.Scheduling == genai.FunctionResponseSchedulingWhenIdle {
			speak = true // a refusal Sensei must answer out loud
		}
		if r.Scheduling != "" {
			continue // refused: keeps its scheduling
		}
		if asked {
			r.Scheduling = genai.FunctionResponseSchedulingSilent
			continue
		}
		r.Scheduling = genai.FunctionResponseSchedulingWhenIdle
		if student, _ := r.Response["student"].(string); student != "" {
			r.Response["say_now"] = "You have not asked " + student + " yet. Ask them one question by name now, then stop."
		}
		speak = true
	}
	e.send(func(s liveSession) error {
		return s.SendToolResponse(genai.LiveToolResponseInput{FunctionResponses: pend})
	})
	return speak
}

// keepFloorAfterQuestion undoes a turn change when Sensei's reply ended on a
// question to the student who just answered (a follow-up) instead of asking
// the new student. That student must answer first, so the floor stays.
func (e *Engine) keepFloorAfterQuestion(said string, names []string, pend []*genai.FunctionResponse) bool {
	e.mu.Lock()
	u := e.undo
	e.undo = nil
	e.mu.Unlock()
	var r *genai.FunctionResponse
	for _, p := range pend {
		if _, ok := p.Response["student"]; ok && p.Scheduling == "" {
			r = p
		}
	}
	if r == nil || u == nil || u.prev == nil || !endsWithQuestion(said) || mentions(said, names) {
		return false
	}
	if to := addressee(said, e.participants()); to != nil && to.UserID != u.prev.UserID {
		return false
	}
	e.mu.Lock()
	t := e.turn
	if t == nil || t.Phase != "prompt" {
		e.mu.Unlock()
		return false
	}
	p := u.prev
	e.rot, e.topicHeard, e.topicTurns, e.topic, e.topicsUsed, e.tries = u.rot, u.topicHeard, u.topicTurns, u.topic, u.topicsUsed, u.tries
	e.turnSeq++
	e.turn = &turnState{Turn: Turn{ID: e.turnSeq, UserID: p.UserID, Name: p.Name, Phase: "answer", FollowUp: true}, profile: p.Profile}
	e.lastFloor = nil
	e.mu.Unlock()
	who := e.spoken(p.Name)
	r.Response = map[string]any{"note": "The turn did not move: you just asked " + who + " a question. Wait for their answer, then call next_turn again."}
	r.Scheduling = genai.FunctionResponseSchedulingSilent
	e.logger.Info("turn change undone: sensei asked the last student a follow-up", "student", p.Name)
	go e.Notify()
	return true
}

func endsWithQuestion(said string) bool {
	t := strings.TrimRight(strings.TrimSpace(said), "」』)）.。 ")
	return strings.HasSuffix(t, "?") || strings.HasSuffix(t, "？") || strings.HasSuffix(t, "か")
}

// followAsked moves a turn that was just given to the student Sensei actually
// asked, when it named someone else. Sensei sometimes ignores on_deck, and the
// student it asked is the one who answers. It returns the new student's name.
func (e *Engine) followAsked(said string, pend []*genai.FunctionResponse) string {
	var r *genai.FunctionResponse
	for _, p := range pend {
		if _, ok := p.Response["student"]; ok && p.Scheduling == "" {
			r = p
		}
	}
	if r == nil {
		return ""
	}
	parts := e.participants()
	to := addressee(said, parts)
	e.mu.Lock()
	defer e.mu.Unlock()
	t := e.turn
	if to == nil || t == nil || t.Phase != "prompt" || to.UserID == t.UserID {
		return ""
	}
	from := t.Name
	e.rot.swap(t.UserID, to.UserID)
	delete(e.topicHeard, t.UserID)
	if e.topic != "" {
		e.topicHeard[to.UserID] = true
	}
	t.UserID, t.Name, t.profile = to.UserID, to.Name, to.Profile
	name := spoken(to.Name, to.Reading)
	r.Response["student"] = name
	r.Response["note"] = "You asked " + name + ", so the turn went to " + name + "."
	e.logger.Info("turn follows the student sensei asked", "from", from, "to", to.Name)
	go e.Notify()
	return name
}

// addressee is the student Sensei asked: the last one named before its last
// question mark, or the last one named when it asked no question.
func addressee(said string, parts []Participant) *Participant {
	t := normName(said)
	if i := strings.LastIndexAny(t, "?？"); i >= 0 {
		t = t[:i]
	}
	var best *Participant
	at := -1
	for i := range parts {
		for _, n := range []string{parts[i].Name, parts[i].Reading} {
			if n = normName(n); n != "" {
				if j := strings.LastIndex(t, n); j > at {
					best, at = &parts[i], j
				}
			}
		}
	}
	return best
}

// normName lowercases, drops spaces, and writes hiragana as katakana, so
// ある and アル compare equal.
func normName(v string) string {
	r := []rune(strings.ToLower(v))
	for i, c := range r {
		if c >= 'ぁ' && c <= 'ゖ' {
			r[i] = c + 0x60
		}
	}
	return strings.Join(strings.Fields(string(r)), "")
}

// mentions reports whether text contains one of names, treating hiragana and
// katakana as the same (the transcript may write ある as アル).
func mentions(text string, names []string) bool {
	t := normName(text)
	for _, n := range names {
		if n = normName(n); n != "" && strings.Contains(t, n) {
			return true
		}
	}
	return false
}

// assignTurn picks a student (by name, or the one who waited longest) and
// opens a turn for them. It refuses while another student's turn is still
// open, because the model tends to move on before anyone has answered.
// setTopic sets the group's shared topic. A change mid-round is refused so the
// conversation stays on one thread until everyone has spoken about it.
func (e *Engine) setTopic(topic string) (map[string]any, bool) {
	topic = strings.TrimSpace(topic)
	if topic == "" {
		return map[string]any{"error": "Give a topic."}, false
	}
	parts := e.participants()
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.topic != "" && !strings.EqualFold(e.topic, topic) {
		var left []string
		for _, p := range parts {
			if !e.topicHeard[p.UserID] {
				left = append(left, spoken(p.Name, p.Reading))
			}
		}
		if len(left) > 0 {
			return map[string]any{"error": "Refused: stay on \"" + e.topic + "\" until everyone has had a turn on it. Still to go: " + strings.Join(left, ", ") + ". Ask the next student about it from their own angle."}, true
		}
	}
	e.switchTopicLocked(topic)
	return map[string]any{"topic": topic}, false
}

// switchTopicLocked makes topic the group's topic. Call with e.mu held.
func (e *Engine) switchTopicLocked(topic string) {
	if !strings.EqualFold(e.topic, topic) {
		e.planned = ""
		e.topicHeard, e.topicTurns = map[snowflake.ID]bool{}, 0
		e.topicsUsed = append(e.topicsUsed, topic)
		if err := e.store.AddRecentTopic(topic); err != nil {
			e.logger.Warn("save topic", "err", err)
		}
	}
	e.topic = topic
	e.logger.Info("topic set", "topic", topic)
	go e.Notify()
}

// suggestTopicLocked picks a topic from the bank that this lesson and recent
// lessons have not used. Call with e.mu held.
func (e *Engine) suggestTopicLocked() string {
	s, _ := e.store.Settings()
	bank := splitList(s.Topics, "\n")
	if len(bank) == 0 {
		bank = splitList(store.DefaultTopics, "\n")
	}
	used := func(list []string) func(string) bool {
		return func(t string) bool {
			return slices.ContainsFunc(list, func(u string) bool { return strings.EqualFold(u, t) }) || strings.EqualFold(e.topic, t)
		}
	}
	fresh := slices.DeleteFunc(slices.Clone(bank), used(append(e.store.RecentTopics(), e.topicsUsed...)))
	if len(fresh) == 0 {
		fresh = slices.DeleteFunc(slices.Clone(bank), used(e.topicsUsed))
	}
	if len(fresh) == 0 {
		fresh = bank
	}
	return fresh[rand.IntN(len(fresh))]
}

// threadLocked returns the last few student answers, so the tutor can tie the
// next question to what the group already said. Call with e.mu held.
func (e *Engine) threadLocked(n int) []string {
	var out []string
	for i := len(e.transcript) - 1; i >= 0 && len(out) < n; i-- {
		l := e.transcript[i]
		if l.Who != "Sensei" && strings.TrimSpace(l.Text) != "" {
			out = append([]string{e.spoken(l.Who) + ": " + strings.TrimSpace(l.Text)}, out...)
		}
	}
	return out
}

// assignTurn records how the previous student did, then gives the floor to a
// named student (give_turn) or to the rotation's pick (next_turn). It refuses
// while another student's turn is still open, because the model tends to move
// on before anyone has answered.
func (e *Engine) assignTurn(args map[string]any) (res map[string]any, refused bool) {
	name, _ := args["name"].(string)
	parts := e.participants()
	if len(parts) == 0 {
		return map[string]any{"error": "No students are in the voice channel."}, false
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.lesson || e.paused {
		return map[string]any{"error": "Refused: no lesson is running. Say nothing."}, true
	}
	if t := e.turn; t != nil && !t.answered && (!t.FollowUp || t.started) {
		who := e.spoken(t.Name)
		return map[string]any{"error": "Refused: " + who + " has not answered yet. Stop talking and wait for " + who + "'s answer. Call next_turn only after you have heard the answer and given your feedback."}, true
	}
	e.undo = &turnUndo{rot: e.rot.clone(), topicHeard: maps.Clone(e.topicHeard), topicTurns: e.topicTurns, topic: e.topic, topicsUsed: slices.Clone(e.topicsUsed), tries: e.tries, prev: e.prev}
	said, ok := args["result_said_it_correctly"].(bool)
	if (!ok && e.tries > 0 || ok && !said) && e.prev != nil && e.inCallLocked(e.prev.UserID) {
		who := e.spoken(e.prev.Name)
		if e.tries < maxTries {
			if !ok {
				return map[string]any{
					"error":   "Refused: result_said_it_correctly is missing.",
					"say_now": "If " + who + " has said a correct sentence on their own, call next_turn again with result_said_it_correctly true. If not, say sorry, one moment, and help " + who + " say it. Stop and wait for them.",
				}, true
			}
			return map[string]any{
				"error":   "Refused: " + who + " has not yet said it correctly on their own.",
				"say_now": "If you already asked someone else, say sorry, one moment. Then help " + who + " say it themselves: a hint, or the model sentence slowly for them to repeat. Stop and wait for " + who + ". Do not call next_turn until they say it.",
			}, true
		}
		e.rot.owed[e.prev.UserID] = e.prev.Turn // enough tries for now: they come back soon
	}
	e.recordResultLocked(args)

	byID := map[snowflake.ID]*Participant{}
	var present []snowflake.ID
	for i := range parts {
		byID[parts[i].UserID] = &parts[i]
		present = append(present, parts[i].UserID)
	}
	var pick *Participant
	var comeBack bool
	if name != "" {
		users, _ := e.store.Users()
		for i := range parts {
			if matchesName(parts[i], users, name) {
				pick = &parts[i]
				break
			}
		}
		if pick == nil {
			return map[string]any{"error": "No student named " + name + " is in the call."}, false
		}
		_, comeBack = e.rot.owed[pick.UserID]
		delete(e.rot.owed, pick.UserID)
	} else {
		id, back := e.rot.pick(present, e.turnSeq+1)
		pick, comeBack = byID[id], back
	}
	e.lastFloor = nil
	e.tries = 0
	newTopic := ""
	if e.topic != "" && e.topicTurns >= minTopicTurns && !slices.ContainsFunc(present, func(id snowflake.ID) bool { return !e.topicHeard[id] }) {
		// Everyone has spoken on this topic: a new round gets a new one.
		newTopic = cmp.Or(e.planned, e.suggestTopicLocked())
		e.switchTopicLocked(newTopic)
	}
	if e.topic != "" {
		e.topicHeard[pick.UserID] = true
		e.topicTurns++
	}
	e.turnSeq++
	e.turn = &turnState{Turn: Turn{ID: e.turnSeq, UserID: pick.UserID, Name: pick.Name, Phase: "prompt"}, profile: pick.Profile}
	e.lessonWho[pick.UserID] = store.LessonStudent{Profile: pick.Profile, Name: pick.Name}
	go e.Notify()
	e.logger.Info("turn given", "student", pick.Name, "round", e.rot.round, "come_back", comeBack, "on_deck", nameOf(byID, e.rot.onDeck))

	res = map[string]any{"student": spoken(pick.Name, pick.Reading), "level": pick.Level, "round": e.rot.round}
	if e.topic != "" {
		res["topic"] = e.topic
		res["topic_rule"] = "Ask about this same topic, shaped to this student's level and goals."
		if newTopic != "" {
			res["topic_rule"] = "New round, new topic: \"" + newTopic + "\". Link it to the previous topic in one short sentence and ask this student about it. The lesson goes on; do not wrap up."
		}
	} else {
		res["topic"] = "none yet: call set_topic after this question and keep the group on it"
	}
	if th := e.threadLocked(4); len(th) > 0 {
		res["said_so_far"] = th
	}
	if comeBack {
		res["come_back"] = "No opt out: " + spoken(pick.Name, pick.Reading) + " could not answer earlier. Give them a way to succeed now: the same question made easier, a cue, or have them repeat the answer another student gave."
	}
	// on_deck is who the next next_turn returns. Sensei names them before the
	// silent result arrives, so it must always know them in advance.
	if e.rot.onDeck == 0 || e.rot.onDeck == pick.UserID || byID[e.rot.onDeck] == nil {
		e.rot.onDeck, _ = e.rot.next(present, e.turnSeq+1, pick.UserID)
	}
	if d := byID[e.rot.onDeck]; d != nil {
		deck := spoken(d.Name, d.Reading)
		if d.Level != "" {
			deck += ", level " + d.Level
		}
		res["on_deck"] = deck
	}
	var waiting []string
	for _, id := range e.rot.waiting(present) {
		if id != pick.UserID {
			waiting = append(waiting, spoken(byID[id].Name, byID[id].Reading))
		}
	}
	if len(waiting) > 0 {
		res["not_yet_this_round"] = waiting
	}
	if pick.Profile != 0 {
		if u, err := e.store.User(pick.Profile); err == nil {
			if u.Goals != "" {
				res["goals"] = u.Goals
			}
		}
		if notes, err := e.store.Notes(pick.Profile, 12); err == nil && len(notes) > 0 {
			for k, v := range coaching(notes) {
				res[k] = v
			}
		}
	}
	return res, false
}

// spoken is the only form of a student's name that Gemini sees: the reading
// from their profile when they set one, so Sensei says it the way they do.
func spoken(name, reading string) string {
	if reading != "" {
		return reading
	}
	return name
}

// spoken looks up the reading for a display name from the profiles.
func (e *Engine) spoken(name string) string {
	users, _ := e.store.Users()
	for _, u := range users {
		if strings.EqualFold(u.Name, name) {
			return u.Spoken()
		}
	}
	return name
}

func nameOf(byID map[snowflake.ID]*Participant, id snowflake.ID) string {
	if p := byID[id]; p != nil {
		return p.Name
	}
	return ""
}

func matchesName(p Participant, users []store.User, name string) bool {
	name = strings.ToLower(strings.TrimSpace(name))
	if strings.EqualFold(p.Name, name) || strings.EqualFold(p.Username, name) {
		return true
	}
	for _, u := range users {
		if u.ID == p.Profile && (strings.EqualFold(u.Reading, name) || strings.Contains(strings.ToLower(u.Name), name)) {
			return true
		}
	}
	return false
}

// send runs fn on the current session. The websocket allows one writer at a time.
func (e *Engine) send(fn func(liveSession) error) {
	e.sendMu.Lock()
	defer e.sendMu.Unlock()
	if e.session == nil {
		return
	}
	if err := fn(e.session); err != nil {
		e.logger.Warn("gemini send failed", "err", err)
	}
}

func (e *Engine) sendText(text string) {
	e.send(func(s liveSession) error {
		done := true
		return s.SendClientContent(genai.LiveClientContentInput{
			Turns:        []*genai.Content{genai.NewContentFromText(text, genai.RoleUser)},
			TurnComplete: &done,
		})
	})
}

// ---- Voice receive (voice.OpusFrameReceiver) ----

func (e *Engine) ReceiveOpusFrame(userID snowflake.ID, packet *voice.Packet) error {
	e.mu.Lock()
	dec := e.decoders[userID]
	if dec == nil {
		var err error
		if dec, err = opus.NewDecoder(discordRate, 2); err != nil {
			e.mu.Unlock()
			return err
		}
		e.decoders[userID] = dec
	}
	e.mu.Unlock()

	pcm := make([]int16, 5760*2)
	n, err := dec.Decode(packet.Opus, pcm)
	if err != nil {
		return nil //nolint:nilerr // a corrupt frame is not worth tearing down the receiver
	}
	stereo := pcm[:n*2]
	loud := rms(stereo) > speechRMS
	now := time.Now()

	e.mu.Lock()
	wasSpeaking := now.Sub(e.heard[userID]) < speakingGlow
	switch {
	case !loud:
		e.loudRun[userID] = 0
	case now.Sub(e.heard[userID]) > 60*time.Millisecond:
		e.loudRun[userID] = 1 // Discord sends nothing during silence, so a gap breaks the run
	default:
		e.loudRun[userID]++
	}
	if loud {
		e.heard[userID] = now
	}
	t := e.turn
	resumed := false
	if t == nil && e.ended != nil && e.ended.UserID == userID && now.Sub(e.endedAt) < resumeWindow && e.loudRun[userID] >= resumeFrames {
		// The answer was cut off by a thinking pause. Give the turn back; the
		// new activityStart interrupts the reply Sensei had begun.
		f := e.ended
		e.ended = nil
		e.turnSeq++
		t = &turnState{Turn: Turn{ID: e.turnSeq, UserID: f.UserID, Name: f.Name, Phase: "answer", Open: true, FollowUp: true}, profile: f.Profile}
		e.turn, e.lastFloor = t, nil
		e.stale = e.replying // the rest of the cut-off reply is still in flight
		resumed = true
	}
	open := t != nil && t.Open && t.UserID == userID
	auto := e.autoVAD
	var flush [][]int16
	var start bool
	if open {
		t.pending = append(t.pending, toGemini(stereo))
		t.lastFed = now
		if !t.started {
			if len(t.pending) > prefixFrames {
				t.pending = t.pending[1:]
			}
			if loud {
				t.started, t.startedAt, start = true, now, true
				t.Speaking = true
			}
		}
		if loud {
			t.lastVoice = now
		}
		// Automatic mode streams everything, silence too, so Gemini hears the pause.
		if (t.started || auto) && len(t.pending) >= batchFrames {
			flush, t.pending = t.pending, nil
		}
	}
	name := ""
	if t != nil {
		name = t.Name
	}
	p := e.player
	e.mu.Unlock()

	if resumed {
		if p != nil {
			p.Clear()
		}
		e.logger.Info("student resumed after a pause", "student", name)
	}
	if start && auto {
		e.logger.Info("student talking", "student", name)
		e.Notify()
	} else if start {
		e.logger.Info("student talking", "student", name)
		label := "[" + e.spoken(name) + "]"
		if e.isHybrid() {
			if next := e.preview(userID); next != "" {
				label += " (If this turn ends now, NEXT goes to " + next + ".)"
			}
		} else if next := e.upNext(userID); next != "" {
			label += " (After this answer and your feedback, next_turn goes to " + next + ".)"
		}
		e.send(func(s liveSession) error {
			if err := s.SendRealtimeInput(genai.LiveRealtimeInput{ActivityStart: &genai.ActivityStart{}}); err != nil {
				return err
			}
			return s.SendRealtimeInput(genai.LiveRealtimeInput{Text: label})
		})
		e.Notify()
	}
	if flush != nil {
		e.sendAudio(flush)
	}
	if loud != wasSpeaking {
		e.Notify()
	}
	return nil
}

func (e *Engine) sendAudio(frames [][]int16) {
	var all []int16
	for _, f := range frames {
		all = append(all, f...)
	}
	e.send(func(s liveSession) error {
		return s.SendRealtimeInput(genai.LiveRealtimeInput{Audio: &genai.Blob{Data: pcmBytes(all), MIMEType: "audio/pcm;rate=16000"}})
	})
}

func (e *Engine) CleanupUser(userID snowflake.ID) {
	e.mu.Lock()
	delete(e.decoders, userID)
	e.mu.Unlock()
}

func (e *Engine) Close() {}

// tick ends turns on silence or timeout, and starts the answer clock once the
// tutor stops talking.
func (e *Engine) tick() {
	s, err := e.store.Settings()
	if err != nil {
		return
	}
	now := time.Now()
	e.mu.Lock()
	t, p := e.turn, e.player
	if t == nil || t.Phase != "answer" || p == nil || e.paused {
		e.mu.Unlock()
		return
	}
	if !t.Open {
		if p.Busy() {
			e.mu.Unlock()
			return
		}
		t.Open = true
		if s.TurnSeconds > 0 {
			t.Deadline = now.Add(time.Duration(s.TurnSeconds) * time.Second)
		}
		e.logger.Info("mic open", "student", t.Name, "follow_up", t.FollowUp, "limit_s", s.TurnSeconds)
		e.mu.Unlock()
		e.Notify()
		return
	}
	if e.autoVAD {
		// Discord sends no packets while someone is quiet. Fill the gap with
		// silence so Gemini's voice detection can tell the answer has ended.
		var gap []int16
		if !t.lastFed.IsZero() && now.Sub(t.lastFed) >= 100*time.Millisecond {
			gap = make([]int16, int(min(now.Sub(t.lastFed), time.Second).Milliseconds())*geminiRate/1000)
		}
		if t.lastFed.IsZero() || gap != nil {
			t.lastFed = now
		}
		pending := t.pending
		t.pending = nil
		e.mu.Unlock()
		if gap != nil {
			e.sendAudio(append(pending, gap))
		} else if len(pending) > 0 {
			e.sendAudio(pending)
		}
		return
	}
	silence := time.Duration(s.SilenceMs) * time.Millisecond
	if e.hybrid && silence == 0 {
		silence = defaultPauseMs * time.Millisecond // the hybrid has no voice detection to fall back on
	}
	switch {
	case t.started && silence > 0 && now.Sub(t.lastVoice) > silence:
		e.endTurnLocked("")
	case !t.started && !t.Deadline.IsZero() && now.After(t.Deadline):
		e.endTurnLocked("(" + e.spoken(t.Name) + " did not answer in time.)")
	default:
		e.mu.Unlock()
	}
}

// endTurnLocked closes the current turn. It must be called with e.mu held and
// releases it. note goes to Gemini when the student never spoke.
func (e *Engine) endTurnLocked(note string) {
	t := e.turn
	auto := e.autoVAD
	if t.answered {
		note = "" // Sensei already heard and answered them; nothing was passed
	}
	e.turn = nil
	e.lastFloor = nil
	e.ended = nil
	if t.started && note == "" && !t.done {
		e.ended, e.endedAt = &floor{UserID: t.UserID, Name: t.Name, Profile: t.profile, Turn: t.ID}, time.Now()
	}
	e.prev = &floor{UserID: t.UserID, Name: t.Name, Profile: t.profile, Turn: t.ID}
	if t.started && !t.answered {
		e.tries++
	}
	if t.started {
		e.lastFloor = e.prev
		e.rot.talk[t.UserID] += t.lastVoice.Sub(t.startedAt)
	} else if note != "" {
		e.rot.owed[t.UserID] = t.ID // passed or timed out: they get a second try soon
	}
	e.mu.Unlock()
	reason := "silence"
	if t.done {
		reason = "student pressed Done"
	} else if note != "" {
		reason = note
	}
	e.logger.Info("turn ended", "student", t.Name, "reason", reason)
	if t.started {
		if len(t.pending) > 0 {
			e.sendAudio(t.pending)
		}
		switch {
		case !auto:
			e.send(func(s liveSession) error {
				return s.SendRealtimeInput(genai.LiveRealtimeInput{ActivityEnd: &genai.ActivityEnd{}})
			})
		case !t.answered:
			// Done or End answer: tell Gemini the audio has stopped, so it answers now.
			e.send(func(s liveSession) error {
				return s.SendRealtimeInput(genai.LiveRealtimeInput{AudioStreamEnd: true})
			})
		}
	} else if note != "" {
		e.sendText(note)
	}
	e.Notify()
}

// ---- Admin controls ----

// Begin starts a lesson with the students who are playing: a new rotation,
// a new topic, and an empty transcript.
func (e *Engine) Begin() error {
	players := e.participants()
	e.mu.Lock()
	switch {
	case e.status != Live:
		e.mu.Unlock()
		return errors.New("Sensei is not connected yet.")
	case e.lesson || e.wrapping:
		e.mu.Unlock()
		return errors.New("A lesson is already running.")
	case len(players) == 0:
		e.mu.Unlock()
		return errors.New("Nobody is playing. Add someone to the lesson first.")
	}
	e.resetLessonLocked()
	e.transcript, e.lesson, e.paused = nil, true, false
	e.lessonAt, e.lessonUSD = time.Now(), 0
	e.lessonWho = map[snowflake.ID]store.LessonStudent{}
	for _, p := range players {
		e.lessonWho[p.UserID] = store.LessonStudent{Profile: p.Profile, Name: p.Name}
	}
	e.mu.Unlock()
	e.logger.Info("lesson started", "students", len(players))
	e.Notify()
	if e.isHybrid() {
		e.mu.Lock()
		topic := e.suggestTopicLocked()
		e.mu.Unlock()
		first := ""
		if next := e.preview(0); next != "" {
			first = " Ask " + next + "."
		}
		e.sendText("(The lesson is starting. Greet everyone in one short sentence, say today's topic, \"" + topic + "\" (or a close variant that fits today's focus), and ask the first student one question about it by name." + first +
			" End the reply with the line TOPIC: and the topic, then the line NEXT: {}.)")
		return nil
	}
	first := ""
	if next := e.upNext(0); next != "" {
		first = " It goes to " + next + "; ask them the first question by name."
	}
	e.mu.Lock()
	topic := e.suggestTopicLocked()
	e.mu.Unlock()
	e.sendText("(The lesson is starting. Call set_topic with \"" + topic + "\" (or a close variant that fits today's focus), greet everyone in one short sentence and say the topic, then call next_turn." + first + ")")
	return nil
}

// EndLesson stops the lesson now and keeps the bot in the call. Sensei stops
// talking, no mic opens, and the model session restarts without the
// lesson's history, so the next lesson starts clean.
func (e *Engine) EndLesson() { e.endLesson(true) }

func (e *Engine) endLesson(cut bool) {
	e.mu.Lock()
	if !e.lesson && !e.wrapping {
		e.mu.Unlock()
		return
	}
	e.lesson, e.wrapping, e.fresh, e.paused = false, false, true, false
	e.turn, e.lastFloor, e.ended, e.undo = nil, nil, nil, nil
	e.pendingResp, e.replyText, e.askNames = nil, "", nil
	e.respGen++
	e.sittingOut = map[snowflake.ID]bool{} // everyone in the call plays in the next lesson
	p := e.player
	l := store.Lesson{Started: e.lessonAt, Ended: time.Now(), Topics: slices.Clone(e.topicsUsed), CostUSD: e.lessonUSD}
	for _, w := range e.lessonWho {
		l.Students = append(l.Students, w)
	}
	for _, line := range e.transcript {
		if strings.TrimSpace(line.Text) != "" {
			l.Transcript = append(l.Transcript, store.LessonLine{Who: line.Who, Text: strings.TrimSpace(line.Text)})
		}
	}
	e.mu.Unlock()
	go e.saveLesson(l)
	if cut && p != nil {
		p.Clear()
	}
	e.sendMu.Lock()
	if e.session != nil {
		_ = e.session.Close() // geminiLoop reconnects; fresh drops the old history
	}
	e.sendMu.Unlock()
	e.logger.Info("lesson ended", "cut_audio", cut)
	e.Notify()
}

// resetLessonLocked clears the turn, rotation, and topic state of the last
// lesson. Call with e.mu held.
func (e *Engine) resetLessonLocked() {
	e.rot = newRotation()
	e.ended, e.prev, e.lastFloor, e.turn, e.undo = nil, nil, nil, nil, nil
	e.topic, e.planned, e.topicHeard, e.topicTurns, e.topicsUsed, e.tries = "", "", map[snowflake.ID]bool{}, 0, nil, 0
}

// SetSittingOut takes a student out of the lesson or brings them back. A
// student who sits out leaves the rotation, and their mic is never forwarded.
// If it is their turn, the turn ends.
func (e *Engine) SetSittingOut(userID snowflake.ID, out bool) {
	e.mu.Lock()
	if out == e.sittingOut[userID] {
		e.mu.Unlock()
		return
	}
	if !out {
		delete(e.sittingOut, userID)
		e.mu.Unlock()
		e.logger.Info("student joined the lesson", "user", userID)
		e.Notify()
		return
	}
	e.sittingOut[userID] = true
	if e.ended != nil && e.ended.UserID == userID {
		e.ended = nil
	}
	if e.lastFloor != nil && e.lastFloor.UserID == userID {
		e.lastFloor = nil
	}
	if e.rot != nil && e.rot.onDeck == userID {
		e.rot.onDeck = 0
	}
	e.logger.Info("student is sitting out", "user", userID)
	if t := e.turn; t != nil && t.UserID == userID {
		e.endTurnLocked("(" + e.spoken(t.Name) + " is sitting out now. Move on to the next student.)") // releases e.mu
		return
	}
	e.mu.Unlock()
	e.Notify()
}

func (e *Engine) isHybrid() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.hybrid
}

// preview tells Sensei, before it writes the reply that may end the turn,
// who a NEXT line hands the floor to, what that student needs, and which
// topic to ask about. With it, one reply can react to the current student
// and ask the next one, so the turn moves without a second model call.
// current is the student who has the floor (0 at the start of the lesson).
func (e *Engine) preview(current snowflake.ID) string {
	next := e.upNext(current)
	parts := e.participants()
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.rot == nil {
		return ""
	}
	id := e.rot.onDeck
	if next == "" && len(parts) == 1 && parts[0].UserID == current {
		id = current // one student: NEXT gives them a fresh turn
	}
	var p *Participant
	for i := range parts {
		if parts[i].UserID == id {
			p = &parts[i]
		}
	}
	if p == nil {
		return ""
	}
	var b strings.Builder
	b.WriteString(spoken(p.Name, p.Reading))
	if p.UserID == current {
		b.WriteString(" again, with a new question")
	}
	if p.Level != "" {
		b.WriteString(", level " + p.Level)
	}
	if p.Profile != 0 {
		if u, err := e.store.User(p.Profile); err == nil && u.Goals != "" {
			b.WriteString(", goals: " + u.Goals)
		}
		if notes, err := e.store.Notes(p.Profile, 12); err == nil && len(notes) > 0 {
			c := coaching(notes)
			if a, _ := c["adjust"].(string); a != "" {
				b.WriteString(", make it " + a)
			}
			if r, _ := c["review"].([]string); len(r) > 0 {
				b.WriteString(", bring back: " + strings.Join(r, "; "))
			}
		}
	}
	if _, owed := e.rot.owed[p.UserID]; owed {
		b.WriteString(", come_back: they could not answer earlier, so make this attempt easy to succeed")
	}
	if e.topic == "" {
		return b.String()
	}
	// The same test assignTurn makes: a round ends when everyone present has
	// spoken on the topic. Fix the next topic now, so the one Sensei names is
	// the one the app sets.
	roundOver := e.topicTurns >= minTopicTurns && !slices.ContainsFunc(parts, func(q Participant) bool { return !e.topicHeard[q.UserID] })
	if roundOver {
		if e.planned == "" {
			e.planned = e.suggestTopicLocked()
		}
		fmt.Fprintf(&b, ". That starts a new round with a new topic, %q: link it to %q in one short sentence, then ask about it", e.planned, e.topic)
	} else {
		fmt.Fprintf(&b, ". Same topic, %q", e.topic)
	}
	return b.String()
}

// upNext fixes who next_turn will pick after the student who has the floor
// (current), and describes them. Sensei is told before it starts talking:
// with thinking on, the tools are non-blocking, so Sensei names the next
// student before the tool result arrives and would otherwise guess.
func (e *Engine) upNext(current snowflake.ID) string {
	parts := e.participants()
	var present []snowflake.ID
	for _, p := range parts {
		present = append(present, p.UserID)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.rot == nil {
		return ""
	}
	if e.rot.onDeck == 0 || e.rot.onDeck == current || !slices.Contains(present, e.rot.onDeck) {
		e.rot.onDeck, _ = e.rot.next(present, e.turnSeq+1, current)
	}
	for _, p := range parts {
		if p.UserID == e.rot.onDeck {
			s := spoken(p.Name, p.Reading)
			if p.Level != "" {
				s += ", level " + p.Level
			}
			return s
		}
	}
	return ""
}

// WrapUp closes any unanswered turn and asks the tutor for the closing recap.
func (e *Engine) WrapUp() {
	e.mu.Lock()
	if !e.lesson {
		e.mu.Unlock()
		return
	}
	if t := e.turn; t != nil && !t.started {
		e.turn = nil
	}
	e.lastFloor = nil
	e.lesson, e.wrapping = false, true
	e.mu.Unlock()
	e.Notify()
	rule := "Do not call any tools."
	if e.isHybrid() {
		rule = "Do not write TOPIC, NEXT, or GIVE lines."
	}
	e.sendText("(Time to wrap up. " + rule + " For each student, by name, say one thing they did well today and one thing to practise before next time. Then say goodbye.)")
}

// FinishTurn lets the student whose turn it is end it from the dashboard.
// It reports whether that student had the floor.
func (e *Engine) FinishTurn(profile int64) bool {
	e.mu.Lock()
	t := e.turn
	if t == nil || profile == 0 || t.profile != profile || !t.Open {
		e.mu.Unlock()
		return false
	}
	t.done = true
	if t.started {
		e.endTurnLocked("")
	} else {
		e.endTurnLocked("(" + e.spoken(t.Name) + " passed this turn.)")
	}
	return true
}

// Skip ends the current turn now.
func (e *Engine) Skip() {
	e.mu.Lock()
	t := e.turn
	if t == nil {
		e.mu.Unlock()
		return
	}
	e.endTurnLocked("(" + e.spoken(t.Name) + " passed this turn.)")
}

// Reconfigure sends the current prompt and roster to a running session, and
// applies the speaking speed.
func (e *Engine) Reconfigure() {
	s, err := e.store.Settings()
	if err != nil {
		return
	}
	e.mu.Lock()
	if e.player != nil {
		e.player.SetSpeed(s.Live.SpeedValue())
	}
	e.mu.Unlock()
	e.send(func(sess liveSession) error {
		return sess.SendContextUpdate(genai.LiveClientContextUpdate{
			SystemInstruction: genai.NewContentFromText(e.instruction(s), genai.RoleUser),
		})
	})
}

// ---- Snapshot ----

// inCallLocked reports whether a user is still in the voice channel. Call with e.mu held.
func (e *Engine) inCallLocked(userID snowflake.ID) bool {
	if e.client == nil || e.sittingOut[userID] {
		return false
	}
	vs, ok := e.client.Caches.VoiceState(e.guildID, userID)
	return ok && vs.ChannelID != nil && *vs.ChannelID == e.channelID
}

// participants returns the students playing in the lesson: everyone in the
// voice channel except those sitting out.
func (e *Engine) participants() []Participant {
	all := e.inChannel()
	out := all[:0]
	for _, p := range all {
		if !p.Out {
			out = append(out, p)
		}
	}
	return out
}

// inChannel returns everyone in the voice channel, with Out set for those
// sitting out.
func (e *Engine) inChannel() []Participant {
	e.mu.Lock()
	client, guildID, channelID := e.client, e.guildID, e.channelID
	e.mu.Unlock()
	if client == nil {
		return nil
	}
	users, _ := e.store.Users()
	var out []Participant
	for vs := range client.Caches.VoiceStates(guildID) {
		if vs.ChannelID == nil || *vs.ChannelID != channelID || vs.UserID == client.ID() {
			continue
		}
		m, ok := client.Caches.Member(guildID, vs.UserID)
		if !ok {
			e.mu.Lock()
			m, ok = e.members[vs.UserID]
			e.mu.Unlock()
		}
		if !ok || m.User.Bot {
			continue
		}
		p := Participant{
			UserID:   vs.UserID,
			Name:     m.EffectiveName(),
			Username: m.User.Username,
			Avatar:   m.EffectiveAvatarURL(discord.WithSize(128)),
		}
		e.mu.Lock()
		p.Out = e.sittingOut[vs.UserID]
		e.mu.Unlock()
		for _, u := range users {
			if (u.Discord != "" && strings.EqualFold(u.Discord, p.Username)) || strings.EqualFold(u.Name, p.Name) {
				p.Name, p.Reading, p.Level, p.Profile = u.Name, u.Reading, u.Level, u.ID
				break
			}
		}
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
	return out
}

func (e *Engine) Snapshot() Snapshot {
	parts := e.inChannel()
	e.mu.Lock()
	defer e.mu.Unlock()
	snap := Snapshot{Status: e.status, Error: e.err, Channel: e.channel, Lesson: e.lesson, Wrapping: e.wrapping, Paused: e.paused, LessonUSD: e.lessonUSD, BotUSD: e.botUSD}
	if e.player != nil {
		snap.TutorSpeaking = e.player.Busy()
	}
	if e.turn != nil {
		t := e.turn.Turn
		snap.Turn = &t
	}
	now := time.Now()
	for i := range parts {
		parts[i].Speaking = now.Sub(e.heard[parts[i].UserID]) < speakingGlow
		parts[i].HasTurn = snap.Turn != nil && snap.Turn.UserID == parts[i].UserID
		parts[i].OnDeck = e.lesson && e.rot != nil && e.rot.onDeck == parts[i].UserID && !parts[i].HasTurn && !parts[i].Out
	}
	snap.Participants = parts
	snap.Transcript = append([]Line(nil), e.transcript...)
	snap.Topic = e.topic
	return snap
}

// logLevel reads SENSEI_LOG ("debug" shows Discord voice and DAVE detail).
func logLevel() slog.Level {
	if strings.EqualFold(os.Getenv("SENSEI_LOG"), "debug") {
		return slog.LevelDebug
	}
	return slog.LevelInfo
}

// logAudio records how much tutor audio reached Discord, to spot a stalled voice path.
func (e *Engine) logAudio(msg string) {
	e.mu.Lock()
	p, conn := e.player, e.conn
	e.mu.Unlock()
	if p == nil || conn == nil {
		return
	}
	recv, sent, queued := p.Stats()
	e.logger.Info(msg, "audio_received_ms", recv, "audio_sent_ms", sent, "audio_queued_ms", queued, "dave_ready", conn.DAVE().Ready())
}
