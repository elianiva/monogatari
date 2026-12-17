package web

import (
	"context"
	"log/slog"
	"monogatari/internal/game"
	"monogatari/internal/store"
	"monogatari/internal/tutor"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func newTestServer(t *testing.T, passphrase string) http.Handler {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	srv, err := New(st, tutor.New(st, slog.LevelInfo), game.New(game.Config{}), "admin-pass", passphrase)
	if err != nil {
		t.Fatal(err)
	}
	return srv.Handler()
}

// signIn posts the sign-in form from addr and reports whether it set a session.
func signIn(h http.Handler, addr, body string) bool {
	req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/login", strings.NewReader(body))
	req.Header.Set("Datastar-Request", "true")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Forwarded-For", addr)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	for _, c := range rec.Result().Cookies() {
		if c.Name == cookieName && c.Value != "" {
			return true
		}
	}
	return false
}

func TestStudentSignInNeedsPassphrase(t *testing.T) {
	h := newTestServer(t, "sesame")
	if signIn(h, "1.1.1.1", `{"mode":"guest","name":"Budi","pass":"wrong"}`) {
		t.Fatal("wrong passphrase signed in")
	}
	if signIn(h, "1.1.1.1", `{"mode":"guest","name":"Budi"}`) {
		t.Fatal("missing passphrase signed in")
	}
	if !signIn(h, "1.1.1.1", `{"mode":"guest","name":"Budi","pass":"sesame"}`) {
		t.Fatal("correct passphrase did not sign in")
	}
	if !signIn(newTestServer(t, ""), "1.1.1.1", `{"mode":"guest","name":"Budi"}`) {
		t.Fatal("no passphrase set, but sign-in failed")
	}
}

func TestSignInBruteForceLimit(t *testing.T) {
	h := newTestServer(t, "sesame")
	for range maxFails - 1 {
		signIn(h, "9.9.9.9", `{"mode":"guest","name":"Budi","pass":"nope"}`)
	}
	// Admin and student failures share the limit.
	signIn(h, "9.9.9.9", `{"mode":"admin","password":"nope"}`)
	if signIn(h, "9.9.9.9", `{"mode":"admin","password":"admin-pass"}`) {
		t.Fatal("correct password accepted after too many failures from one address")
	}
	if !signIn(h, "8.8.8.8", `{"mode":"guest","name":"Budi","pass":"sesame"}`) {
		t.Fatal("another address should not be blocked")
	}
}
