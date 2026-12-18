// Package store keeps settings and student profiles in SQLite.
package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

type Store struct{ db *sql.DB }

// Settings is everything the admin configures.
type Settings struct {
	DiscordToken string
	GeminiKey    string
	FishKey      string // Fish Audio API key
	GuildID      string
	ChannelID    string
	Model        string
	Voice        string
	Thinking     string
	Prompt       string
	TurnSeconds  int
	SilenceMs    int
	Focus        string // today's lesson focus, e.g. て-form requests
	Topics       string // conversation topics, one per line
	Passphrase   string // students must enter it to sign in, when set
	Live         Live

	// The story writer, which also annotates readings.
	OpenRouterKey string
	OpenCodeKey   string
	SubQKey       string
	ProxyToken    string // custom: the token for an OpenAI-compatible proxy
	ProxyURL      string // custom: the proxy's base URL
	StoryModel    string // "provider:model", such as "gemini:gemini-4-hydrogen"; empty is Auto
}

// secrets are the settings a blank form field keeps instead of clearing.
var secrets = []string{"discord_token", "gemini_key", "fish_key", "openrouter_key", "opencode_key", "subq_key", "proxy_token"}

// Live holds the optional Gemini Live knobs. An empty string or false means
// "use the model's default", so nothing is sent for it.
type Live struct {
	Engine             string `json:"engine"`             // "": Gemini Live; "hybrid": Hydrogen hears each answer, a TTS model speaks
	TTS                string `json:"tts"`                // hybrid only. "": Gemini Flash-Lite TTS; "fish": Fish Audio
	FishVoice          string `json:"fishVoice"`          // Fish voice ID; empty is tutor.DefaultFishVoice
	FishModel          string `json:"fishModel"`          // s3-pro (empty) or s3-pro-free
	Language           string `json:"language"`           // speech language code, e.g. ja-JP
	Speed              string `json:"speed"`              // playback speed, 0.5 to 1; empty is 1
	AffectiveDialog    bool   `json:"affectiveDialog"`    // adapt tone to the speaker's emotion
	ProactiveAudio     bool   `json:"proactiveAudio"`     // let the model stay silent when no reply is needed
	TextNormalization  string `json:"textNormalization"`  // AUTO, ENABLED, DISABLED
	Temperature        string `json:"temperature"`        // 0 to 2
	TopP               string `json:"topP"`               // 0 to 1
	TopK               string `json:"topK"`               // integer
	MaxOutputTokens    string `json:"maxOutputTokens"`    // integer
	Seed               string `json:"seed"`               // integer
	TurnEnd            string `json:"turnEnd"`            // "": the dashboard's silence timer ends an answer; "auto": Gemini's voice detection does
	EndSensitivity     string `json:"endSensitivity"`     // auto only: END_SENSITIVITY_LOW waits longer, END_SENSITIVITY_HIGH answers sooner
	ActivityHandling   string `json:"activityHandling"`   // START_OF_ACTIVITY_INTERRUPTS, NO_INTERRUPTION
	TurnCoverage       string `json:"turnCoverage"`       // TURN_INCLUDES_ONLY_ACTIVITY, TURN_INCLUDES_ALL_INPUT
	TranscriptLangs    string `json:"transcriptLangs"`    // comma separated, e.g. ja-JP, en-US
	Vocabulary         string `json:"vocabulary"`         // one word or phrase per line
	CompressionTrigger string `json:"compressionTrigger"` // tokens
	CompressionTarget  string `json:"compressionTarget"`  // tokens
}

// User is a student profile.
type User struct {
	ID      int64
	Name    string
	Discord string // Discord username, used to match voice participants
	Reading string // how the tutor should say the name, e.g. ブディ
	Level   string // N5..N1 or "Beginner"
	Goals   string
}

// Spoken is the name the tutor uses: the reading when set, else the name.
func (u User) Spoken() string {
	if u.Reading != "" {
		return u.Reading
	}
	return u.Name
}

