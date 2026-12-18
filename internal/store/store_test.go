package store

import (
	"path/filepath"
	"testing"
	"time"
)

func open(t *testing.T, path string) *Store {
	t.Helper()
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

// Open upgrades data an older version saved: bare JLPT levels become level
// steps, and a prompt that still equals an old default becomes the new one.
func TestOpenMigratesOldData(t *testing.T) {
	path := filepath.Join(t.TempDir(), "old.db")
	old := open(t, path)
	for name, level := range map[string]string{"a": "Beginner", "b": "N4", "c": "High N3"} {
		if _, err := old.db.Exec(`INSERT INTO users(name, level) VALUES(?, ?)`, name, level); err != nil {
			t.Fatal(err)
		}
	}
	if err := old.Set(map[string]string{"prompt": pastDefaults[1]}); err != nil {
		t.Fatal(err)
	}
	_ = old.Close()

	s := open(t, path)
	users, err := s.Users()
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"a": "Low N5", "b": "Mid N4", "c": "High N3"}
	for _, u := range users {
		if u.Level != want[u.Name] {
			t.Errorf("%s: level %q, want %q", u.Name, u.Level, want[u.Name])
		}
	}
	set, err := s.Settings()
	if err != nil {
		t.Fatal(err)
	}
	if set.Prompt != DefaultPrompt {
		t.Error("an old default prompt was not upgraded")
	}
}

func TestOpenKeepsAnEditedPrompt(t *testing.T) {
	path := filepath.Join(t.TempDir(), "edited.db")
	edited := pastDefaults[1] + "\nAlways end with a joke."
	first := open(t, path)
	if err := first.Set(map[string]string{"prompt": edited}); err != nil {
		t.Fatal(err)
	}
	_ = first.Close()

	set, err := open(t, path).Settings()
	if err != nil {
		t.Fatal(err)
	}
	if set.Prompt != edited {
		t.Errorf("prompt = %q, want the admin's edit", set.Prompt)
	}
}

// The settings form sends secrets blank to keep them, but other fields blank to clear them.
func TestSetKeepsBlankSecrets(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "set.db"))
	if err := s.Set(map[string]string{"gemini_key": "g-key", "openrouter_key": "or-key", "focus": "て-form"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Set(map[string]string{"gemini_key": "  ", "openrouter_key": "", "focus": ""}); err != nil {
		t.Fatal(err)
	}
	set, err := s.Settings()
	if err != nil {
		t.Fatal(err)
	}
	if set.GeminiKey != "g-key" {
		t.Errorf("gemini key = %q, want it kept", set.GeminiKey)
	}
	if set.OpenRouterKey != "or-key" {
		t.Errorf("openrouter key = %q, want it kept", set.OpenRouterKey)
	}
	if set.Focus != "" {
		t.Errorf("focus = %q, want it cleared", set.Focus)
	}
}

// LessonNotes compares the notes' SQLite timestamps with the lesson's times as
// text, so both must use the same format and time zone.
func TestLessonNotesKeepsOnlyGradedNotesInTheLesson(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "notes.db"))
	u, err := s.UserByName("Budi")
	if err != nil {
		t.Fatal(err)
	}
	start := time.Date(2026, 3, 1, 10, 0, 0, 0, time.UTC)
	add := func(target, outcome string, at time.Time) {
		t.Helper()
		if _, err := s.db.Exec(`INSERT INTO notes(user_id, target, outcome, at) VALUES(?, ?, ?, ?)`,
			u.ID, target, outcome, at.UTC().Format(lessonTime)); err != nil {
			t.Fatal(err)
		}
	}
	add("before", "correct", start.Add(-time.Minute))
	add("during", "missed", start.Add(5*time.Minute))
	add("recap", ReviewOutcome, start.Add(6*time.Minute))
	add("after", "correct", start.Add(31*time.Minute))

	// A lesson in another time zone covers the same instants.
	jakarta := time.FixedZone("WIB", 7*3600)
	l := Lesson{Started: start.In(jakarta), Ended: start.Add(30 * time.Minute).In(jakarta)}
	notes, err := s.LessonNotes(u.ID, l)
	if err != nil {
		t.Fatal(err)
	}
	if len(notes) != 1 || notes[0].Target != "during" {
		t.Fatalf("notes = %+v, want only the graded note from the lesson", notes)
	}
}

func TestRecentTopicsKeepsTheLatest30(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "topics.db"))
	for i := range 35 {
		if err := s.AddRecentTopic(string(rune('A' + i))); err != nil {
			t.Fatal(err)
		}
	}
	got := s.RecentTopics()
	if len(got) != 30 || got[0] != "F" || got[29] != string(rune('A'+34)) {
		t.Fatalf("recent topics = %v, want the last 30, oldest first", got)
	}
}
