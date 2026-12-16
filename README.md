# sensei

A Japanese tutor for Discord voice calls. Sensei joins a voice channel and runs speaking practice for a small group. It gives the floor to one student at a time, and the model hears only that student. A Datastar dashboard shows whose turn it is and lets an admin configure the tutor.

## Engines

Choose the engine in Settings → Gemini → Engine. A change applies the next time the bot starts.

| | Gemini Live | Hybrid |
|---|---|---|
| Hears the student | `gemini-4-live`, streaming audio | `gemini-4-hydrogen`, one audio clip per answer |
| Speaks | Gemini Live's own voice | Gemini Flash-Lite TTS or Fish Audio S3 Pro |
| Moves the turn | `next_turn`, `give_turn`, and `set_topic` function calls | `NEXT:`, `GIVE:`, and `TOPIC:` lines at the end of the reply |
| History | Audio, compressed when it grows | Text: each clip is replaced by what Hydrogen heard |

The hybrid costs less, because old audio is not billed again on every turn. A 12-minute lesson with one student costs about $0.15 for Hydrogen, plus about $0.06 for Fish S3 Pro speech (nothing on `s3-pro-free`). Gemini 4 bills the last 2,050 tokens of the previous request again on every call, so the cost depends mostly on the number of calls, not on the length of the lesson.

Fish Audio streams audio in about 0.4 s and has no daily request limit. Gemini Flash-Lite TTS needs about 2 s and its limit can be as low as 10 requests a minute and 100 a day.

## How a turn works

1. The app picks the next student. Everyone gets one turn per round in a shuffled order, the student who has spoken least goes first, and a student who could not answer comes back after one other turn. The next student is chosen in advance.
2. Sensei asks that student a question by name.
3. When Sensei stops talking, the bot forwards only that student's audio, after a `[Name]` label. Everyone else's audio is dropped.
4. The answer ends after the configured silence (2 s by default), when the student presses Done, when the answer time limit runs out with no speech, or when an admin skips the turn.
5. Sensei reacts. It asks one or two follow-ups on the same student's turn, then moves the turn to the next student in the same reply.

In the hybrid, the `[Name]` label also names the next student, their level, goals, and recent results, and whether the round ends with a new topic. Hydrogen can then react to one student and ask the next in one model call. The app turns its `NEXT:` line into the same `next_turn` call that Gemini Live makes, so both engines share the turn rules: the app refuses a turn change before the student has answered, and keeps the floor when Sensei's reply ends on a question to the student who just spoke.

The group talks about one topic per round. When everyone has had a turn on it, the app picks a new topic from the topic bank in Settings and avoids topics from recent lessons. Each turn saves a progress note to the student's profile, which Sensei uses later to make questions easier or harder.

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
- A Gemini API key from Google AI Studio, on the paid tier for `gemini-4-hydrogen`
- For Fish Audio speech, a Fish Audio API key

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
| `FISH_API_KEY` | none | Fish Audio key, used when Settings has no key |

Sign in as admin, open Settings, add the bot token and Gemini key, pick the server and voice channel, then press **Start bot** in the Room. To use Fish Audio, set Engine to Hybrid, set Speech to Fish Audio S3 Pro, and choose a voice and plan. `s3-pro-free` costs nothing until Fish ends it on December 31, 2026. After that, choose S3 Pro. Students sign in as guests with their name and fill in their profile. The bot matches a profile to a voice participant by Discord username, or by name when no username is set.

## Notes

- Guest sign-in has no password: anyone who knows a student's name can edit that profile.
- On the Gemini free tier, Google may use the call audio to improve its products. The paid tier does not.
- Discord does not officially support bots receiving voice. It works through disgo, but a Discord change could break it.
