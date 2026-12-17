package tutor

import (
	"sort"
	"strings"
	"time"

	"github.com/disgoorg/disgo/discord"
	"github.com/disgoorg/snowflake/v2"
)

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
	snap := Snapshot{Status: e.status, Error: e.err, Problem: e.problem, Channel: e.channel, Lesson: e.lesson, Wrapping: e.wrapping, Paused: e.paused, LessonUSD: e.lessonUSD, BotUSD: e.botUSD}
	if e.player != nil {
		snap.TutorSpeaking = e.player.Busy()
	}
	snap.Thinking, _ = e.stage.Load().(string)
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

// setProblem shows a failure in the Room until Sensei speaks again, and logs it.
func (e *Engine) setProblem(msg string, err error) {
	if err != nil {
		e.logger.Error(msg, "err", err)
		if d := err.Error(); d != "" {
			if r := []rune(d); len(r) > 160 {
				d = string(r[:160]) + "…"
			}
			msg += " (" + d + ")"
		}
	} else {
		e.logger.Warn(msg)
	}
	e.mu.Lock()
	e.problem = msg
	e.mu.Unlock()
	e.Notify()
}
