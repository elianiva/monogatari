package tutor

import (
	"cmp"
	"context"
	"fmt"
	"monogatari/internal/store"
	"strconv"
	"strings"
	"time"

	"google.golang.org/genai"
)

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
			}, func(stage string) {
				e.stage.Store(stage)
				e.Notify()
			}, e.setProblem)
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
				e.setProblem("Sensei lost the connection to Gemini and is reconnecting.", err)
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
	if who == "Sensei" {
		e.problem = "" // Sensei is answering again
	}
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

// send runs fn on the current session. The websocket allows one writer at a time.
func (e *Engine) send(fn func(liveSession) error) {
	e.sendMu.Lock()
	defer e.sendMu.Unlock()
	if e.session == nil {
		return
	}
	if err := fn(e.session); err != nil {
		go e.setProblem("Sensei did not get the last message.", err) // the caller may hold e.mu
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
