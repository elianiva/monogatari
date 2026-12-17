// Command monogatari runs the story game, the Sensei voice tutor bot, and their dashboard.
package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"monogatari/internal/game"
	"monogatari/internal/store"
	"monogatari/internal/tutor"
	"monogatari/internal/web"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func main() {
	if err := run(); err != nil {
		slog.Error("monogatari", "err", err)
		os.Exit(1)
	}
}

func run() error {
	addr := ":" + env("PORT", "8080")
	st, err := store.Open(env("DB_PATH", "monogatari.db"))
	if err != nil {
		return fmt.Errorf("open database: %w", err)
	}
	defer func() { _ = st.Close() }()

	// Secrets in the environment fill the settings until the admin saves them in the dashboard.
	for envKey, setting := range map[string]string{"GEMINI_API_KEY": "gemini_key", "DISCORD_TOKEN": "discord_token", "FISH_API_KEY": "fish_key"} {
		if v := os.Getenv(envKey); v != "" {
			if cur, _ := st.Get(setting); cur == "" {
				if err := st.Set(map[string]string{setting: v}); err != nil {
					return fmt.Errorf("save %s: %w", envKey, err)
				}
			}
		}
	}

	// ROOM_PASSPHRASE fills the setting until the admin saves one, even an empty one, in the dashboard.
	if v := os.Getenv("ROOM_PASSPHRASE"); v != "" {
		if _, err := st.Get("room_passphrase"); errors.Is(err, sql.ErrNoRows) {
			if err := st.Set(map[string]string{"room_passphrase": v}); err != nil {
				return fmt.Errorf("save ROOM_PASSPHRASE: %w", err)
			}
		}
	}

	logLevel := slog.LevelInfo
	if strings.EqualFold(os.Getenv("SENSEI_LOG"), "debug") {
		logLevel = slog.LevelDebug
	}
	eng := tutor.New(st, logLevel)
	slog.SetDefault(eng.Logger())

	// The story writer falls back to the Gemini key saved in the dashboard.
	storyCfg := game.ConfigFromEnv(os.Getenv)
	if set, err := st.Settings(); err == nil {
		storyCfg.UseGeminiKey(set.GeminiKey)
	}
	// The pronunciation judge hears readings with the Gemini key saved in Settings.
	storyCfg.HearKey = func() string {
		set, _ := st.Settings()
		return set.GeminiKey
	}
	story := game.New(storyCfg)
	slog.Info("story writer", "llm", story.Writer())

	password := os.Getenv("ADMIN_PASSWORD")
	if password == "" {
		b := make([]byte, 6)
		_, _ = rand.Read(b) // never fails on Linux
		password = hex.EncodeToString(b)
		slog.Warn("ADMIN_PASSWORD is not set; using a one-time password", "password", password)
	}
	if set, err := st.Settings(); err == nil && set.Passphrase == "" {
		slog.Warn("no room passphrase: anyone with the link can sign in as a student")
	}

	srv, err := web.New(st, eng, story, password)
	if err != nil {
		return fmt.Errorf("load templates: %w", err)
	}

	httpSrv := &http.Server{Addr: addr, Handler: srv.Handler(), ReadHeaderTimeout: 10 * time.Second}
	failed := make(chan error, 1)
	go func() {
		slog.Info("dashboard listening", "addr", addr)
		if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			failed <- err
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	select {
	case err := <-failed:
		return fmt.Errorf("http server: %w", err)
	case <-stop:
	}
	eng.Stop()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return httpSrv.Shutdown(ctx)
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
