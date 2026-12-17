package tutor

import (
	"slices"
	"testing"
	"time"

	"github.com/disgoorg/snowflake/v2"
)

func TestRotationRounds(t *testing.T) {
	r := newRotation()
	p := []snowflake.ID{1, 2, 3, 4}
	var prev snowflake.ID
	orders := map[string]bool{}
	seq := 0
	for round := range 200 {
		seen := map[snowflake.ID]bool{}
		order := ""
		for range p {
			seq++
			deck := r.onDeck
			id, back := r.pick(p, seq)
			if back {
				t.Fatal("no one is owed")
			}
			if deck != 0 && id != deck {
				t.Fatalf("on-deck promise broken: deck %d got %d", deck, id)
			}
			if id == prev {
				t.Fatalf("same student twice in a row at seq %d", seq)
			}
			if seen[id] {
				t.Fatalf("round %d: %d twice", round, id)
			}
			seen[id] = true
			order += string(rune('0' + id))
			prev = id
		}
		orders[order] = true
	}
	if len(orders) < 8 {
		t.Fatalf("order too predictable: %d distinct orders", len(orders))
	}
}

func TestRotationQuietFirst(t *testing.T) {
	r := newRotation()
	r.talk[1], r.talk[2], r.talk[3] = 40*time.Second, 5*time.Second, 20*time.Second
	got := []snowflake.ID{}
	for s := 1; s <= 3; s++ {
		id, _ := r.pick([]snowflake.ID{1, 2, 3}, s)
		got = append(got, id)
	}
	if got[0] != 2 || got[1] != 3 || got[2] != 1 {
		t.Fatalf("want quietest first 2,3,1 got %v", got)
	}
}

func TestRotationNoOptOut(t *testing.T) {
	r := newRotation()
	p := []snowflake.ID{1, 2, 3, 4}
	a, _ := r.pick(p, 1)
	r.owed[a] = 1           // a missed turn 1
	b, back := r.pick(p, 2) // on-deck was chosen before the miss; promise kept
	if b == a || back {
		t.Fatalf("turn 2 must be someone else, got %d back=%v", b, back)
	}
	c, back := r.pick(p, 3)
	if c != a || !back {
		t.Fatalf("turn 3 must bring back %d, got %d back=%v", a, c, back)
	}
	// The second try does not use up a's place: the round still finishes with the others.
	seen := map[snowflake.ID]bool{a: true, b: true}
	for s := 4; s <= 5; s++ {
		id, _ := r.pick(p, s)
		if seen[id] {
			t.Fatalf("seq %d repeated %d before round end", s, id)
		}
		seen[id] = true
	}
}

func TestRotationSingleStudent(t *testing.T) {
	r := newRotation()
	for s := 1; s < 4; s++ {
		if id, _ := r.pick([]snowflake.ID{7}, s); id != 7 {
			t.Fatalf("lone student must keep getting turns, got %d", id)
		}
	}
}

// on_deck must name who the next pick returns, across rounds, because Sensei
// asks that student before the silent tool result arrives.
func TestOnDeckPredictsNextPick(t *testing.T) {
	r := newRotation()
	p := []snowflake.ID{1, 2, 3, 4}
	r.pick(p, 1)
	for seq := 2; seq < 30; seq++ {
		want := r.onDeck
		if got, _ := r.pick(p, seq); got != want {
			t.Fatalf("turn %d: on deck was %d but pick gave %d", seq, want, got)
		}
	}
}

// With three students, whoever ends a round must not open the next two
// turns ahead of the student who went first: Y D F | D F was the bug.
func TestRotationRoundBoundary(t *testing.T) {
	for range 200 {
		r := newRotation()
		p := []snowflake.ID{1, 2, 3}
		var order []snowflake.ID
		for s := 1; s <= 6; s++ {
			id, _ := r.pick(p, s)
			order = append(order, id)
		}
		if order[3] != order[0] {
			t.Fatalf("round 2 should open with %d, who waited longest: %v", order[0], order)
		}
	}
}

// spec/rotation.spock found this: when Sensei asks a student who already
// spoke this round instead of the one it was given, the one passed over
// must still get their turn in the round.
func TestSwapToStudentWhoSpokeKeepsTurnForPassedOver(t *testing.T) {
	r := newRotation()
	p := []snowflake.ID{1, 2, 3}
	first, _ := r.pick(p, 1)
	second, _ := r.pick(p, 2)
	r.swap(second, first) // Sensei asked first again, so second never spoke
	if !slices.Contains(r.waiting(p), second) {
		t.Fatalf("student %d was passed over but counts as called: waiting %v", second, r.waiting(p))
	}
}
