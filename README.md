# Monogatari 物語

Japanese speaking practice for a group on a Discord voice call. One Go server runs four things behind one dashboard:

- **Story**, a sentence-ordering game played like a visual novel. An AI writes a short story for the group, each player is one character, and on your turn you order the words of your line, read it aloud, and answer a quiz about it. A game takes about 10 to 15 minutes.
- **Reading**, guided reading of a text the group brings. An AI adds furigana, word meanings, grammar notes, and translations, and each reader turns that help down as they improve.
- **Speak**, solo speaking drills. You get a prompt, speak against a timer, and the AI grades every answer strictly.
- **Sensei**, a voice tutor bot. It joins the voice channel, gives the floor to one student at a time, hears only that student, and runs a conversation lesson on one topic per round.

Students sign in once with their name and use the same profile in both. The admin configures Sensei, starts and stops the bot, and sees every lesson and log.

Go server, [Datastar](https://data-star.dev) UI, [templ](https://templ.guide) views for the game, Gemini for the tutor, and OpenRouter, Gemini, OpenCode Go, or SubQ for stories.

## Signing in

The sign-in page asks who is joining.

- **Student:** your name, how to say it (Sensei uses this reading to pronounce your name), and the room passphrase when the admin set one. A new name creates a profile.
- **Admin:** the admin password.

After you sign in, the main menu shows one tile for each page you can open. Students see the Room, their own Profile, and the Lessons they took part in. The admin also sees Students, Settings, and Logs. Five failed sign-ins from one address in 10 minutes block that address for the rest of the window.

A profile holds a name, its reading, a Discord username, goals, and a level on a 15-step scale from Low N5 to High N1. The story lobby starts at your profile level, and a level you pick there is saved to your profile.

## The Room

Lessons, stories, and readings happen at one table, the Room. Everyone with the Room open has a seat, and so does everyone in the voice call. A faded seat with a slashed headset has the page open but is not in the voice channel. The group does one thing at a time: a story or reading cannot start during a lesson, and a lesson cannot begin during a story or reading. While a story or reading is under way it takes the place of the table, and when it ends, or everyone leaves its lobby, the table comes back.

## Story game

Offline mock story, solo game, on a phone-sized screen. These screenshots predate the merge: the game now sits in the dashboard and takes your name from your profile.

<table>
<tr><td align="center" width="25%"><img src="docs/screenshots/01-join.png" alt="Join and pick a level" width="180"><br><sub>Join and pick a level</sub></td><td align="center" width="25%"><img src="docs/screenshots/11-lobby-multiplayer.png" alt="Lobby with two players" width="180"><br><sub>Lobby with two players</sub></td><td align="center" width="25%"><img src="docs/screenshots/03-generating.png" alt="The story is written" width="180"><br><sub>The story is written</sub></td><td align="center" width="25%"><img src="docs/screenshots/04-briefing.png" alt="Briefing, lines arriving" width="180"><br><sub>Briefing, lines arriving</sub></td></tr>
<tr><td align="center" width="25%"><img src="docs/screenshots/05-scene.png" alt="Your turn" width="180"><br><sub>Your turn</sub></td><td align="center" width="25%"><img src="docs/screenshots/06-reorder.png" alt="Order the words" width="180"><br><sub>Order the words</sub></td><td align="center" width="25%"><img src="docs/screenshots/07-reading.png" alt="Read it aloud" width="180"><br><sub>Read it aloud</sub></td><td align="center" width="25%"><img src="docs/screenshots/08-quiz.png" alt="Quiz" width="180"><br><sub>Quiz</sub></td></tr>
<tr><td align="center" width="25%"><img src="docs/screenshots/09-result.png" alt="Answer and explanation" width="180"><br><sub>Answer and explanation</sub></td><td align="center" width="25%"><img src="docs/screenshots/10-finished.png" alt="Wrap-up" width="180"><br><sub>Wrap-up</sub></td></tr>
</table>

### How a game works

1. **Join.** In the Room, press **Start a story**. Anyone else in the Room then sees the lobby and presses Join. Your level starts at your profile level.
2. **Ready vote.** The game starts when 2 or more players are connected and all pressed Ready, or when one player plays solo.
3. **Generation.** The server writes the story, then the full dialogue, with every line at its speaker's level.
4. **Briefing.** Each player sees a goal, one thing to teach the others, key words, and a short reading.
5. **Turns.** Strict rotation. Order the word blocks, check, read the sentence aloud, and answer a quiz. Wrong answers and wrong orders can be retried or shown, never punished.
6. **Wrap-up.** Full story, stars, missed lines, and every player's word list.

The host can turn on a **reading check** in a story lobby, before or after the quiz. On their turn the player records the sentence in the browser and submits it. Gemini 4 Hydrogen, the model the hybrid Sensei hears students with, listens to the clip and returns a score out of 100, what it heard in kana, and up to three tips in plain English, and everyone in the game sees the result. It uses the Gemini key from Settings. A player without a microphone can skip the check.

The host can switch the lobby to **Grammar**, pick one point from the N5 to N1 lists, and play JLPT-style blanks and sentence starts instead of a story. Alone in the lobby, **Play solo** gives a short narrated text at your level, played sentence by sentence with the same turn.

The **先** button at the top left of every page opens the main menu, which reaches every page and signs you out. During a story it also has how to play, show or hide furigana, leave, play again, and back to the table, which ends a finished story for everyone. The **ふ** button at the top right shows or hides furigana. Leaving during a game keeps your seat: your lines are played for you and you keep watching. The host, the first connected player and shown with a crown, can end a running game for everyone, skip a turn, or remove someone in the lobby. The admin can play too, as "Admin".

## Reading

1. **Join.** In the Room, press **Start reading**. Anyone else in the Room then presses Join.
2. **Paste.** The host pastes a Japanese text of up to 2,000 characters, and presses **Annotate**. The AI splits it into words and adds a reading for each kanji, a short meaning, a JLPT level, the grammar points, and an English translation for each sentence. Reading starts when the first sentence is ready, and the rest arrive while the group reads.
3. **Read.** Players take turns. On your turn you read the highlighted sentence aloud on the call and press **Done reading**. The host can skip a turn.
4. **Get help.** On your turn, tap a word to mark it as stuck, and everyone sees the mark. Tap it again to see its reading and meaning. Off your turn, a tap shows the meaning only to you.
5. **Recap.** Each player's sentences and lookups, the words the group looked up, and the grammar in the text. Each student's looked-up words are saved to their profile as notes to review.

Each reader picks their own help with the buttons above the text: furigana on all kanji, only on words above their level, or none, and grammar notes and the English translation on or off. The text is read aloud by the players, so there is no speech.

## Speak

Speak is for one student alone, outside the Room. Open **Speak** from the main menu, pick a drill and a level, and press **Start**. The AI writes a new prompt for that level. Press **Start** to record and **Done** to stop early. The recording also stops when the time runs out. The page keeps each answer and sends them all together after the last one, so the next prompt shows at once.

| Drill | What you do | Time |
|---|---|---|
| Talk | Answer one question in Japanese for the whole time | 30 s, 1 min, or 2 min |
| Pressure set | Say the same content three times, the 4/3/2 drill | 90 s, 60 s, then 40 s |
| Quick response | Say 6 English lines in Japanese. Each line shows only when its timer starts | 12 s at N5 to 6 s at N1 |
| Register shift | Say 6 casual sentences again in polite Japanese: です/ます at N5 and N4, 敬語 from N3 | 2 s more than quick response |
| Reproduction | Press **Listen**, hear Sensei say 2 or 3 sentences once, then say them again from memory. You never see the text until the result | About 1.6 times Sensei's audio, plus 4 s |

After the last answer, Gemini 4 Hydrogen hears all the clips together and grades them strictly. You get a score out of 100, a short verdict, scores out of 10 for grammar, vocabulary, fluency, pronunciation, and task, every mistake with its fix, what it heard next to a better version, and one thing to drill next. Reproduction uses Sensei's voice from Settings: Fish Audio when the hybrid engine uses it, otherwise Gemini TTS. The result has a player for each passage, so you can hear it again next to what you said. **Try again** repeats the same prompts and shows how your score changed. Up to 5 mistakes from each drill are saved to your profile as notes to review. Speak uses the Gemini key from Settings. Drills are kept in memory, so a restart loses a drill in progress.

## Sensei voice tutor

### Engines

Choose the engine in Settings → Gemini → Engine. A change applies the next time the bot starts.

| | Gemini Live | Hybrid |
|---|---|---|
| Hears the student | `gemini-4-live`, streaming audio | `gemini-4-hydrogen`, one audio clip per answer |
| Speaks | Gemini Live's own voice | Gemini Flash-Lite TTS or Fish Audio S3 Pro |
| Moves the turn | `next_turn`, `give_turn`, and `set_topic` function calls | `NEXT:`, `GIVE:`, and `TOPIC:` lines at the end of the reply |
| History | Audio, compressed when it grows | Text: each clip is replaced by what Hydrogen heard |

The hybrid costs less, because old audio is not billed again on every turn. A 12-minute lesson with one student costs about $0.15 for Hydrogen, plus about $0.06 for Fish S3 Pro speech. Gemini 4 bills the last 2,050 tokens of the previous request again on every call, so the cost depends mostly on the number of calls, not on the length of the lesson. The Room shows the admin a live cost meter for the lesson and for the bot session. While Hydrogen writes a reply, the Room shows everyone "Sensei is thinking…", and while the speech model makes its audio, "Sensei is about to speak…".

Fish Audio streams audio in about 0.4 s and has no daily request limit. Gemini Flash-Lite TTS needs about 2 s, and its limit can be as low as 10 requests a minute and 100 a day. If Fish fails before it sends any audio, Sensei speaks that reply with Gemini TTS.

### How a turn works

1. The app picks the next student. Everyone gets one turn per round in a shuffled order, the student who has spoken least goes first, and a student who could not answer comes back after one other turn. The next student is chosen in advance.
2. Sensei asks that student a question by name.
3. When Sensei stops talking, the bot forwards only that student's audio, after a `[Name]` label. Everyone else's audio is dropped.
4. The answer ends after the configured silence, when the student presses Done, when the answer time limit runs out with no speech, or when an admin skips the turn. A student who pauses and keeps talking gets the turn back, but only until Sensei starts thinking about the answer.
5. Sensei reacts. It asks one or two follow-ups on the same student's turn, then moves the turn to the next student in the same reply.

In the hybrid, the `[Name]` label also names the next student, their level, goals, and recent results, and whether the round ends with a new topic. Hydrogen can then react to one student and ask the next in one model call. The app turns its `NEXT:` line into the same `next_turn` call that Gemini Live makes, so both engines share the turn rules: the app refuses a turn change before the student has answered, and keeps the floor when Sensei's reply ends on a question to the student who just spoke.

The group talks about one topic per round. When everyone has had a turn on it, the app picks a new topic from the topic bank in Settings and avoids topics from recent lessons. Each turn saves a progress note to the student's profile, which Sensei uses later to make questions easier or harder.

### Running a lesson

The admin presses **Start bot** in the Room, and the bot joins the voice channel without speaking. **Begin lesson** starts the lesson and Sensei greets the group. During a lesson the admin can pause and resume, skip a turn, wrap up, or end the lesson and keep the bot in the call. When Sensei cannot answer, for example because a reply failed twice, came back empty, or its voice failed, the Room shows why until Sensei speaks again.

Tap a seat to open its menu. The admin can give that student the turn or skip it. Anyone can make their own seat sit out or join again, and the admin can do it for any seat. Sit-outs reset between lessons, and a person who joins the call during a lesson starts sitting out.

When a lesson ends, Hydrogen writes a short recap for each student, which costs about $0.003. The Lessons page lists past lessons with their transcript and recaps. Each recap's practise line becomes a review item on that student's profile. Students see only their own lessons and recaps.

## Requirements

- Go 1.27 or newer, with cgo
- libopus, libopusfile, and Discord's libdave v1.1.0, which the voice bot links against. `scripts/install-native.sh` installs them: libopus from apt, libdave into `~/.local`. Then set:

  ```sh
  export PKG_CONFIG_PATH="$HOME/.local/lib/pkgconfig" LD_LIBRARY_PATH="$HOME/.local/lib"
  ```

- [templ](https://templ.guide/quick-start/installation), only to edit the game's `*.templ` files. `make tools` installs it with the other pinned dev tools.
- For Sensei: a Discord bot with the Connect and Speak permissions in the voice channel, and a Gemini API key from Google AI Studio, on the paid tier for `gemini-4-hydrogen`. A Fish Audio API key for Fish speech.
- For stories: an [OpenRouter](https://openrouter.ai), [Google AI Studio](https://aistudio.google.com), [OpenCode Go](https://opencode.ai/docs/console/go/), or SubQ API key. Without any key the game plays a built-in mock story, which is enough to try it and work on the UI.

## Setup

```sh
git clone https://github.com/elianiva/monogatari
cd monogatari
scripts/install-native.sh
cp .env.example .env        # set ADMIN_PASSWORD and ROOM_PASSPHRASE, and add your keys
set -a; . ./.env; set +a
make run                    # http://localhost:8080
```

Sign in as admin, open Settings, add the bot token and Gemini key, and pick the server and voice channel. Students sign in with their name and fill in their profile. The bot matches a profile to a voice participant by Discord username, or by name when no username is set.

To use Fish Audio, set Engine to Hybrid, set Speech to Fish Audio S3 Pro, and choose a voice and plan. S3 Pro is the default plan. `s3-pro-free` costs nothing until Fish ends it on December 31, 2026.

| Command | What it does |
|---|---|
| `make run` | Generate templates, build, and start the server |
| `make build` | Build `bin/monogatari` |
| `make test` | Generate templates and run the tests with the race detector |
| `make tools` | Install the pinned dev tools (templ, golangci-lint, actionlint, shellcheck) |
| `make fmt` | Format with gofumpt |
| `make lint` | Check formatting and run golangci-lint |
| `make check` | Everything CI runs |
| `make generate` | Run `templ generate` |

The generated `*_templ.go` files are committed, so building does not need templ.

## Configuration

Sensei's settings, every API key, prompt, voices, and topics live in the dashboard's Settings page and are saved in the database. A key saved in Settings applies to the next story or reading without a restart. The server itself reads these environment variables. A key in the environment fills its setting only until the admin saves one.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `DB_PATH` | `monogatari.db` | SQLite file for settings, students, notes, and lessons |
| `ADMIN_PASSWORD` | random, printed at start | Admin sign-in |
| `ROOM_PASSPHRASE` | none | Fills the room passphrase until the admin saves one in Settings → Room. Students must enter it to sign in. Without one, anyone with the link can sign in as a student and start stories |
| `GEMINI_API_KEY` | none | Fills the Gemini key when Settings has none. Sensei, the reading check, Speak, and the `gemini` story provider use it. `GOOGLE_API_KEY` works too |
| `DISCORD_TOKEN` | none | Fills the bot token when Settings has none |
| `FISH_API_KEY` | none | Fills the Fish Audio key when Settings has none |
| `SENSEI_LOG` | info | `debug` logs Discord voice and DAVE detail |
| `MAX_GAMES_PER_HOUR` | `10` | Cap on stories started per hour |
| `LLM_PROVIDER` | auto | Story writer when Settings → Stories and reading → Model is Auto: `openrouter`, `gemini`, `opencode-go`, `subq`, or `custom`. Empty uses the first key saved in Settings, in that order |
| `OPENROUTER_API_KEY` | none | Fills the OpenRouter key: stories and reading through OpenRouter |
| `OPENCODE_API_KEY` | none | Fills the OpenCode Go key, on `longcat-2.5-free` by default |
| `SUBQ_API_KEY` | none | Fills the SubQ key, on SubQ Savant (`subq-savant-1.4`). `REASONING` sets its effort: `low` (default), `high`, or `max` |
| `BASE_URL` | `https://ai.naufal.work` | Fills the proxy URL for `custom`, an OpenAI-compatible proxy. `/v1` is added when missing |
| `AUTH_TOKEN` | none | Fills the proxy token for `custom`, on `gemini-3.8-flash` by default |
| `MODELS` | per provider | Comma-separated story model ids when the Settings model is Auto. Retries rotate through the list |
| `PROVIDER` | `stepfun` | OpenRouter upstream provider to pin. `off` turns pinning off |
| `REASONING` | `low` | Reasoning effort on OpenRouter. `off` omits it |
| `JUDGE` | on | `off` skips the story review call for each line. On the Gemini free tier, which allows 5 requests a minute per model, this halves the calls |
| `GRAMMAR_CACHE_DIR` | `data/grammar` | Where grammar-mode exercises are cached |

Every story and every lesson costs model calls on your keys, so set a room passphrase in Settings → Room, or `ROOM_PASSPHRASE`, before putting the app on a public address.

## How it works

- **Server-driven UI.** Each page opens an SSE stream. The Room opens three, `/sse/room` for the table, `/story/stream` for the game, and `/read/stream` for a reading, and the game stream also tells the table who has the page open. Whenever the state changes, the server re-renders that viewer's part of the page and Datastar morphs it into the DOM. Buttons send small `POST` requests. The browser holds no game or turn logic.
- **Identity.** A signed cookie holds the viewer's role and profile. The game seats each profile once, so a refresh or a second tab keeps the same seat.
- **One story room, in memory.** The game has a single global room. Its state is lost on restart. Profiles, settings, notes, and lessons are in SQLite.
- **Story generation** (`internal/game/llm.go`, `prompts/`): a plan call writes the scenario, characters, briefings, and one beat per line. A script call writes all lines in one pass. Code checks each line (furigana, chunk count for the level, one sentence, valid orders, quiz shape), then a review call checks it, and failed lines are rewritten one at a time.
- **Reading annotation** (`internal/game/reading.go`, `prompts/annotate.txt`): the text is split into sentences and annotated 5 at a time, up to 3 calls at once. Code checks that the words rebuild each sentence exactly and that every kanji has a reading, and retries a batch that fails. Without a story key, a built-in mock annotation is used.
- **Speaking drills** (`internal/game/drill.go`, `prompts/drill_*.txt`): one Hydrogen call writes the prompts, and one call with every clip grades the drill. The browser records with `record.js` and runs the timer with `drill.js`.
- **Dropouts.** If the active game player disconnects, the server plays their turn with the right answers after 8 seconds. Auto-played turns earn no stars.

### Layout

| Path | Contents |
|---|---|
| `main.go` | Starts the store, the tutor engine, and the web server |
| `internal/web/` | Dashboard: sign-in, Room, Students, Settings, Logs, Lessons, and the Room, where the Story game also plays. HTML templates, CSS (`app.css` for the dashboard, `game.css` for the game, kept apart with CSS `@scope`), Datastar |
| `internal/tutor/` | Sensei: Discord voice, turn rotation, Gemini Live and hybrid engines, Fish and Gemini speech, lesson recaps |
| `internal/store/` | SQLite: settings, profiles, notes, lessons |
| `internal/game/` | Story game, Reading, and Speak: state machines, generation, annotation, drills, grammar mode, templ views, prompts, mock story |
| `scripts/install-native.sh` | Installs libopus, libopusfile, and libdave. CI and the orb setup both run it |
| `scripts/install-tools.sh` | Installs the pinned dev tools. CI and the orb setup both run it |

## Testing

```sh
make test    # tests only
make check   # what CI runs: generated files, go.mod, format, lint, tests, scripts
```

CI (`.github/workflows/ci.yml`) runs the same checks as parallel jobs. Run `make tools` and `scripts/install-native.sh` once.

The tests cover the game's turn flow, auto-play and scoring, ready votes, host powers, the game cap, page privacy, and line checks. They also cover Sensei's turn rotation, answer endings, coaching notes, and audio stretching, the sign-in passphrase and failure limit, and the database upgrades that run when the server starts. Prompt quality and real Discord calls are not covered: play a game and read its log (**Show log** on the loading screen), or run a lesson and read the Logs page.

`spec/` holds [Spock](https://spock.leostera.dev) models of the story room, Sensei's lesson, turn rotation, and topic rounds, and the sign-in limit. Run `spock spec/` after changing one of them. Each `old_*` model keeps a fixed bug as an expected failure. CI does not run them yet.

## Deployment notes

- Run one instance and keep the process running. Restarting it drops the bot from the call and ends any story game.
- Behind a reverse proxy, turn off response buffering for `/sse/` and `/story/stream`.
- Run the proxy on the same machine or a private network. The sign-in limit trusts `X-Forwarded-For` only from such a proxy, and reads its last entry. A proxy on another public address makes everyone share one address for the limit.
- Serve over HTTPS if the app is public.

## Known limits

- A student who knows the passphrase and another student's name can sign in as that student and edit their profile.
- On the Gemini free tier, Google may use call audio to improve its products. The paid tier does not.
- Discord does not officially support bots that receive voice. It works through disgo, but a Discord change could break it.

## License

Copyright (C) 2026 elianiva

This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. It is distributed without any warranty. See [LICENSE](LICENSE).

Third-party components and their licenses are listed in [THIRD_PARTY.md](THIRD_PARTY.md).
