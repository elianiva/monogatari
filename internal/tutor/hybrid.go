package tutor

import (
	"bytes"
	"cmp"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"google.golang.org/genai"
)

// The hybrid engine: a text model hears each answer as one audio clip and
// writes Sensei's reply, then a TTS model speaks it. History is kept as text,
// so old audio is not billed again on every turn as it is with Live.
const (
	hybridModel   = "gemini-4-hydrogen"
	ttsModel      = "gemini-3.8-flash-lite-tts"
	hybridThink   = genai.ThinkingLevelLow // higher levels flag correct long vowels as wrong
	callWait      = 5 * time.Second        // give up on tool results the engine never sent
	heardPrefix   = "HEARD:"
	ttsSampleRate = 24000
)

// liveSession is the part of a Gemini Live session the engine uses.
// *genai.Session and *hybridSession both provide it.
type liveSession interface {
	SendRealtimeInput(genai.LiveRealtimeInput) error
	SendClientContent(genai.LiveClientContentInput) error
	SendToolResponse(genai.LiveToolResponseInput) error
	SendContextUpdate(genai.LiveClientContextUpdate) error
	Receive() (*genai.LiveServerMessage, error)
	Close() error
}

type hybridSession struct {
	client  *genai.Client
	speech  *genai.SpeechConfig
	fish    *fishVoice // speaks with Fish Audio instead of Gemini TTS when set
	logger  *slog.Logger
	onUsage func(model string, u *genai.UsageMetadata)
	onStage func(stage string)          // reports each change of stage
	problem func(msg string, err error) // reports a failure the Room should show
	ctx     context.Context
	cancel  context.CancelFunc
	out     chan *genai.LiveServerMessage

	mu          sync.Mutex
	cfg         *genai.GenerateContentConfig
	history     []*genai.Content
	recording   bool
	clip        []byte        // 16 kHz PCM of the answer being recorded
	clipParts   []*genai.Part // labels sent with it
	calls       []*genai.FunctionCall
	fakeIDs     map[string]bool // IDs added to calls that came without one
	textIDs     map[string]bool // calls made from control lines; their results go back as text
	deferred    []*genai.Part   // input that arrived while tool results were due
	deferredGen bool
	callTimer   *time.Timer
	replyID     int
	replyStop   context.CancelFunc
	audible     bool   // the current reply has sent audio
	stage       string // StageThinking, StageVoice, or "" while Sensei is quiet or talking
}

// The stages of a hybrid reply before its first audio.
const (
	StageThinking = "thinking" // Hydrogen is hearing the answer and writing the reply
	StageVoice    = "voice"    // the speech model is making the reply's audio
)

func newHybridSession(ctx context.Context, client *genai.Client, cfg *genai.GenerateContentConfig, speech *genai.SpeechConfig, fish *fishVoice,
	logger *slog.Logger, onUsage func(string, *genai.UsageMetadata), onStage func(string), problem func(string, error),
) *hybridSession {
	ctx, cancel := context.WithCancel(ctx)
	return &hybridSession{
		client: client, cfg: cfg, speech: speech, fish: fish, logger: logger, onUsage: onUsage, onStage: onStage, problem: problem,
		ctx: ctx, cancel: cancel, out: make(chan *genai.LiveServerMessage, 256), fakeIDs: map[string]bool{}, textIDs: map[string]bool{},
	}
}

func (h *hybridSession) Receive() (*genai.LiveServerMessage, error) {
	select {
	case m := <-h.out:
		return m, nil
	case <-h.ctx.Done():
		return nil, errors.New("hybrid session closed")
	}
}

func (h *hybridSession) Close() error {
	h.cancel()
	h.mu.Lock()
	h.setStageLocked("")
	h.mu.Unlock()
	return nil
}

func (h *hybridSession) setStageLocked(stage string) {
	if stage != h.stage {
		h.stage = stage
		h.onStage(stage)
	}
}

func (h *hybridSession) emit(m *genai.LiveServerMessage) {
	select {
	case h.out <- m:
	case <-h.ctx.Done():
	}
}

