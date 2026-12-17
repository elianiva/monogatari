package web

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"html/template"
	"monogatari/internal/store"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/starfederation/datastar-go/datastar"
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

// attempt takes one of an address's sign-in tries, and reports false when it
// has none left. The try counts as a failure until release gives it back, so
// concurrent wrong guesses cannot all pass the check before one is counted.
func (s *Server) attempt(ip string) bool {
	s.failMu.Lock()
	defer s.failMu.Unlock()
	cut := time.Now().Add(-failWindow)
	s.fails[ip] = slices.DeleteFunc(s.fails[ip], func(t time.Time) bool { return t.Before(cut) })
	if len(s.fails[ip]) >= maxFails {
		return false
	}
	s.fails[ip] = append(s.fails[ip], time.Now())
	return true
}

// release gives back a try that was not a wrong password.
func (s *Server) release(ip string) {
	s.failMu.Lock()
	defer s.failMu.Unlock()
	if n := len(s.fails[ip]); n > 1 {
		s.fails[ip] = s.fails[ip][:n-1]
	} else {
		delete(s.fails, ip)
	}
}

// clientIP is the address of the connection. When that is a proxy on this
// machine or a private network, it is the last X-Forwarded-For entry: the
// proxy appends the address it saw, and the client can forge the entries
// before it.
func clientIP(r *http.Request) string {
	h, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		h = r.RemoteAddr
	}
	if ip := net.ParseIP(h); ip != nil && (ip.IsLoopback() || ip.IsPrivate()) {
		if f := r.Header.Get("X-Forwarded-For"); f != "" {
			parts := strings.Split(f, ",")
			return strings.TrimSpace(parts[len(parts)-1])
		}
	}
	return h
}

// sessionSecret keeps one signing key in the database so sessions survive restarts.
func sessionSecret(st *store.Store) ([]byte, error) {
	if v, err := st.Get("session_secret"); err == nil && v != "" {
		return hex.DecodeString(v)
	}
	b := make([]byte, 32)
	rand.Read(b)
	return b, st.Set(map[string]string{"session_secret": hex.EncodeToString(b)})
}

type handler func(http.ResponseWriter, *http.Request, Viewer)

func (s *Server) auth(admin bool, h handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		v, ok := s.viewer(r)
		if !ok {
			if r.Header.Get("Datastar-Request") != "" {
				_ = datastar.NewSSE(w, r).Redirect("/login")
				return
			}
			http.Redirect(w, r, "/login", http.StatusSeeOther)
			return
		}
		if admin && !v.Admin {
			http.Error(w, "Admins only", http.StatusForbidden)
			return
		}
		h(w, r, v)
	}
}

func (s *Server) loginPage(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.viewer(r); ok {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	set, err := s.store.Settings()
	s.render(w, "login", Viewer{}, err != nil || set.Passphrase != "")
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Mode     string `json:"mode"`
		Name     string `json:"name"`
		Reading  string `json:"reading"`
		Password string `json:"password"`
		Pass     string `json:"pass"`
	}
	if err := datastar.ReadSignals(r, &in); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	fail := func(msg string) {
		_ = datastar.NewSSE(w, r).PatchElements(`<p id="login-error" class="form-error">` + template.HTMLEscapeString(msg) + `</p>`)
	}
	ip := clientIP(r)
	if !s.attempt(ip) {
		fail("Too many wrong tries. Try again in a few minutes.")
		return
	}
	wrong := false
	defer func() {
		if !wrong {
			s.release(ip)
		}
	}()
	if in.Mode == "admin" {
		if subtle.ConstantTimeCompare([]byte(in.Password), []byte(s.password)) != 1 {
			wrong = true
			fail("Wrong password.")
			return
		}
		s.setSession(w, Viewer{Admin: true})
	} else {
		name := strings.TrimSpace(in.Name)
		if name == "" {
			fail("Enter your name.")
			return
		}
		set, err := s.store.Settings()
		if err != nil {
			fail(err.Error())
			return
		}
		if set.Passphrase != "" && subtle.ConstantTimeCompare([]byte(in.Pass), []byte(set.Passphrase)) != 1 {
			wrong = true
			fail("Wrong passphrase.")
			return
		}
		u, err := s.store.UserByName(name)
		if err != nil {
			fail(err.Error())
			return
		}
		if r := strings.TrimSpace(in.Reading); r != "" && r != u.Reading {
			u.Reading = r
			if err := s.store.SaveUser(u); err != nil {
				fail(err.Error())
				return
			}
			s.engine.Reconfigure()
		}
		s.setSession(w, Viewer{UserID: u.ID})
		s.engine.Notify()
	}
	_ = datastar.NewSSE(w, r).Redirect("/")
}
