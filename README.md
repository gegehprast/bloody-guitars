# Bloody Guitars

A Guitar Hero style browser game written in [Blood](https://blood-lang.org/). It builds its note charts from any MP3.

## Play

Open `web/index.html` in a browser. No server is needed, and songs never leave the device.

## Build

Needs Blood 0.0.26, Clang and `wasm-ld`.

    ./build.sh      # src/*.blood -> build/bloody.wasm -> web/bloody.wasm.js
    blood test

## Layout

For a full explanation, see [How Bloody Guitars works](docs/how-it-works.md).

- `src/chart.blood`: audio samples to notes. Onsets, tempo, beats, pitch, then frets. Tune difficulty in `levels()`.
- `src/fft.blood`: the Fourier transform behind it.
- `src/band.blood`: synthesises the built-in song.
- `src/round.blood`: judging, scoring, blood, rage and holds.
- `src/draw.blood`: all artwork, and how the guitarist (`dance`) and the crowd (`fans`) move, recorded as a list of canvas operations.
- `src/menu.blood`: the menu: settings, setlist, layout and artwork.
- `src/boxes.blood`: the score display, pause box and results.
- `src/web.blood`: the functions exported to the page.
- `tests/`: one test file per module, run by `blood test`.
- `web/host.js`: what a browser only gives JavaScript: files, audio output, input events, storage, invisible controls for the keyboard and screen readers, and replaying the drawing list.

The drawing codes in `Pen` (`src/draw.blood`) and `replay` (`web/host.js`) must stay in step.
