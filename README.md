# sensei

A Japanese tutor for Discord voice calls. Sensei joins a voice channel and runs speaking drills with Gemini 4 Live. It gives the floor to one student at a time, and Gemini hears only that student. A Datastar dashboard shows whose turn it is and lets an admin configure the tutor.

## How a drill turn works

1. Gemini calls `next_turn` (or `give_turn(name)`). The bot picks the student who has waited longest and returns their name and profile.
2. Gemini asks that student a question.
3. When Gemini stops talking, the bot forwards only that student's audio, after an `activityStart` and a `[Name]` label. Everyone else's audio is dropped.
4. The turn ends after the configured silence, after 30 seconds of speech, after the answer time runs out with no speech, or when an admin skips it.

## Requirements

- Go 1.24 or later, with cgo
- libopus and libopusfile: `apt install libopus-dev libopusfile-dev`
- libdave **v1.1.0**, which godave v0.3.0 needs for Discord's DAVE voice encryption:

  ```sh
  git clone https://github.com/disgoorg/godave && cd godave/scripts
  ./libdave_install.sh v1.1.0
  export PKG_CONFIG_PATH="$HOME/.local/lib/pkgconfig:$PKG_CONFIG_PATH"
  export LD_LIBRARY_PATH="$HOME/.local/lib:$LD_LIBRARY_PATH"
  ```

- A Discord bot with the Connect and Speak permissions in the voice channel
- A Gemini API key from Google AI Studio

## Run

```sh
go build -o sensei ./cmd/sensei
SENSEI_ADMIN_PASSWORD=change-me ./sensei
```

| Variable | Default | |
|---|---|---|
| `SENSEI_ADDR` | `:8080` | Listen address |
| `SENSEI_DB` | `sensei.db` | SQLite file for settings and students |
| `SENSEI_ADMIN_PASSWORD` | random, printed at start | Admin sign-in |
| `GEMINI_API_KEY` | none | Gemini key, used when Settings has no key |
| `DISCORD_TOKEN` | none | Bot token, used when Settings has no token |

Sign in as admin, open Settings, add the bot token and Gemini key, pick the server and voice channel, then press **Start bot** in the Room. Students sign in as guests with their name and fill in their profile. The bot matches a profile to a voice participant by Discord username, or by name when no username is set.

## Notes

- Guest sign-in has no password: anyone who knows a student's name can edit that profile.
- On the Gemini free tier, Google may use the call audio to improve its products. The paid tier does not.
- Discord does not officially support bots receiving voice. It works through disgo, but a Discord change could break it.
