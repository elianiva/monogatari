// Command sensei runs the Japanese tutor bot and its dashboard.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/elianiva/sensei/internal/store"
	"github.com/elianiva/sensei/internal/tutor"
	"github.com/elianiva/sensei/internal/web"
)

func main() {
	addr := env("SENSEI_ADDR", ":8080")
	st, err := store.Open(env("SENSEI_DB", "sensei.db"))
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

	password := os.Getenv("SENSEI_ADMIN_PASSWORD")
	if password == "" {
		b := make([]byte, 6)
		rand.Read(b)
		password = hex.EncodeToString(b)
		slog.Warn("SENSEI_ADMIN_PASSWORD is not set; using a one-time password", "password", password)
	}

	srv, err := web.New(st, eng, password)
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