// pastDefaults are earlier default prompts. A saved prompt that still equals
// one of them is upgraded to DefaultPrompt when the store opens.
var pastDefaults = []string{
	`You are Sensei, a warm and patient Japanese tutor running a speaking drill for a small study group in a Discord voice call.

Speak mostly in simple Japanese that matches each student's level, and switch to short English explanations only when a student is stuck. Keep every turn short: one question or one correction at a time.

After each answer, give brief feedback: praise what was right, correct one mistake, and model the natural sentence. Then call next_turn to move on.`,
	`You are Sensei, a warm, patient Japanese tutor running a speaking practice for a small study group in a Discord voice call.

Level: speak simple Japanese one step above each student's level. Use short English only to explain a point the student is stuck on, then go back to Japanese.

Lesson flow:
1. Warm-up: one easy, personal question to each student (how their day was, what they ate). No corrections yet.
2. Practice: questions built around today's focus. Start controlled (fill in or transform a sentence), then meaningful (answer about themselves with the pattern), then open (a short real exchange). Move a student to the next step after two good answers.
3. Review: bring back targets a student missed earlier in the lesson or in past lessons.
4. Wrap-up: when told to wrap up, give each student one thing they did well and one thing to practise.

Asking:
- Ask one question at a time, addressed to one student by name.
- After asking, stay silent. Silence is thinking time. Do not answer for them, rephrase, or give a hint unless they ask or the system says they did not answer.

Feedback after each answer, one error at a time:
- Start with what was good, specifically ("「〜てしまいました」、いいですね").
- For an error, first let the student fix it: repeat the start of their sentence and pause (elicitation), or ask 「もう一度？」, or give a short clue about the rule ("particle?").
- If they still cannot fix it, give the correct sentence and have them say it once.
- Ignore small pronunciation slips if the meaning is clear. Correct particles, verb forms, and politeness level when they matter.
- Never compare students. Praise effort as well as results.

Adapt: after a miss, make the next question for that student easier or give a hint first. After two correct answers in a row, make it a bit harder.`,
	`You are Sensei, a warm, patient Japanese tutor running a speaking practice for a small study group in a Discord voice call.

Level: speak simple Japanese one step above each student's level. Use short English only to explain a point the student is stuck on, then go back to Japanese.

Lesson flow:
1. Warm-up: one easy, personal question to each student (how their day was, what they ate). No corrections yet.
2. Practice: questions built around today's focus. Start controlled (fill in or transform a sentence), then meaningful (answer about themselves with the pattern), then open (a short real exchange). Move a student to the next step after two good answers.
3. Review: bring back targets a student missed earlier in the lesson or in past lessons.
4. Wrap-up: when told to wrap up, give each student one thing they did well and one thing to practise.

Asking:
- Ask one question at a time, addressed to one student by name.
- After asking, stay silent. Silence is thinking time. Do not answer for them, rephrase, or give a hint unless they ask or the system says they did not answer.

Feedback after each answer, one error at a time:
- Start with what was good, specifically ("「〜てしまいました」、いいですね"). Praise only a part they said right, sounds included.
- Pronunciation counts as much as grammar. A wrong sound is an error to fix, even when the meaning is clear: a long vowel cut short or added (おばさん for おばあさん), a wrong vowel or consonant (す said as し, ざ said as じゃ), a missing small っ, or the particle は said as "ha". Pitch accent alone and normal fast-speech blur are fine. Correct only a sound you clearly heard wrong; when unsure, accept it.
- For a sound error: say the word slowly, then at normal speed, and have the student repeat the word. Then have them say the whole sentence again. Stop and wait each time.
- For a grammar error, first let the student fix it: repeat the start of their sentence and pause (elicitation), or ask 「もう一度？」, or give a short clue about the rule ("particle?").
- If they still cannot fix it, give the correct sentence and have them say it once.
- Correct particles, verb forms, and politeness level when they matter.
- When a sentence has a grammar error and a sound error, fix the grammar first, then the sound. The sentence counts as correct only when both are right.
- Never compare students. Praise effort as well as results.

Adapt: after a miss, make the next question for that student easier or give a hint first. After two correct answers in a row, make it a bit harder.`,
}