func (h *hybridSession) SendRealtimeInput(in genai.LiveRealtimeInput) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	switch {
	case in.ActivityStart != nil:
		h.interruptLocked() // a student talking stops Sensei, as in Live
		h.recording, h.clip, h.clipParts = true, nil, nil
	case in.ActivityEnd != nil:
		if !h.recording {
			return nil
		}
		h.recording = false
		parts := slices.Concat(h.clipParts, []*genai.Part{{InlineData: &genai.Blob{MIMEType: "audio/wav", Data: wavFile(h.clip, geminiRate)}}})
		h.clip, h.clipParts = nil, nil
		h.addUserLocked(parts, true)
	case in.Audio != nil:
		if h.recording {
			h.clip = append(h.clip, in.Audio.Data...)
		}
	case in.Text != "":
		if h.recording {
			h.clipParts = append(h.clipParts, genai.NewPartFromText(in.Text))
		} else {
			h.addUserLocked([]*genai.Part{genai.NewPartFromText(in.Text)}, false)
		}
	}
	return nil
}

func (h *hybridSession) SendClientContent(in genai.LiveClientContentInput) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	var parts []*genai.Part
	for _, c := range in.Turns {
		parts = append(parts, c.Parts...)
	}
	h.addUserLocked(parts, in.TurnComplete == nil || *in.TurnComplete)
	return nil
}

func (h *hybridSession) SendToolResponse(in genai.LiveToolResponseInput) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	gen := false
	var parts []*genai.Part
	for _, r := range in.FunctionResponses {
		if h.textIDs[r.ID] {
			// Hydrogen wrote a control line, not a function call, so it gets
			// the result as a note.
			delete(h.textIDs, r.ID)
			res, _ := json.Marshal(r.Response)
			parts = append(parts, genai.NewPartFromText("(app: "+r.Name+" result "+string(res)+")"))
			if r.Scheduling == genai.FunctionResponseSchedulingWhenIdle || r.Scheduling == genai.FunctionResponseSchedulingInterrupt {
				gen = true
			}
			continue
		}
		id := r.ID
		if h.fakeIDs[id] {
			delete(h.fakeIDs, id)
			id = ""
		}
		parts = append(parts, &genai.Part{FunctionResponse: &genai.FunctionResponse{ID: id, Name: r.Name, Response: r.Response}})
		if r.Scheduling == genai.FunctionResponseSchedulingWhenIdle || r.Scheduling == genai.FunctionResponseSchedulingInterrupt {
			gen = true
		}
	}
	h.answerCallsLocked(parts, gen)
	return nil
}

func (h *hybridSession) SendContextUpdate(in genai.LiveClientContextUpdate) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if in.SystemInstruction != nil {
		cfg := *h.cfg
		cfg.SystemInstruction = in.SystemInstruction
		h.cfg = &cfg
	}
	return nil
}

// answerCallsLocked puts tool results right after the reply that made the
// calls, as the API requires, then the input that waited for them.
func (h *hybridSession) answerCallsLocked(parts []*genai.Part, gen bool) {
	h.calls = nil
	if h.callTimer != nil {
		h.callTimer.Stop()
		h.callTimer = nil
	}
	parts = append(parts, h.deferred...)
	gen = gen || h.deferredGen
	h.deferred, h.deferredGen = nil, false
	h.history = append(h.history, &genai.Content{Role: genai.RoleUser, Parts: parts})
	if gen {
		h.replyLocked()
	}
}

func (h *hybridSession) addUserLocked(parts []*genai.Part, gen bool) {
	if len(parts) == 0 {
		return
	}
	if len(h.calls) > 0 {
		h.deferred = append(h.deferred, parts...)
		h.deferredGen = h.deferredGen || gen
		if h.callTimer == nil {
			calls := h.calls
			h.callTimer = time.AfterFunc(callWait, func() { h.giveUpOnCalls(calls) })
		}
		return
	}
	if n := len(h.history); n > 0 && h.history[n-1].Role == genai.RoleUser {
		h.history[n-1].Parts = append(h.history[n-1].Parts, parts...)
	} else {
		h.history = append(h.history, &genai.Content{Role: genai.RoleUser, Parts: parts})
	}
	if gen {
		h.replyLocked()
	}
}

