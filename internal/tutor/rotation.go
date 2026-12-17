package tutor

import (
	"maps"
	"math/rand/v2"
	"slices"
	"time"

	"github.com/disgoorg/snowflake/v2"
)

// rotation decides who next_turn calls on. It follows classroom practice for
// fair, low-anxiety calling:
//   - Shuffled rounds: everyone present gets one turn per round, in an order
//     that is not predictable, so nobody tunes out after their turn.
//   - Within a round, whoever has spoken least goes first, so quiet students
//     get as much talk time as confident ones.
//   - No opt out: a student who could not answer comes back after one other
//     turn, to finish with a success.
//   - On deck: the next student is chosen in advance and announced, so they
//     get thinking time (warm calling). The choice is kept when it comes due.
type rotation struct {
	round  int
	called map[snowflake.ID]bool
	talk   map[snowflake.ID]time.Duration
	owed   map[snowflake.ID]int // turn number of the missed turn
	onDeck snowflake.ID
	recent []snowflake.ID // latest picks, newest last
	rnd    *rand.Rand
}

func newRotation() *rotation {
	return &rotation{
		round:  1,
		called: map[snowflake.ID]bool{},
		talk:   map[snowflake.ID]time.Duration{},
		owed:   map[snowflake.ID]int{},
		rnd:    rand.New(rand.NewPCG(rand.Uint64(), rand.Uint64())),
	}
}

// next returns who should take turn number seq, without changing state.
// exclude is the student who has the turn just before it.
func (r *rotation) next(present []snowflake.ID, seq int, exclude snowflake.ID) (id snowflake.ID, comeBack bool) {
	// A student owed a second try comes back once someone else has gone.
	best, bestAt := snowflake.ID(0), 0
	for _, p := range present {
		if at, ok := r.owed[p]; ok && p != exclude && seq-at >= 2 && (best == 0 || at < bestAt) {
			best, bestAt = p, at
		}
	}
	if best != 0 {
		return best, true
	}
	var cands []snowflake.ID
	for _, p := range present {
		if !r.called[p] && p != exclude {
			cands = append(cands, p)
		}
	}
	if len(cands) == 0 { // the round is over, so start a new one
		for _, p := range present {
			if p != exclude {
				cands = append(cands, p)
			}
		}
	}
	if !slices.ContainsFunc(present, func(p snowflake.ID) bool { return r.called[p] }) {
		// A new round: whoever spoke at the end of the last one waits, so
		// nobody gets two turns close together while another student waits.
		k := (len(present) + 1) / 2
		recent := r.recent[max(0, len(r.recent)-k):]
		if early := slices.DeleteFunc(slices.Clone(cands), func(p snowflake.ID) bool { return slices.Contains(recent, p) }); len(early) > 0 {
			cands = early
		}
	}
	if len(cands) == 0 {
		if slices.Contains(present, exclude) {
			return exclude, false // only one student in the call
		}
		return 0, false
	}
	r.rnd.Shuffle(len(cands), func(i, j int) { cands[i], cands[j] = cands[j], cands[i] })
	slices.SortStableFunc(cands, func(a, b snowflake.ID) int { return int(r.talk[a] - r.talk[b]) })
	return cands[0], false
}

// pick chooses who takes turn number seq, records it, and picks who is on deck.
func (r *rotation) pick(present []snowflake.ID, seq int) (id snowflake.ID, comeBack bool) {
	if slices.Contains(present, r.onDeck) {
		id = r.onDeck
		_, comeBack = r.owed[id]
	} else {
		id, comeBack = r.next(present, seq, 0)
	}
	if id == 0 {
		return 0, false
	}
	r.took(id, present)
	r.onDeck, _ = r.next(present, seq+1, id)
	if r.onDeck == id {
		r.onDeck = 0
	}
	return id, comeBack
}

// took records that a student got the floor through the rotation.
func (r *rotation) took(id snowflake.ID, present []snowflake.ID) {
	r.recent = append(r.recent, id)
	if len(r.recent) > 16 {
		r.recent = r.recent[1:]
	}
	if _, ok := r.owed[id]; ok {
		delete(r.owed, id) // a second try does not use up their turn in the round
		return
	}
	r.called[id] = true
	if !slices.ContainsFunc(present, func(p snowflake.ID) bool { return !r.called[p] }) {
		// Everyone has gone, so the next pick opens a new round.
		r.called = map[snowflake.ID]bool{}
		r.round++
	}
}

// swap records that the turn the rotation gave to from went to to instead,
// because the tutor asked to by name.
func (r *rotation) swap(from, to snowflake.ID) {
	if n := len(r.recent); n > 0 && r.recent[n-1] == from {
		r.recent[n-1] = to
	}
	if r.called[from] {
		// from never spoke, so they keep their turn this round, even when
		// to has already had theirs.
		delete(r.called, from)
		r.called[to] = true
	}
	if r.onDeck == to || r.onDeck == 0 {
		r.onDeck = from // the student who was passed over goes next
	}
}

// clone copies the rotation, so a turn change can be undone.
func (r *rotation) clone() *rotation {
	c := *r
	c.called = maps.Clone(r.called)
	c.talk = maps.Clone(r.talk)
	c.owed = maps.Clone(r.owed)
	c.recent = slices.Clone(r.recent)
	return &c
}

// waiting lists who has not had a turn yet this round.
func (r *rotation) waiting(present []snowflake.ID) []snowflake.ID {
	var out []snowflake.ID
	for _, p := range present {
		if !r.called[p] {
			out = append(out, p)
		}
	}
	return out
}
