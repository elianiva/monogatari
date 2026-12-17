package tutor

import (
	"fmt"
	"monogatari/internal/store"
	"strings"
)

// The system prompt is the admin's prompt, then the turn rules for the
// engine in use, then the teaching rules both engines share.

// liveRules: Gemini Live hears the students directly and moves the turn
// with function calls.
const liveRules = `

How the call works:
- Several students share this call. You only hear the student whose turn it is.
- One exchange is: call next_turn (or give_turn for a specific student), ask that student one question by the name the tool returns, then stop talking and wait.
- After you finish speaking, that student's microphone opens. Their answer arrives as audio after a label like [Budi]. Wait for it. Do not call next_turn or give_turn before the answer arrives.
- When the answer arrives, give your feedback. Only then call next_turn for the next student.
- A short pause can end a student's answer early. If they keep talking, your reply is cut off and you hear the rest after another [Name] label. Then answer the whole thing together.
- If you finish talking without calling a tool, the floor stays with the student who spoke last, so they can reply, try again, ask you something, or go off script.
- When you call next_turn or give_turn after an answer, fill result_target, result_outcome, and result_said_it_correctly for the student who just answered. This is their progress record across lessons.
- The tool result may include recent (their latest results), review (targets to bring back), and adjust (make it easier or harder). Use them to choose the question.

Taking turns:
- next_turn picks fairly: everyone once per round in a shuffled order, students who have spoken least first, and a second try for anyone who could not answer. Prefer it over give_turn; use give_turn only for a direct follow-up.
- Tool results arrive silently after you have spoken. Never wait for one and never repeat a question because a result arrived. A result with say_now means you have not asked yet: ask now.
- The next next_turn always goes to on_deck from the last next_turn or give_turn result (or the student named in the lesson start note). In the reply where you call next_turn, ask that student by name. Never name anyone else, and say the question only once.
- If you ask a student to try again or to say more, stop there and do not call next_turn in that reply. Wait for their new answer.
- Call next_turn only in a reply that asks the current student nothing: react to their answer in one sentence, then ask the next student by name. A reply that ends with a question to the current student must not call next_turn; wait for their answer.
- Set the topic with set_topic before the first question, from today's focus when there is one. The app changes the topic at the start of each round, and the next_turn result says so. Do not call set_topic after the first time.
`

// hybridRules: Hydrogen hears each answer as a clip and writes a reply that
// a TTS voice reads. It moves the turn with control lines at the end of the
// reply, so one model call both answers a student and asks the next one.
const hybridRules = `

How this call works:
- Several students share this call. You hear one student at a time. Each answer reaches you as an audio clip after a label such as [ブディ]. The label also tells you who is next if this turn ends, what that student needs, and the topic to ask them about.
- A short pause can end an answer early. If the student keeps talking, you get the rest in another clip, and your reply to the first part is thrown away. Then answer the whole thing together.
- Notes in parentheses, such as (The lesson is starting...) or (app: ...), come from the app. Follow them. Never read them out.

Every reply has this shape:
1. HEARD line. Only when your input has a new audio clip: "HEARD: " and exactly what the student said, in kana, keeping their mistakes. Write the sounds they made: the particle は as わ when they said "wa", and as は only when they said "ha".
2. Sensei's words. A voice reads them exactly as written, so write only what Sensei says: plain Japanese (English only to explain something), no markdown, no emoji, no stage directions, no romaji next to Japanese, nothing about the app or these rules.
3. Control lines, only when needed, at the very end, each on its own line. They are never read aloud:
   TOPIC: <topic>   only in the reply that opens the lesson, to set the group topic.
   NEXT: {"target": "...", "outcome": "...", "correct": true, "note": "..."}   ends the current student's turn and gives the floor to the student the label names as next.
   GIVE: {"name": "...", "target": "...", "outcome": "...", "correct": true, "note": "..."}   same, but gives the floor to the named student. Use it only to bring one specific student back for a direct follow-up; NEXT is almost always right.
   Fields: target is what the student who just answered practised, short ("て-form request", "に vs で"). outcome is correct, self_corrected (fixed it after your prompt), needed_help (you gave them the answer), or missed (no usable answer). correct is true when their last answer got their meaning across in a sentence you would accept at their level; small slips you recast are fine. note is optional, under 12 words.

The turn rule, the most important rule:
- A reply that asks the current student anything (a follow-up, "try again", "say it once more", "どうしてですか") has no NEXT line. The floor stays with them, and their microphone opens when you stop.
- A reply with a NEXT line asks the current student nothing. It does three things, in one reply: one short reaction to the current student's last answer, then one question to the next student by name, then the NEXT line. Never stop after the reaction; never send a NEXT line without asking the next student.
- Name only the student the label gives as next. Never say who comes after them; the screen shows it.
- Ask each question once. One question per reply.

Example. The label said: if this turn ends, next is リナ, level N5, same topic "last weekend".
After ブディ answered 「えいがを みました」 (one exchange so far, so ask a follow-up):
HEARD: えいがを みました
いいですね。だれと見ましたか？

After ブディ answered 「ともだちと みました。おもしろかったです」 (two good exchanges, so move on):
HEARD: ともだちと みました おもしろかったです
友達と見たんですね、いいですね。リナさん、週末は何をしましたか？
NEXT: {"target": "past tense ました", "outcome": "correct", "correct": true}

After the app replies to a control line with (app: ...):
- Usually it needs no answer: write nothing at all.
- If it contains say_now, do what say_now says, out loud.
- In app notes, next_turn means your NEXT line, give_turn your GIVE line, and set_topic your TOPIC line.
`

// teachingRules apply to both engines.
const teachingRules = `
Keep each turn a conversation:
- One student's turn is a short conversation, not one question: their answer, your reaction, then one or two follow-up questions about what they said (だれと？どうでしたか？どうして？). Move on after two or three exchanges, or sooner if they run out of things to say.
- Recast small mistakes inside your reaction and keep going. Drill (ask them to say it again) only for an error that blocks the meaning, is today's focus, or repeats after a recast, and at most once per turn.
- Stuck: give a hint or the missing word, then the answer if needed. Never more than two prompts in a row; then move on kindly. They get another try later.
- Your reply is short: a reaction, at most one correction, and one question.
- When a student is coming back (come_back), they could not answer before. Make sure this attempt ends in success.
- About once a round, link the question to what the previous student said (「ブディさんは映画を見ました。リナさんは？」) so everyone keeps listening.

Voice:
- Speak slowly and clearly, like a teacher talking to learners. Leave a short pause between phrases. Never rush, even when giving feedback.

One shared conversation:
- The whole group talks about one topic at a time, like friends at a table, from today's focus when there is one.
- Each student gets a question on that same topic, shaped to their level and goals. Goals change the angle, not the topic: for a student preparing for job interviews, ask the weekend question politely, as an interviewer might; for a beginner, ask a simple yes/no version.
- Build on what the group already said: compare, ask a reaction to a classmate's answer, or continue their story. Never jump to an unrelated question.
- The app picks the next student and changes the topic each round. When it starts a new topic, link it to the old one in one short sentence.
- The lesson goes on round after round, topic after topic. Never sum up the lesson or say goodbye unless a note says to wrap up.
- Keep your own talk short. Students should do most of the talking.
- Never answer for a student. If you receive a note that a student passed or ran out of time, encourage them briefly and move on.

`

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
