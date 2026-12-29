# Bloody Guitars

A Guitar Hero style browser game written in [Blood](https://blood-lang.org/). It builds its note charts from any MP3.

## Play

Open `web/index.html` in a browser. No server is needed, and songs never leave the device.

- **Title, artist:** change what a song is called. The box opens by itself for a file that doesn't say.
- **Edit notes:** change the notes of any level.
- **Export:** saves a song with its notes, title and audio as one zip. To bring it back, here or in another browser, use **Add songs** or drop the zip on the page. No need to unpack it.

With the server, you can also share a song by link, and play duels and free-for-alls.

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
3. Set `UPLOAD_PASSWORD` under **Environment**. Without it, anyone who finds the site can store files on it.
4. Add a domain with container port 8080 and HTTPS on. Copying links by button needs HTTPS.

Run one copy only: rooms live in its memory, so a deploy or restart closes them. The machine needs an Intel Haswell, AMD Zen or newer processor, or arm64.

## Layout

For a full explanation, see [How Bloody Guitars works](docs/how-it-works.md).

- `src/chart.blood`: audio samples to notes. Onsets, tempo, beats, pitch, then frets. Tune difficulty in `levels()`.
- `src/fft.blood`: the Fourier transform behind it.
- `src/band.blood`: synthesises the built-in song.
- `src/round.blood`: judging, scoring, blood, rage and holds.
- `src/draw.blood`: all artwork, and how the guitarist (`dance`) and the crowd (`fans`) move, recorded as a list of canvas operations.
- `src/menu.blood`: the menu: settings, setlist, layout and artwork.
- `src/boxes.blood`: the score display, pause box and results.
- `src/details.blood`: the title and artist box.
- `src/editor.blood`: the notes editor.
- `src/export.blood`: writes and reads exported songs.
- `src/online.blood`: rooms, as a player sees them.
- `src/web.blood`: the functions exported to the page.
- `tests/`: one test file per module, run by `blood test`.
- `server/`: the server, a package of its own. `rooms.blood` has the rules of a room, `songs.blood` keeps shared songs, `main.blood` answers requests.
- `web/host.js`: what a browser only gives JavaScript: files, audio output, input events, storage, invisible controls for the keyboard and screen readers, and replaying the drawing list.

The drawing codes in `Pen` (`src/draw.blood`) and `replay` (`web/host.js`) must stay in step.
