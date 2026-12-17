package web

import (
	"encoding/json"
	"strings"
	"unicode"
)

// initials returns up to two letters for an avatar placeholder.
func initials(name string) string {
	var out []rune
	for _, w := range strings.Fields(name) {
		r := []rune(w)
		out = append(out, unicode.ToUpper(r[0]))
		if len(out) == 2 {
			break
		}
	}
	if len(out) == 0 {
		return "?"
	}
	return string(out)
}

// toJSON renders a value for a data-signals attribute. html/template escapes
// it for the attribute.
func toJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
