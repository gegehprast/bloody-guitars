# Bloody Guitars

A Guitar Hero style browser game written in [Blood](https://blood-lang.org/). It builds its note charts from any MP3.

## Play

Open `web/index.html` in a browser. No server is needed, and songs stay on the device unless you share them. Five songs by the house band are built in.

- **Listen:** click a song to choose and play it, and click again to stop.
- **Your name:** the game asks for it before your first round. Change it in the settings.
- **Title, artist:** change what a song is called. The box opens by itself for a file that doesn't say.
- **Edit notes:** change the notes of any level. Your changes go into a copy, so the original stays as it was.
- **Export:** saves a song with its notes, title and audio as one zip. To bring it back, here or in another browser, use **Add songs** or drop the zip on the page. No need to unpack it.

- **Scores:** the ten best scores on this device for each song and level.

With the server, you can also:

- **Share publicly:** anyone can then find, listen to and add the song with **Find songs**, by title, artist or the id after its title, like `#2a5b8b`. House songs can't be shared, but a copy with changed notes can. Opening a room with your own song shares it too. The game first says that players are responsible for what they share, and that copyrighted songs are taken down without notice.
- **Post a score** to the leaderboard for everyone. Built-in and shared songs have one, as long as their notes are unchanged.
- **Play with others:** duels and free-for-alls.

## Build

Needs Blood 0.0.26, Clang and `wasm-ld`.

    ./build.sh      # src/*.blood -> build/bloody.wasm -> web/bloody.wasm.js
    blood test

## Server

    ./build.sh server
    PORT=8080 ./build/server      # then open http://localhost:8080
    cd server && blood test

| Setting | Default | What it does |
|---|---|---|
| `PORT` | 8080 | Port to listen on |
| `DATA_DIR` | `data` | Where shared songs are kept |
| `WEB_DIR` | `web` | The game's files |
| `UPLOAD_PASSWORD` | none | If set, sharing a song needs this password. Playing and joining rooms don't |
| `MAX_SONG_MB` | 40 | Largest song, up to 200 |
| `MAX_STORE_MB` | 2000 | Room for all shared songs together |

### Deploy on Dokploy

1. Create an application from this repository, with build type **Dockerfile**.
2. Under **Advanced**, add a volume mounted at `/data`. Without it, each deploy loses the shared songs.
3. Set `UPLOAD_PASSWORD` under **Environment** to a long random one, such as from `openssl rand -hex 24`. The server doesn't limit guesses. Without a password, anyone who finds the site can store files on it.
4. Add a domain with container port 8080 and HTTPS on. Copying room invites by button needs HTTPS.
5. Don't publish the port under **Advanced > Ports**. The server speaks plain HTTP and leaves encryption to Dokploy's Traefik, because Blood's own TLS is unaudited. A published port would go around it.
6. Traefik cuts off uploads that take over 60 seconds. If players with slow connections can't share songs, raise `transport.respondingTimeouts.readTimeout` on the `websecure` entry point.

Prefer an x86-64 server: Blood's constant-time checks don't fully cover arm64.

### Look after it

- **Take a song down:** delete the files that start with its id from `DATA_DIR`, then restart. The game shows the first six characters of the id after the title. For the whole id, open `/api/songs?q=` with those six characters at the end.
- **Take a score off:** edit the song's file in `DATA_DIR/scores`. No restart needed. The number at the end of the file name is the level, from 0 (Easy) to 3 (Expert).

Run one copy only: rooms live in its memory, so a deploy or restart closes them. The machine needs an Intel Haswell, AMD Zen or newer processor, or arm64.

## Layout

For a full explanation, see [How Bloody Guitars works](docs/how-it-works.md).

- `src/chart.blood`: audio samples to notes. Onsets, tempo, beats, pitch, then frets. Tune difficulty in `levels()`.
- `src/fft.blood`: the Fourier transform behind it.
- `src/band.blood`: the house band's instruments, and its first song.
- `src/songs.blood`: its other songs, written as text.
- `src/round.blood`: judging, scoring, blood, rage and holds.
- `src/draw.blood`: all artwork, and how the guitarist (`dance`) and the crowd (`fans`) move, recorded as a list of canvas operations.
- `src/title.blood`: the main menu and the settings box.
- `src/menu.blood`: the setlist, settings and layout, and what all screens share.
- `src/boxes.blood`: the score display, pause box and results.
- `src/details.blood`: the title and artist box.
- `src/editor.blood`: the notes editor.
- `src/export.blood`: writes and reads exported songs.
- `src/online.blood`: rooms, as a player sees them.
- `src/board.blood`: leaderboards.
- `src/find.blood`: searching shared songs.
- `src/web.blood`: the functions exported to the page.
- `tests/`: one test file per module, run by `blood test`.
- `server/`: the server, a package of its own. `rooms.blood` has the rules of a room, `songs.blood` keeps and searches shared songs, `scores.blood` keeps leaderboards, `main.blood` answers requests.
- `web/host.js`: what a browser only gives JavaScript: files, audio output, input events, storage, invisible controls for the keyboard and screen readers, and replaying the drawing list.

The drawing codes in `Pen` (`src/draw.blood`) and `replay` (`web/host.js`) must stay in step.
