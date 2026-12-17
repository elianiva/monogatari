// Package tutor runs the Discord voice connection, the Gemini Live session,
// and the drill turns between them.
package tutor

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"monogatari/internal/store"
	"os"
	"sync"
	"sync/atomic"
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
	Problem       string // the latest failure during the lesson, such as a reply that failed; Sensei's next words clear it
	Lesson        bool   // a lesson is running
	Paused        bool
	LessonUSD     float64
	BotUSD        float64
	Wrapping      bool // Sensei is giving the closing recap
	Channel       string
	Topic         string
	TutorSpeaking bool
	Thinking      string // the hybrid reply's stage before Sensei speaks: StageThinking, StageVoice, or ""
	Participants  []Participant
	Turn          *Turn
	Transcript    []Line
}

type turnState struct {
	Turn
	profile   int64
	topicSeen bool // the student was heard on the topic before this turn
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
	problem    string // see Snapshot.Problem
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

	// stage is the hybrid reply's stage before it is heard (a string). The
	// session sets it while holding its own lock, so it does not use mu.
	stage atomic.Value
}

// New returns a stopped engine. level sets the log level; slog.LevelDebug adds
// Discord voice and DAVE detail.
func New(st *store.Store, level slog.Level) *Engine {
	logs := NewLogBuffer(400)
	return &Engine{
		store:  st,
		logs:   logs,
		logger: slog.New(slog.NewTextHandler(io.MultiWriter(os.Stderr, logs), &slog.HandlerOptions{Level: level})),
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