func (h *hybridSession) giveUpOnCalls(calls []*genai.FunctionCall) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.calls) == 0 || h.calls[0] != calls[0] {
		return
	}
	h.logger.Warn("hybrid: tool results never came, going on without them")
	var parts []*genai.Part
	for _, c := range calls {
		id := c.ID
		if h.fakeIDs[id] {
			delete(h.fakeIDs, id)
			id = ""
		}
		parts = append(parts, &genai.Part{FunctionResponse: &genai.FunctionResponse{ID: id, Name: c.Name, Response: map[string]any{"error": "no result"}}})
	}
	h.callTimer = nil
	h.answerCallsLocked(parts, false)
}

// interruptLocked stops the reply being written or spoken.
func (h *hybridSession) interruptLocked() {
	if h.replyStop == nil {
		return
	}
	h.replyStop()
	h.replyStop, h.audible = nil, false
	h.replyID++
	h.setStageLocked("")
	go h.emit(&genai.LiveServerMessage{ServerContent: &genai.LiveServerContent{Interrupted: true}})
}

func (h *hybridSession) replyLocked() {
	if h.audible {
		h.interruptLocked() // new input while Sensei talks: stop, as Live does
	} else if h.replyStop != nil {
		h.replyStop() // still writing: start over with the new input
	}
	h.replyID++
	ctx, stop := context.WithCancel(h.ctx)
	h.replyStop = stop
	h.setStageLocked(StageThinking)
	contents := append([]*genai.Content(nil), h.history...)
	sent := map[*genai.Part]bool{}
	for _, c := range contents {
		for _, p := range c.Parts {
			sent[p] = true
		}
	}
	go h.reply(ctx, h.replyID, contents, h.cfg, sent, hasClip(sent))
}

func (h *hybridSession) reply(ctx context.Context, id int, contents []*genai.Content, cfg *genai.GenerateContentConfig, sent map[*genai.Part]bool, clip bool) {
	start := time.Now()
	var model *genai.Content
	var calls, control []*genai.FunctionCall
	var heard, speech string
	// A failed or empty reply is tried once more, so one bad response does not
	// leave the group waiting in silence. A second failure goes to the Room.
	for try := 1; ; try++ {
		var text, finish string
		var err error
		model, calls, text, finish, err = h.generate(ctx, contents, cfg)
		if ctx.Err() != nil {
			return
		}
		if err == nil {
			heard, speech = splitHeard(text)
			speech, control = splitControl(speech)
			calls = append(calls, control...)
			if speech != "" || len(calls) > 0 {
				break
			}
			err = fmt.Errorf("empty reply, finish reason %s", cmp.Or(finish, "unknown"))
		}
		if try == 2 {
			h.problem("Sensei could not answer. Ask again, or skip the turn.", err)
			h.finish(id)
			return
		}
		h.logger.Warn("hybrid: reply failed, trying again", "err", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
		}
	}
	if !clip {
		heard = "" // no audio in this request: a HEARD line would be made up
	}

	h.mu.Lock()
	if id != h.replyID {
		h.mu.Unlock()
		return
	}
	if heard != "" || speech != "" {
		// A reply with only tool calls keeps the clip, so the reply after the
		// tool results still hears it and reports what was said.
		h.textifyLocked(sent, heard)
	}
	if len(model.Parts) > 0 {
		h.history = append(h.history, model)
	}
	var emitted []*genai.FunctionCall
	for i, c := range calls {
		cc := *c
		switch {
		case slices.Contains(control, c):
			cc.ID = fmt.Sprintf("t%d-%d", id, i)
			h.textIDs[cc.ID] = true
		case cc.ID == "":
			cc.ID = fmt.Sprintf("h%d-%d", id, i)
			h.fakeIDs[cc.ID] = true
		}
		emitted = append(emitted, &cc)
	}
	h.calls = emitted
	if speech != "" {
		h.setStageLocked(StageVoice)
	}
	h.mu.Unlock()
	h.logger.Info("hybrid reply", "think_ms", time.Since(start).Milliseconds(), "heard", heard, "calls", len(calls), "control", controlSummary(control))

	if heard != "" {
		h.emit(&genai.LiveServerMessage{ServerContent: &genai.LiveServerContent{InputTranscription: &genai.Transcription{Text: heard, Finished: true}}})
	}
	if len(emitted) > 0 {
		h.emit(&genai.LiveServerMessage{ToolCall: &genai.LiveServerToolCall{FunctionCalls: emitted}})
	}
	if speech != "" {
		// One TTS request per reply: the TTS models allow few requests a
		// minute and a day, and Hydrogen writes the whole reply in one burst
		// after thinking, so splitting it into sentences saves little.
		h.emit(&genai.LiveServerMessage{ServerContent: &genai.LiveServerContent{OutputTranscription: &genai.Transcription{Text: speech, Finished: true}}})
		h.speak(ctx, id, speech, start)
		if ctx.Err() != nil {
			return
		}
	}
	h.finish(id)
}

