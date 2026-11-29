# Fork Studio (v0.1)

Turn a music recording into per-instrument MIDI with [MuScriptor](https://github.com/muscriptor/muscriptor), then play and re-voice the parts in the browser with generated percussion and synth sounds from the [tearout-gun](https://github.com/lyramakesmusic/tearout-gun) engines.

Installing with an AI coding agent? Point it at [AGENTS.md](AGENTS.md): it has every step and check.

## Quick start

Needs Node 20+ and git. Transcribing audio also needs [uv](https://docs.astral.sh/uv/) and a Hugging Face account (see below).

```
./setup.sh                 # fetches the synth engine into vendor/, adds a demo song
node app/server.js         # http://localhost:8650/
```

The app opens on **demo groove**, a short MIDI song, so you can play with it before transcribing anything.

## Your own songs

Drop an audio file (wav, flac, mp3, m4a, aiff, ogg) on the page to transcribe it. That takes about as long as the song and needs the MuScriptor model (below).

Or skip transcription: any MIDI file works. Put it at `out/<name>/<name>.mid` and reload the page. Drums on MIDI channel 10 split into one lane per kit piece; every other track becomes a lane of its own. Put the original audio at `songs/<name>.wav` (or another audio type) to A/B the song against the synth with the source/synth slider.

## The app

Fork a song: keep its rhythm and phrasing, and re-voice every lane with generated sounds.

- **Lanes**: drums are split by kit piece and each tonal part gets its own lane. Click to select, M/S/L to mute, solo or lock.
- **Palette**: 8 candidates per lane, rolled from a family (gun, fitted, chug, ping, snare, 808, hat, cymbal, whoosh, atmos). Click to hear a tile, double-click to use it, ◇ to pin it.
- **Morph field**: pin 2–6 tiles, then drag the point to blend between them. It plays in the groove while you drag.
- **Feel**: six measured qualities (noise, motion, punch, bite, sub, tail) that steer gun-engine sounds.
- **Variation**: *cycle* gives round-robin neighbours per hit; *evolve* is a chain of small mutations across the song.
- **Roll kit / takes**: a new sound on every unlocked lane, kept as numbered takes you can jump between.
- **Save fork / bounce**: a fork is saved to `out/<song>/forks/`. Bounce writes `mix.wav` plus one stem per lane next to it.

Keys: space play · ↑↓ lane · 1–8 hear · shift+1–8 use · r roll · n nearby · k roll kit · l loop · m/s · ⌘S save. Drag along the ruler to loop. ⌘-scroll zooms.

## Command line

```
uv run drumify.py song.wav                 # out/song/song.mid + song.drums.wav
uv run drumify.py song.wav --mix --play    # also write and play original + render (--mix needs ffmpeg)
uv run drumify.py song.wav --bass --stems  # 808 follows the bass line; one wav per voice
node vendor/tearout-gun/cli/midi.js any.mid --bass   # render a MIDI file you already have, no transcription
```

The transcription is cached in `out/<song>/`, so re-runs only re-render (`--retranscribe` redoes it). The drum kit is `synth-cli/kit.default.json`: copy it and pass `--kit` to change sounds.

## The transcription model (not included)

MuScriptor's weights are not in this repo. They download on first use (the large model is about 5.5 GB) and need, once:

1. `uv sync`
2. Accept the model license at https://huggingface.co/MuScriptor/muscriptor-large (and `-small` / `-medium` if you use those).
3. Log in: `uvx hf auth login` with a token from https://huggingface.co/settings/tokens.

## Licenses

- This repo's own code (the app, `drumify.py`, `synth-cli/`, `setup.sh`): MIT, see [LICENSE](LICENSE).
- MuScriptor: code MIT; the model weights are CC BY-NC 4.0, non-commercial use only. You must hold the rights to the audio you transcribe.
- tearout-gun (the synth engines) is by lyramakesmusic and is **not** included: `setup.sh` clones it from its public GitHub repo at a pinned commit. It has no license file, so treat it as all rights reserved: use it for yourself, don't redistribute it or sell renders as a product.
