package web

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"time"
)

type option struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

var httpClient = &http.Client{Timeout: 10 * time.Second}

// discordGet calls the Discord REST API with the bot token.
func discordGet(token, path string, out any) error {
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, "https://discord.com/api/v10"+path, nil)
	req.Header.Set("Authorization", "Bot "+token)
	res, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("Discord returned %s", res.Status)
	}
	return json.NewDecoder(res.Body).Decode(out)
}

func listGuilds(token string) ([]option, error) {
	var out []option
	err := discordGet(token, "/users/@me/guilds", &out)
	return out, err
}

func listVoiceChannels(token, guildID string) ([]option, error) {
	var chans []struct {
		ID       string `json:"id"`
		Name     string `json:"name"`
		Type     int    `json:"type"`
		Position int    `json:"position"`
	}
	if err := discordGet(token, "/guilds/"+guildID+"/channels", &chans); err != nil {
		return nil, err
	}
	sort.Slice(chans, func(i, j int) bool { return chans[i].Position < chans[j].Position })
	var out []option
	for _, c := range chans {
		if c.Type == 2 { // GUILD_VOICE
			out = append(out, option{c.ID, c.Name})
		}
	}
	return out, nil
}
