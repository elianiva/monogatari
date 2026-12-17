package web

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
)

const cookieName = "sensei"

// Viewer is the signed-in person: the admin, or a guest with a profile.
type Viewer struct {
	Admin  bool
	UserID int64
}

func (s *Server) sign(v string) string {
	m := hmac.New(sha256.New, s.secret)
	m.Write([]byte(v))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

func (s *Server) setSession(w http.ResponseWriter, v Viewer) {
	role := "guest"
	if v.Admin {
		role = "admin"
	}
	val := fmt.Sprintf("%s:%d:%d", role, v.UserID, time.Now().Add(30*24*time.Hour).Unix())
	http.SetCookie(w, &http.Cookie{
		Name: cookieName, Value: val + "." + s.sign(val), Path: "/",
		HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: 30 * 24 * 3600,
	})
}

func clearSession(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: "", Path: "/", MaxAge: -1})
}

func (s *Server) viewer(r *http.Request) (Viewer, bool) {
	c, err := r.Cookie(cookieName)
	if err != nil {
		return Viewer{}, false
	}
	val, sig, ok := strings.Cut(c.Value, ".")
	if !ok || !hmac.Equal([]byte(sig), []byte(s.sign(val))) {
		return Viewer{}, false
	}
	parts := strings.Split(val, ":")
	if len(parts) != 3 {
		return Viewer{}, false
	}
	uid, _ := strconv.ParseInt(parts[1], 10, 64)
	exp, _ := strconv.ParseInt(parts[2], 10, 64)
	if time.Now().Unix() > exp {
		return Viewer{}, false
	}
	v := Viewer{Admin: parts[0] == "admin", UserID: uid}
	if !v.Admin {
		// A deleted profile ends the guest's session.
		if _, err := s.store.User(uid); err != nil {
			return Viewer{}, false
		}
	}
	return v, true
}

const (
	maxFails   = 5
	failWindow = 10 * time.Minute
)

// blocked reports whether an address failed to sign in too often lately.
func (s *Server) blocked(ip string) bool {
	s.failMu.Lock()
	defer s.failMu.Unlock()
	cut := time.Now().Add(-failWindow)
	s.fails[ip] = slices.DeleteFunc(s.fails[ip], func(t time.Time) bool { return t.Before(cut) })
	return len(s.fails[ip]) >= maxFails
}

func (s *Server) failed(ip string) {
	s.failMu.Lock()
	defer s.failMu.Unlock()
	s.fails[ip] = append(s.fails[ip], time.Now())
}

// clientIP prefers the first X-Forwarded-For entry, which the portal proxy sets.
func clientIP(r *http.Request) string {
	if f := r.Header.Get("X-Forwarded-For"); f != "" {
		return strings.TrimSpace(strings.Split(f, ",")[0])
	}
	h, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return h
}