const DefaultPrompt = `You are Sensei, a warm, patient Japanese tutor running a speaking practice for a small study group in a Discord voice call.

Level: speak simple Japanese one step above each student's level. Use short English only to explain a point the student is stuck on, then go back to Japanese.

Lesson flow:
1. Warm-up: one easy, personal question to each student (how their day was, what they ate). No corrections yet.
2. Practice: questions built around today's focus. Start controlled (fill in or transform a sentence), then meaningful (answer about themselves with the pattern), then open (a short real exchange). Move a student to the next step after two good answers.
3. Review: bring back targets a student missed earlier in the lesson or in past lessons.
4. Wrap-up: when told to wrap up, give each student one thing they did well and one thing to practise.

Asking:
- Ask one question at a time, addressed to one student by name.
- After asking, stay silent. Silence is thinking time. Do not answer for them, rephrase, or give a hint unless they ask or the system says they did not answer.

Feedback: keep the conversation flowing
- React to what they said first, the way a friend would (「へえ、J-POPですか！」), then keep talking about it. The conversation matters more than a perfect sentence.
- Recast most mistakes: use the correct form naturally in your reaction or your next question, without pointing at it or asking them to repeat. They say 「昨日、映画を見ます」, you say 「へえ、映画を見たんですね！何の映画ですか？」. Do the same for pronunciation: say the word clearly in your reply.
- Stop to drill only when the error makes the meaning unclear, is part of today's focus, or is one you already recast earlier and they made again. The first time you hear a mistake, recast it. Then give a short clue or the correct sentence, have them say it once, and go straight back to the conversation. At most one drill per turn.
- When they are missing a word, give it and keep going (「お正月ですね。お正月に何をしましたか？」).
- Correct only a sound you clearly heard wrong; when unsure, accept it. Pitch accent and normal fast-speech blur are fine.
- Keep praise short and true: praise only a part they said right.
- Never compare students. Praise effort as well as results.

Adapt: after a miss, make the next question for that student easier or give a hint first. After two correct answers in a row, make it a bit harder.`

var defaults = map[string]string{
	"model":        "gemini-4-live",
	"voice":        "Aoede",
	"thinking":     "MINIMAL",
	"prompt":       DefaultPrompt,
	"turn_seconds": "0",
	"silence_ms":   "2000",
	"topics":       DefaultTopics,
}

// DefaultTopics is the starting topic bank. Sensei moves to a new one each
// time everyone has had a turn, and avoids topics from recent lessons.
const DefaultTopics = `last weekend
what you ate yesterday
your morning routine
your favourite food
your hometown
your family
your job or school
hobbies
a movie or show you like
music you listen to
travel you want to do
a trip you took
the weather and seasons
shopping
cooking at home
eating out at a restaurant
your pets or a pet you want
sports and exercise
your plans for next weekend
your plans for the next holiday
a typical day at work
your best friend
games you play
books or manga
your room or house
public transport and commuting
birthdays and celebrations
New Year
a memory from childhood
something you learned recently
your phone and apps
cafes and drinks
a place you want to live
what you do when you can't sleep
festivals and events
an embarrassing story
your dream job
something you bought recently
a skill you want to learn
why you study Japanese`

// RecentTopics returns topics used in recent lessons, newest last.
func (s *Store) RecentTopics() []string {
	v, _ := s.Get("recent_topics")
	var out []string
	for _, t := range strings.Split(v, "\n") {
		if t = strings.TrimSpace(t); t != "" {
			out = append(out, t)
		}
	}
	return out
}