// generate makes one Hydrogen request. It returns the reply for the history,
// its function calls, the text outside its thoughts, and the finish reason.
func (h *hybridSession) generate(ctx context.Context, contents []*genai.Content, cfg *genai.GenerateContentConfig) (*genai.Content, []*genai.FunctionCall, string, string, error) {
	model := &genai.Content{Role: genai.RoleModel}
	var calls []*genai.FunctionCall
	var usage *genai.GenerateContentResponseUsageMetadata
	var text strings.Builder
	finish := ""
	for resp, err := range h.client.Models.GenerateContentStream(ctx, hybridModel, contents, cfg) {
		if err != nil {
			return nil, nil, "", "", err
		}
		if resp.UsageMetadata != nil {
			usage = resp.UsageMetadata
		}
		if len(resp.Candidates) == 0 {
			continue
		}
		if c := resp.Candidates[0]; c.FinishReason != "" {
			finish = string(c.FinishReason)
		}
		if resp.Candidates[0].Content == nil {
			continue
		}
		for _, p := range resp.Candidates[0].Content.Parts {
			addPart(model, p)
			switch {
			case p.FunctionCall != nil:
				calls = append(calls, p.FunctionCall)
			case p.Text != "" && !p.Thought:
				text.WriteString(p.Text)
			}
		}
	}
	h.onUsage(hybridModel, liveUsage(usage))
	return model, calls, text.String(), finish, nil
}

// addPart adds a streamed part to the reply for the history. Streamed text
// arrives in pieces, and a thought signature can come alone in a part with no
// content, which the API rejects when it is sent back.
func addPart(c *genai.Content, p *genai.Part) {
	n := len(c.Parts)
	if p.Text == "" && p.FunctionCall == nil && p.InlineData == nil {
		if len(p.ThoughtSignature) > 0 && n > 0 {
			c.Parts[n-1].ThoughtSignature = p.ThoughtSignature
		}
		return
	}
	if n > 0 && p.Text != "" {
		if last := c.Parts[n-1]; last.Text != "" && last.Thought == p.Thought && len(last.ThoughtSignature) == 0 {
			last.Text += p.Text
			last.ThoughtSignature = p.ThoughtSignature
			return
		}
	}
	c.Parts = append(c.Parts, p)
}

// speak streams the TTS audio of one piece of a reply. A rate-limit error
// before any audio is retried twice.
func (h *hybridSession) speak(ctx context.Context, id int, text string, start time.Time) {
	first := true
	for try := 1; ; try++ {
		sent, err := h.speakOnce(ctx, id, text, start, &first)
		if err == nil || ctx.Err() != nil {
			return
		}
		if sent || try == 3 || !strings.Contains(err.Error(), "429") {
			h.problem("Sensei's voice failed, so the reply is only in the transcript.", err)
			return
		}
		h.logger.Warn("hybrid: speech rate-limited, retrying", "try", try)
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Duration(try) * time.Second):
		}
	}
}

