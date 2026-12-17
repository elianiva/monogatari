// Command monogatari runs the story game, the Sensei voice tutor bot, and their dashboard.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"log/slog"
	"monogatari/internal/game"
	"monogatari/internal/store"
	"monogatari/internal/tutor"
	"monogatari/internal/web"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"
)

func main() {
	addr := ":" + env("PORT", "8080")
	st, err := store.Open(env("DB_PATH", "monogatari.db"))
	if err != nil {
		slog.Error("open database", "err", err)
		os.Exit(1)
	}
	defer st.Close()

	// Secrets in the environment fill the settings until the admin saves them in the dashboard.
	for envKey, setting := range map[string]string{"GEMINI_API_KEY": "gemini_key", "DISCORD_TOKEN": "discord_token", "FISH_API_KEY": "fish_key"} {
		if v := os.Getenv(envKey); v != "" {
			if cur, _ := st.Get(setting); cur == "" {
				st.Set(map[string]string{setting: v})
			}
		}
	}

	eng := tutor.New(st)
	slog.SetDefault(eng.Logger())

	// The story writer falls back to the Gemini key saved in the dashboard.
	if set, err := st.Settings(); err == nil {
		game.UseGeminiKey(set.GeminiKey)
	}
	slog.Info("story writer", "llm", game.Describe())
	if n, err := strconv.Atoi(os.Getenv("MAX_GAMES_PER_HOUR")); err == nil && n > 0 {
		game.SetMaxGames(n)
	}

	password := os.Getenv("ADMIN_PASSWORD")
	if password == "" {
		b := make([]byte, 6)
		rand.Read(b)
		password = hex.EncodeToString(b)
		slog.Warn("ADMIN_PASSWORD is not set; using a one-time password", "password", password)
	}
	passphrase := os.Getenv("ROOM_PASSPHRASE")
	if passphrase == "" {
		slog.Warn("ROOM_PASSPHRASE is not set: anyone with the link can sign in as a student")
	}

	srv, err := web.New(st, eng, password, passphrase)
	if err != nil {
		slog.Error("load templates", "err", err)
		os.Exit(1)
	}

	httpSrv := &http.Server{Addr: addr, Handler: srv.Handler()}
	go func() {
		slog.Info("dashboard listening", "addr", addr)
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			slog.Error("http server", "err", err)
			os.Exit(1)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	eng.Stop()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	httpSrv.Shutdown(ctx)
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
