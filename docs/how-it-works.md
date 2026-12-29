# How Bloody Guitars works

This explains how a song file becomes a playable game, and where to look in the code. You don't need to know Blood or audio processing to follow it.

## The big picture

The game has two halves:

- **Blood** (`src/`) makes every decision: which notes to play, whether you hit them, how the score moves, what each frame looks like, and every word, button and box on the screen. It is compiled to WebAssembly.
- **JavaScript** (`web/host.js`) does what a browser doesn't let WebAssembly do directly: read files, decode MP3s, play sound, receive key presses, store songs and draw on the canvas.

```mermaid
flowchart TD
    file[Song file] --> decode[Browser decodes it to samples]
    decode --> analyse["Blood finds the notes<br>(chart.blood, in a worker)"]
    analyse --> chart[Chart: beats and four difficulties]
    chart --> rules["Blood runs the round<br>(round.blood)"]
    input[Keys, touch, gamepad] --> rules
    clock[Audio clock] --> rules
    rules --> draw["Blood describes each frame<br>(draw.blood)"]
    draw --> canvas[JavaScript draws it on the canvas]
    rules --> sound[JavaScript plays miss sounds]
```

Songs stay on the device unless you share them. The game works without a server; an optional one adds sharing and playing with others: see [The server](#the-server).

## From song to notes

This is `generate` in `src/chart.blood`. It runs in a background worker so the page doesn't freeze.

1. **Decode.** The browser turns the file into raw samples, and `host.js` mixes the channels down to one.
2. **Measure the frequencies.** A Fast Fourier Transform (`src/fft.blood`) works out how much of each frequency is present, about 100 times a second. The result is grouped into 48 bands from bass to treble.
3. **Find the attacks.** When a string is plucked or a drum is hit, energy jumps in some bands. Adding up those jumps gives a curve whose peaks, called *onsets*, are possible notes.
4. **Find the beat.** The curve is compared with delayed copies of itself. The delay that matches best is the time between beats, with a preference for tempos near 125 bpm. A second pass places each beat so that it lands on strong attacks while keeping steady time.
5. **Find the pitch.** For each onset, the sound just before it is subtracted from the sound just after it, leaving mostly the new note. The pitch whose first four harmonics are strongest wins.
6. **Choose notes for each difficulty.** Onsets on the beat count for more. The strongest are taken first, up to a limit for every four seconds. Louder passages have a higher limit.
7. **Pick the lanes.** A note's pitch is ranked against the notes within six seconds of it: low pitches go left, high ones right. A rising melody therefore moves right in any key. Long repeats on one lane are broken up.
8. **Add the extras.** Notes that keep ringing become holds, and the strongest become chords. About every 22 seconds, two bars become a bone-white rage phrase.

The analysis hears the whole mix, not a separate guitar track, so a chart may follow the drums or the singer. A song always gives the same chart.

### Difficulty

`levels()` in `src/chart.blood` holds the settings:

| Level | Lanes | Notes per second, at most* | Shortest gap | Chords, about |
|---|---|---|---|---|
| Easy | 3 | 1.5 | 0.40 s | none |
| Medium | 4 | 2.7 | 0.24 s | 8% |
| Hard | 5 | 4.4 | 0.14 s | 15% |
| Expert | 5 | 7.0 | 0.09 s | 22%, some with three notes |

\* The loudest passages can go 10% over this. Notes added to make chords are extra.

## Playing a round

The rules are in `src/round.blood`.

**Timing.** Notes are placed in song time, so the game must know exactly what you are hearing. The browser's audio clock is accurate but moves in small steps, so `host.js` follows it with the smoother page clock. It then subtracts the sound delay the browser reports and the player's own timing offset.

**Judging.** A press is matched to the closest waiting note in its lane:

| Distance from the note | Result | Points |
|---|---|---|
| under 35 ms | Brutal | 100 |
| under 70 ms | Bloody good | 75 |
| under 110 ms | Early or Late | 50 |
| 110 ms or more | Miss | 0 |

In tap mode, pressing the key plays the note. In strum mode you hold the right keys and strum, and a finger that lands up to 60 ms after the strum still counts.

**Streaks.** The multiplier grows by one for every 10 notes in a row, up to 4×. Holds pay extra points for as long as they are held.

**Blood** is your health. It starts at 70%, rises with each hit and falls with each miss, faster on harder levels. At zero the round ends, unless failing is turned off. A stray press also costs a little, but not when no note is near.

**Chains.** When single notes step from lane to neighbouring lane at an even pace, across at least three lanes, a line joins them: a *zig* runs right, a *zag* runs left, and a *zig-zag* does both. Hitting them sends lightning along the line, and finishing the shape without a miss sends it flying up the neck. This is only for show and doesn't change the score. `find_chains` in `src/round.blood` finds them.

**Rage.** Hitting every note of a bone-white phrase fills a quarter of the rage bar. From half full you can unleash it to double the multiplier. A full bar lasts 16 seconds.

## Drawing a frame

Blood can't touch the canvas, so it writes a list of numbers instead. Each drawing step is a code followed by its values. For example, `3, x, y` means "draw a line to x, y". The `Pen` methods in `src/draw.blood` write the list, and `replay` in `web/host.js` carries it out.

> **These two must stay in step.** If you add or change a code in one, change the other too.

Things that don't change every frame (the backdrop, crowd rows and skull notes) are drawn once, kept as images and stamped into place.

- `neck` draws the lanes and notes in perspective. A note's distance is the time left until it is due.
- `string_light` draws the beam on a pressed string.
- `chain_line`, `arc` and `finale` draw the lines and lightning of a chain.
- `wreck` breaks a missed skull in two.
- `dance` chooses the skeleton's pose from the beat, how busy the song is, misses and rage. Misses in a row make him sag, and a bad one knocks his skull off for a moment.
- `fans` moves the crowd.

If the system asks for reduced motion, the skeleton and crowd stop dancing and the string effects are simpler.

## The menu and boxes

The menu is in `src/menu.blood`. It holds the settings and the setlist, lays out and draws every part with the same `Pen`, and handles scrolling and changing keys. The score display, pause box and results are in `src/boxes.blood` and share the menu's text and scrolling.

A canvas is only a picture, so on its own it wouldn't work with the Tab key or a screen reader, and couldn't open the file picker. To fix that, Blood also gives the page a list of its controls: what each one is, its label and where it is. `syncControls` in `web/host.js` keeps an invisible HTML button or slider over each. When you use one, JavaScript passes its number to `bg_use`, and Blood decides what happens. Sometimes it asks for something only the page can do, such as opening the file picker or starting the music.

## Editing notes

`src/editor.blood` draws a flat neck that scrolls through the song, and changes the chart directly. New notes snap to a grid cut from the song's beats, so they stay in time even if the band speeds up. A note placed next to an existing one takes its exact time, because notes only make a chord if their times are equal. A click always adds, even if notes are so close that their skulls overlap. Removing has its own inputs: the right mouse button, the eraser, or Delete. Each change keeps the notes from before it, for undo.

The first change makes a copy of the song, and the original keeps its notes, its scores and its public version. Later changes go into the same copy, until you share it: then the next change makes a new copy. Changing the title of a song you shared makes a copy too. The page saves the changed chart with the copy. "Start over" throws that chart away and goes back to the notes carved from the music. A changed level loses its best score, since that was made on other notes.

## Exporting and importing

`src/export.blood` writes a song as a zip with two files: the audio, and `song.json` with the title, artist, beats and the notes of all four levels. The format belongs to this game, and other games can't read it. Reading it back gives exactly the same notes.

A zip can come from anyone, so nothing in it is trusted. The game checks that every part lies inside the file and that the notes make sense before it uses them. You can unpack a zip, edit `song.json` and pack it again.

## The built-in songs

"Coffin Polish" isn't a recording. `src/band.blood` creates it when you choose it: guitars from saw waves pushed through distortion, drums from falling tones and bursts of noise. The game then analyses it like any other song.

The other four songs were written for this game and live as text in `src/songs.blood`. A bar is a line such as `0:2 3:1 -:1`: the root for two steps, a note three semitones above for one, and a rest. Drums are a letter for each step, `x` for a stroke. `Lullaby for the Basement` also plays in the menus.

The charts are carved from the sound, as for any MP3. So changing a tune changes its notes, and its old leaderboard scores no longer compare.

## How the two halves talk

`src/web.blood` lists every function the page can call. All their names start with `bg_`. The main ones are:

| Function | What it does |
|---|---|
| `bg_analyse` | Turns samples into a chart |
| `bg_load`, `bg_start` | Loads a chart, starts a round |
| `bg_press`, `bg_release`, `bg_strum`, `bg_rage` | Passes on the player's input |
| `bg_tick` | Moves the round to the current song time |
| `bg_events` | Reports what JavaScript must act on: a clunk, muffled music, death or the end |
| `bg_finish` | Closes a round and reports a new best score to save |
| `bg_frame` | Writes the drawing list for one frame |
| `bg_use`, `bg_menu_slide` | Uses a button or slider |
| `bg_controls` | Lists the controls on screen for the page |

JavaScript lends Blood a block of memory, and Blood writes its answer there.

On each frame while you play, the page calls `bg_tick`, `bg_events` and `bg_frame`, then draws the result. Key presses are sent as they happen, with the time of the press, so a slow frame doesn't spoil your timing.

## What is saved

Everything stays in the browser, except songs you share. Added songs go in IndexedDB. Settings and best scores go in local storage. Blood writes the settings as JSON and reads them back. Each song's notes are carved once and saved with it. They are carved again only after an update of the game, unless you changed them or got them from someone. The ten best scores of each song and level are kept too. Autoplay and failed rounds don't count.

## The server

`server/` is a second Blood program. It gives out the game's files, keeps shared songs, and runs rooms. The page asks for `/api/hello` when it opens. Without an answer, it hides everything that needs the server.

**Shared songs.** The page sends one file with the title, the notes and the audio. The server names it by a hash of its content, so sharing the same song twice keeps one copy. Whoever shared it first gets a secret key, and only that key can remove it. The page checks the notes it receives before using them. The house band's songs can't be shared as they are, since every copy of the game has them; a copy with changed notes can. Every shared song is public: a search looks for each word in the titles and artists, or at the start of the id, newest songs first.

**Leaderboards.** A score stays on the device until the player posts it. The server keeps the best hundred for each song and level, one for each player. Each browser makes up a secret, which lets it replace or remove its own score; the server stores only a hash of it. Scores only compare on the same notes, so a song with changed notes has no shared leaderboard, and scores made with No fail aren't taken.

**Rooms.** Everyone plays on their own device with their own clock, so a slow connection never affects timing. About three times a second, each page sends its score, blood and finished chains, and the answer is the state of the whole room. To begin a round, the server tells everyone how long to wait.

- In a **duel**, each finished zig, zag or zig-zag strikes the other player and costs them 7% blood. The round ends when someone bleeds out or leaves, or both finish.
- In a **free-for-all**, up to eight play for the best score. Someone who bled out ranks below everyone who didn't.

A player who is silent for 10 seconds no longer holds up the round, and after 90 seconds loses their seat. Rooms live in memory, so a restart closes them. The server believes the scores it is sent, in rooms and on leaderboards, so a determined cheat could fake one.

## Changing the game

| To change | Look at |
|---|---|
| How many notes there are | `levels()` in `src/chart.blood` |
| Timing windows | `WINDOW`, `GOOD` and `BRUTAL` in `src/round.blood` |
| Points and blood | `Round.hit` and `Round.lose` in `src/round.blood` |
| The skeleton's moves | `dance` and `guitarist` in `src/draw.blood` |
| Which notes are joined into zig-zags | `find_chains` in `src/round.blood` |
| The string lights | `string_light` in `src/draw.blood`, `Round.shimmer` in `src/round.blood` |
| The built-in songs | `src/songs.blood`; the first one is in `src/band.blood` |
| The main menu and its music | `src/title.blood`; `THEME` in `web/host.js` |
| The menu | `src/menu.blood` |
| The rules of a room | `server/src/rooms.blood` |
| How much lightning hurts | `Round.wound` in `src/round.blood` |
| The score display, pause box and results | `src/boxes.blood` |

After changing Blood code:

    blood test      # runs tests/
    ./build.sh      # compiles src/ and writes web/bloody.wasm.js

Then reload `web/index.html`. The compiled code is stored as text inside `web/bloody.wasm.js` so that the page works when opened straight from disk. Don't edit that file by hand.

Changes to `web/` only need a reload.
