package tutor

import (
	"cmp"
	"fmt"
	"maps"
	"math/rand/v2"
	"monogatari/internal/store"
	"slices"
	"strings"
	"time"

	"github.com/disgoorg/snowflake/v2"
	"google.golang.org/genai"
)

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
	pend, said, names, paused := e.pendingResp, e.replyText, e.askNames, e.paused
	// The picked student lost the turn during the reply (Skip, sitting out,
	// or Give turn), so Sensei must not be told to ask them.
	lost := e.turn == nil || e.turn.Phase != "prompt"
	e.pendingResp, e.replyText, e.askNames = nil, "", nil
	e.respGen++
	e.mu.Unlock()
	if len(pend) == 0 {
		return false
	}
	if paused {
		// The lesson went on a break during the reply. The model still gets
		// the results it waits for, but none of them may make Sensei speak.
		for _, r := range pend {
			r.Scheduling = genai.FunctionResponseSchedulingSilent
			delete(r.Response, "say_now")
		}
		e.send(func(s liveSession) error {
			return s.SendToolResponse(genai.LiveToolResponseInput{FunctionResponses: pend})
		})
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
		if asked || lost {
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
	if t == nil || t.Phase != "prompt" || e.sittingOut[u.prev.UserID] {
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
	if !t.topicSeen {
		delete(e.topicHeard, t.UserID) // this turn was their only one on the topic
	}
	seen := e.topicHeard[to.UserID]
	if e.topic != "" {
		e.topicHeard[to.UserID] = true
	}
	t.UserID, t.Name, t.profile, t.topicSeen = to.UserID, to.Name, to.Profile, seen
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
	// Sensei is only told to wait for the previous student when the floor
	// goes back to them: they spoke, so their turn ended on silence or is
	// still theirs. A student who passed or timed out is owed a later try.
	p := e.prev
	floorBack := p != nil && (e.lastFloor != nil && e.lastFloor.UserID == p.UserID || e.turn != nil && e.turn.UserID == p.UserID)
	if (!ok && e.tries > 0 || ok && !said) && floorBack && e.inCallLocked(p.UserID) {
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
	seen := e.topicHeard[pick.UserID]
	if e.topic != "" {
		e.topicHeard[pick.UserID] = true
		e.topicTurns++
	}
	e.turnSeq++
	e.turn = &turnState{Turn: Turn{ID: e.turnSeq, UserID: pick.UserID, Name: pick.Name, Phase: "prompt"}, profile: pick.Profile, topicSeen: seen}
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