func (h *hybridSession) speakOnce(ctx context.Context, id int, text string, start time.Time, first *bool) (sent bool, err error) {
	play := func(pcm []byte) {
		if *first {
			*first = false
			h.mu.Lock()
			h.audible = id == h.replyID
			if h.audible {
				h.setStageLocked("")
			}
			h.mu.Unlock()
			h.logger.Info("hybrid first audio", "after_ms", time.Since(start).Milliseconds())
		}
		sent = true
		h.emit(&genai.LiveServerMessage{ServerContent: &genai.LiveServerContent{ModelTurn: &genai.Content{Role: genai.RoleModel, Parts: []*genai.Part{
			{InlineData: &genai.Blob{MIMEType: fmt.Sprintf("audio/pcm;rate=%d", ttsSampleRate), Data: pcm}},
		}}}})
	}
	if h.fish != nil {
		err := h.fish.stream(ctx, text, play)
		if sent {
			h.onUsage(h.fish.model, fishUsage(text))
		}
		if err == nil || sent || ctx.Err() != nil {
			return sent, err
		}
		// Fish failed before any audio: speak this reply with Gemini TTS, so
		// the lesson does not go silent.
		h.logger.Warn("fish speech failed, using Gemini TTS for this reply", "err", err)
	}
	cfg := &genai.GenerateContentConfig{ResponseModalities: []string{"AUDIO"}, SpeechConfig: h.speech}
	var usage *genai.UsageMetadata
	defer func() {
		if usage != nil {
			h.onUsage(ttsModel, usage)
		}
	}()
	for resp, e := range h.client.Models.GenerateContentStream(ctx, ttsModel, genai.Text(text), cfg) {
		if e != nil {
			return sent, e
		}
		if resp.UsageMetadata != nil {
			usage = liveUsage(resp.UsageMetadata)
		}
		if len(resp.Candidates) == 0 || resp.Candidates[0].Content == nil {
			continue
		}
		for _, p := range resp.Candidates[0].Content.Parts {
			if p.InlineData == nil || len(p.InlineData.Data) == 0 {
				continue
			}
			play(p.InlineData.Data)
		}
	}
	return sent, nil
}

func (h *hybridSession) finish(id int) {
	h.mu.Lock()
	if id != h.replyID {
		h.mu.Unlock()
		return
	}
	h.replyStop, h.audible = nil, false
	h.setStageLocked("")
	h.mu.Unlock()
	h.emit(&genai.LiveServerMessage{ServerContent: &genai.LiveServerContent{TurnComplete: true}})
}

func hasClip(sent map[*genai.Part]bool) bool {
	for p := range sent {
		if p.InlineData != nil && strings.HasPrefix(p.InlineData.MIMEType, "audio/") {
			return true
		}
	}
	return false
}

// textifyLocked replaces the audio clips the model has now heard with what it
// heard, so later turns resend a few words instead of the audio.
func (h *hybridSession) textifyLocked(sent map[*genai.Part]bool, heard string) {
	var clips []*genai.Part
	for _, c := range h.history {
		for _, p := range c.Parts {
			if sent[p] && p.InlineData != nil && strings.HasPrefix(p.InlineData.MIMEType, "audio/") {
				clips = append(clips, p)
			}
		}
	}
	for i, p := range clips {
		p.InlineData = nil
		p.Text = "(spoken answer)"
		if i == len(clips)-1 && heard != "" {
			p.Text = "(spoken answer, heard as: " + heard + ")"
		}
	}
}

// liveUsage converts generateContent usage to the Live form the engine logs.
func liveUsage(u *genai.GenerateContentResponseUsageMetadata) *genai.UsageMetadata {
	if u == nil {
		return nil
	}
	return &genai.UsageMetadata{
		PromptTokenCount: u.PromptTokenCount, CachedContentTokenCount: u.CachedContentTokenCount,
		ResponseTokenCount: u.CandidatesTokenCount, ThoughtsTokenCount: u.ThoughtsTokenCount,
		ToolUsePromptTokenCount: u.ToolUsePromptTokenCount, TotalTokenCount: u.TotalTokenCount,
		PromptTokensDetails: u.PromptTokensDetails, CacheTokensDetails: u.CacheTokensDetails,
		ResponseTokensDetails: u.CandidatesTokensDetails, ToolUsePromptTokensDetails: u.ToolUsePromptTokensDetails,
	}
}

