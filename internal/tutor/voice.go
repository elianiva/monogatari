package tutor

import (
	"time"

	"github.com/disgoorg/disgo/voice"
	"github.com/disgoorg/snowflake/v2"
	"google.golang.org/genai"
	"gopkg.in/hraban/opus.v2"
)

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
	// Only during a lesson: in the closing recap no turn opens again. Once
	// Sensei is thinking or answering, the turn stays closed: taking it back
	// would throw away that reply, and a student who keeps talking could stop
	// every reply and never let the turn end.
	thinking, _ := e.stage.Load().(string)
	if t == nil && e.lesson && !e.replying && thinking == "" && (e.player == nil || !e.player.Busy()) && e.ended != nil && e.ended.UserID == userID && now.Sub(e.endedAt) < resumeWindow && e.loudRun[userID] >= resumeFrames {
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
