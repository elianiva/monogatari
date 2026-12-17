package tutor

import (
	"strings"
	"sync"
)

// LogBuffer keeps the last lines of log output for the dashboard.
type LogBuffer struct {
	mu    sync.Mutex
	max   int
	lines []string
	seq   int
	part  string
}

func NewLogBuffer(max int) *LogBuffer { return &LogBuffer{max: max} }

func (b *LogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	text := b.part + string(p)
	parts := strings.Split(text, "\n")
	b.part = parts[len(parts)-1]
	for _, l := range parts[:len(parts)-1] {
		b.lines = append(b.lines, l)
		b.seq++
	}
	if len(b.lines) > b.max {
		b.lines = b.lines[len(b.lines)-b.max:]
	}
	return len(p), nil
}

// Lines returns the buffered lines and a counter that grows with each line.
func (b *LogBuffer) Lines() ([]string, int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string(nil), b.lines...), b.seq
}