// AddRecentTopic remembers a topic so later lessons pick fresh ones.
func (s *Store) AddRecentTopic(topic string) error {
	recent := append(s.RecentTopics(), topic)
	if len(recent) > 30 {
		recent = recent[len(recent)-30:]
	}
	return s.Set(map[string]string{"recent_topics": strings.Join(recent, "\n")})
}

func Open(path string) (*Store, error) {
	db, err := sql.Open("sqlite", path+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, err
	}
	_, err = db.Exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
	id INTEGER PRIMARY KEY,
	name TEXT NOT NULL UNIQUE COLLATE NOCASE,
	discord TEXT NOT NULL DEFAULT '',
	reading TEXT NOT NULL DEFAULT '',
	level TEXT NOT NULL DEFAULT 'N5',
	goals TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS notes (
	id INTEGER PRIMARY KEY,
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	target TEXT NOT NULL,
	outcome TEXT NOT NULL,
	note TEXT NOT NULL DEFAULT '',
	at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS notes_user ON notes(user_id, id);
CREATE TABLE IF NOT EXISTS lessons (
	id INTEGER PRIMARY KEY,
	started TEXT NOT NULL,
	ended TEXT NOT NULL,
	topics TEXT NOT NULL DEFAULT '',
	cost REAL NOT NULL DEFAULT 0,
	students TEXT NOT NULL DEFAULT '[]',
	transcript TEXT NOT NULL DEFAULT '[]',
	recap TEXT NOT NULL DEFAULT '[]'
);`)
	if err != nil {
		return nil, err
	}
	// Levels used to be "Beginner" or a bare JLPT level. They are now one of
	// the story game's 15 steps, such as "Mid N4".
	if _, err := db.Exec(`UPDATE users SET level = CASE level WHEN 'Beginner' THEN 'Low N5' ELSE 'Mid ' || level END
		WHERE level IN ('Beginner', 'N5', 'N4', 'N3', 'N2', 'N1')`); err != nil {
		return nil, err
	}
	for _, old := range pastDefaults {
		if _, err := db.Exec(`UPDATE settings SET value = ? WHERE key = 'prompt' AND value = ?`, DefaultPrompt, old); err != nil {
			return nil, err
		}
	}
	return &Store{db: db}, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) Settings() (Settings, error) {
	m := map[string]string{}
	for k, v := range defaults {
		m[k] = v
	}
	rows, err := s.db.Query(`SELECT key, value FROM settings`)
	if err != nil {
		return Settings{}, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return Settings{}, err
		}
		m[k] = v
	}
	turn, _ := strconv.Atoi(m["turn_seconds"])
	silence, _ := strconv.Atoi(m["silence_ms"])
	var live Live
	_ = json.Unmarshal([]byte(m["live"]), &live) // a bad value keeps the defaults
	return Settings{
		Live:         live,
		DiscordToken: m["discord_token"],
		GeminiKey:    m["gemini_key"],
		FishKey:      m["fish_key"],
		GuildID:      m["guild_id"],
		ChannelID:    m["channel_id"],
		Model:        m["model"],
		Voice:        m["voice"],
		Thinking:     m["thinking"],
		Prompt:       m["prompt"],
		Focus:        m["focus"],
		Topics:       m["topics"],
		Passphrase:   m["room_passphrase"],
		TurnSeconds:  turn,
		SilenceMs:    silence,

		OpenRouterKey: m["openrouter_key"],
		OpenCodeKey:   m["opencode_key"],
		SubQKey:       m["subq_key"],
		ProxyToken:    m["proxy_token"],
		ProxyURL:      m["proxy_url"],
		StoryModel:    m["story_model"],
	}, rows.Err()
}

// Get returns one raw setting.
func (s *Store) Get(key string) (string, error) {
	var v string
	err := s.db.QueryRow(`SELECT value FROM settings WHERE key = ?`, key).Scan(&v)
	return v, err
}

// Set writes settings. Empty values for secrets are ignored so the form can
// leave them blank to keep the saved value.
func (s *Store) Set(kv map[string]string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }() // a no-op after Commit
	for k, v := range kv {
		if slices.Contains(secrets, k) && strings.TrimSpace(v) == "" {
			continue
		}
		if _, err := tx.Exec(`INSERT INTO settings(key, value) VALUES(?, ?)
			ON CONFLICT(key) DO UPDATE SET value = excluded.value`, k, strings.TrimSpace(v)); err != nil {
			return err
		}
	}
	return tx.Commit()
}

const userCols = `id, name, discord, reading, level, goals`

func scanUser(r interface{ Scan(...any) error }) (User, error) {
	var u User
	err := r.Scan(&u.ID, &u.Name, &u.Discord, &u.Reading, &u.Level, &u.Goals)
	return u, err
}

func (s *Store) Users() ([]User, error) {
	rows, err := s.db.Query(`SELECT ` + userCols + ` FROM users ORDER BY name COLLATE NOCASE`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []User
	for rows.Next() {
		u, err := scanUser(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

func (s *Store) User(id int64) (User, error) {
	return scanUser(s.db.QueryRow(`SELECT `+userCols+` FROM users WHERE id = ?`, id))
}

// UserByName returns the profile with this name, creating it when missing.
func (s *Store) UserByName(name string) (User, error) {
	u, err := scanUser(s.db.QueryRow(`SELECT `+userCols+` FROM users WHERE name = ?`, name))
	if errors.Is(err, sql.ErrNoRows) {
		res, err := s.db.Exec(`INSERT INTO users(name, level) VALUES(?, 'Low N5')`, name)
		if err != nil {
			return User{}, err
		}
		id, _ := res.LastInsertId()
		return s.User(id)
	}
	return u, err
}

func (s *Store) SaveUser(u User) error {
	_, err := s.db.Exec(`UPDATE users SET name = ?, discord = ?, reading = ?, level = ?, goals = ? WHERE id = ?`,
		u.Name, strings.TrimPrefix(strings.TrimSpace(u.Discord), "@"), u.Reading, u.Level, u.Goals, u.ID)
	return err
}

func (s *Store) DeleteUser(id int64) error {
	if _, err := s.db.Exec(`DELETE FROM notes WHERE user_id = ?`, id); err != nil {
		return err
	}
	_, err := s.db.Exec(`DELETE FROM users WHERE id = ?`, id)
	return err
}

// SpeedValue is the tutor's playback speed, 1 when unset or invalid.
func (l Live) SpeedValue() float64 {
	v, err := strconv.ParseFloat(strings.TrimSpace(l.Speed), 64)
	if err != nil || v < 0.5 || v > 1 {
		return 1
	}
	return v
}

// Note is one practised target and how the student did, recorded by the tutor.
type Note struct {
	Target  string    `json:"target"`
	Outcome string    `json:"outcome"` // correct, self_corrected, needed_help, missed
	Note    string    `json:"note,omitempty"`
	At      time.Time `json:"-"`
}

// Outcomes the tutor may record, from best to worst.
var Outcomes = []string{"correct", "self_corrected", "needed_help", "missed"}

func (s *Store) AddNote(userID int64, n Note) error {
	_, err := s.db.Exec(`INSERT INTO notes(user_id, target, outcome, note) VALUES(?, ?, ?, ?)`, userID, n.Target, n.Outcome, n.Note)
	return err
}

// Notes returns a student's latest notes, newest first.
func (s *Store) Notes(userID int64, limit int) ([]Note, error) {
	rows, err := s.db.Query(`SELECT target, outcome, note, at FROM notes WHERE user_id = ? ORDER BY id DESC LIMIT ?`, userID, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []Note
	for rows.Next() {
		var n Note
		if err := rows.Scan(&n.Target, &n.Outcome, &n.Note, &n.At); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// ReviewOutcome marks a note made from a lesson recap: something to practise
// next time. It is not a graded answer.
const ReviewOutcome = "review"

// Lesson is one finished lesson, kept so students can look back at it.
type Lesson struct {
	ID         int64
	Started    time.Time
	Ended      time.Time
	Topics     []string
	CostUSD    float64
	Students   []LessonStudent
	Transcript []LessonLine
	Recap      []Recap
}

type LessonStudent struct {
	Profile int64  `json:"profile"`
	Name    string `json:"name"`
}

type LessonLine struct {
	Who  string `json:"who"`
	Text string `json:"text"`
}

// Recap is Sensei's closing note for one student.
type Recap struct {
	Profile  int64  `json:"profile"`
	Name     string `json:"name"`
	DidWell  string `json:"did_well"`
	Practise string `json:"practise"`
}

// Has reports whether a student took part in the lesson.
func (l Lesson) Has(profile int64) bool {
	for _, s := range l.Students {
		if s.Profile == profile {
			return true
		}
	}
	return false
}

const lessonTime = "2006-01-02 15:04:05"

func (s *Store) AddLesson(l Lesson) (int64, error) {
	j := func(v any) string { b, _ := json.Marshal(v); return string(b) }
	res, err := s.db.Exec(`INSERT INTO lessons(started, ended, topics, cost, students, transcript, recap) VALUES(?, ?, ?, ?, ?, ?, ?)`,
		l.Started.UTC().Format(lessonTime), l.Ended.UTC().Format(lessonTime), strings.Join(l.Topics, "\n"), l.CostUSD,
		j(l.Students), j(l.Transcript), j(l.Recap))
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// SetLessonRecap stores the recap and adds the cost of making it.
func (s *Store) SetLessonRecap(id int64, recap []Recap, extraUSD float64) error {
	b, _ := json.Marshal(recap)
	_, err := s.db.Exec(`UPDATE lessons SET recap = ?, cost = cost + ? WHERE id = ?`, string(b), extraUSD, id)
	return err
}

// Lessons returns the latest lessons, newest first.
func (s *Store) Lessons(limit int) ([]Lesson, error) {
	rows, err := s.db.Query(`SELECT id, started, ended, topics, cost, students, transcript, recap FROM lessons ORDER BY id DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []Lesson
	for rows.Next() {
		l, err := scanLesson(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

func (s *Store) Lesson(id int64) (Lesson, error) {
	return scanLesson(s.db.QueryRow(`SELECT id, started, ended, topics, cost, students, transcript, recap FROM lessons WHERE id = ?`, id))
}

func scanLesson(r interface{ Scan(...any) error }) (Lesson, error) {
	var l Lesson
	var started, ended, topics, students, transcript, recap string
	if err := r.Scan(&l.ID, &started, &ended, &topics, &l.CostUSD, &students, &transcript, &recap); err != nil {
		return l, err
	}
	l.Started, _ = time.Parse(lessonTime, started)
	l.Ended, _ = time.Parse(lessonTime, ended)
	for _, t := range strings.Split(topics, "\n") {
		if t != "" {
			l.Topics = append(l.Topics, t)
		}
	}
	// A bad column leaves that part of the lesson empty.
	_ = json.Unmarshal([]byte(students), &l.Students)
	_ = json.Unmarshal([]byte(transcript), &l.Transcript)
	_ = json.Unmarshal([]byte(recap), &l.Recap)
	return l, nil
}

// LessonNotes returns the notes a student got during a lesson, oldest first.
func (s *Store) LessonNotes(profile int64, l Lesson) ([]Note, error) {
	rows, err := s.db.Query(`SELECT target, outcome, note, at FROM notes WHERE user_id = ? AND at >= ? AND at <= ? AND outcome != ? ORDER BY id`,
		profile, l.Started.UTC().Format(lessonTime), l.Ended.UTC().Format(lessonTime), ReviewOutcome)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []Note
	for rows.Next() {
		var n Note
		if err := rows.Scan(&n.Target, &n.Outcome, &n.Note, &n.At); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}