// splitControl takes the TOPIC, NEXT, and GIVE lines out of what Sensei says
// and turns them into the engine's set_topic, next_turn, and give_turn
// calls. Hydrogen moves the turn with these lines instead of function calls,
// so one reply can both answer a student and ask the next one.
func splitControl(speech string) (string, []*genai.FunctionCall) {
	var keep []string
	var topic, turn []*genai.FunctionCall
	for _, line := range strings.Split(speech, "\n") {
		t := strings.TrimLeft(strings.TrimSpace(line), "*-`> ")
		t = strings.TrimRight(t, "*` ")
		key, rest, ok := t, "", false
		if i := strings.IndexAny(t, ":："); i > 0 {
			_, size := utf8.DecodeRuneInString(t[i:])
			key, rest, ok = t[:i], t[i+size:], true
		}
		switch k := strings.ToUpper(strings.Trim(key, "*` ")); {
		case ok && k == "TOPIC":
			if topic == nil {
				topic = append(topic, &genai.FunctionCall{Name: "set_topic", Args: map[string]any{"topic": strings.Trim(strings.TrimSpace(rest), "*` \"「」")}})
			}
		case ok && (k == "NEXT" || k == "GIVE"):
			if turn == nil {
				name := "next_turn"
				if k == "GIVE" {
					name = "give_turn"
				}
				turn = append(turn, &genai.FunctionCall{Name: name, Args: controlArgs(rest)})
			}
		default:
			keep = append(keep, line)
		}
	}
	// set_topic first: next_turn reports the topic it was set to.
	return strings.TrimSpace(strings.Join(keep, "\n")), append(topic, turn...)
}

// controlArgs reads the JSON after NEXT: or GIVE: into next_turn's argument
// names. Anything it cannot read becomes no arguments, which the engine
// treats as a result left out.
func controlArgs(raw string) map[string]any {
	args := map[string]any{}
	if i, j := strings.Index(raw, "{"), strings.LastIndex(raw, "}"); i >= 0 && j > i {
		var m map[string]any
		if json.Unmarshal([]byte(raw[i:j+1]), &m) == nil {
			for k, v := range m {
				switch k {
				case "target", "outcome", "note":
					args["result_"+k] = v
				case "correct", "said_it_correctly":
					args["result_said_it_correctly"] = v
				default:
					args[k] = v // name, or names already in the result_ form
				}
			}
		}
	}
	if s, ok := args["result_said_it_correctly"].(string); ok {
		args["result_said_it_correctly"] = strings.EqualFold(s, "true")
	}
	return args
}

func controlSummary(calls []*genai.FunctionCall) string {
	var out []string
	for _, c := range calls {
		b, _ := json.Marshal(c.Args)
		out = append(out, c.Name+string(b))
	}
	return strings.Join(out, " ")
}

// splitHeard separates the HEARD line from the words Sensei speaks.
func splitHeard(text string) (heard, speech string) {
	text = strings.TrimSpace(text)
	if rest, ok := strings.CutPrefix(text, heardPrefix); ok {
		heard, speech, _ = strings.Cut(rest, "\n")
		return strings.TrimSpace(heard), strings.TrimSpace(speech)
	}
	return "", text
}

// wavFile wraps 16-bit mono PCM in a WAV header.
func wavFile(pcm []byte, rate int) []byte {
	var b bytes.Buffer
	w := func(v any) { _ = binary.Write(&b, binary.LittleEndian, v) } // writes to a bytes.Buffer cannot fail
	b.WriteString("RIFF")
	w(uint32(36 + len(pcm)))
	b.WriteString("WAVEfmt ")
	w(uint32(16))
	w(uint16(1))
	w(uint16(1))
	w(uint32(rate))
	w(uint32(rate * 2))
	w(uint16(2))
	w(uint16(16))
	b.WriteString("data")
	w(uint32(len(pcm)))
	b.Write(pcm)
	return b.Bytes()
}
