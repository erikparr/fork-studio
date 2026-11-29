# Installing Fork Studio (for coding agents)

Goal: the person can open Fork Studio in a browser, play the demo song, and (optionally) transcribe their own audio. Work from the repo root. Ask the person before anything that needs their accounts or a large download.

## 1. Prerequisites

- `node --version` → 20 or newer (the app and synth are plain ES modules; there is no `npm install`).
- `git --version`.
- Only for transcribing audio: `uv --version` (install: https://docs.astral.sh/uv/getting-started/installation/). uv fetches Python 3.13 itself.
- Optional: `ffmpeg` (only for `drumify.py --mix`, and for `--play` on Linux).

## 2. Synth engine and demo song

```
./setup.sh
```

Expected last line: `synth ready in vendor/tearout-gun (tearout-gun @ 417d6be)`. It clones https://github.com/lyramakesmusic/tearout-gun into `vendor/tearout-gun` (git-ignored), checks out the pinned commit, copies `synth-cli/*` into its `cli/`, and copies the demo song to `out/demo groove/`. Re-running is safe. Don't commit `vendor/` and don't copy the engine into the repo: it has no license and is fetched from its author's repo on purpose.

Check: `node vendor/tearout-gun/cli/midi.js "out/demo groove/demo groove.mid" --list` lists kick, snare, clap, hat, openhat.

## 3. Run the app

```
node app/server.js            # PORT=xxxx to use another port
```

It prints `fork studio: http://localhost:8650/`. Have the person open that in Chrome, Firefox or Safari. The page loads "demo groove" with seven lanes; it renders sounds for a few seconds (a "rendering N" counter top right), then space plays. If the server exits with "synth not found", step 2 did not finish.

## 4. Transcription (optional; downloads about 5.5 GB)

The person has to do two things in their own browser and terminal. Don't do these for them:

1. Accept the license at https://huggingface.co/MuScriptor/muscriptor-large (non-commercial use only).
2. Create a read token at https://huggingface.co/settings/tokens and run `uvx hf auth login`.

Then:

```
uv sync
uv run drumify.py path/to/song.wav     # first run downloads the weights; writes out/song/song.mid and song.drums.wav
```

After that, the song shows up in the app's song menu. Dropping an audio file on the page does the same transcription from the browser (the large model, one file at a time; it takes about as long as the song, longer on CPU).

Without the model, any MIDI file can still be used: put it at `out/<name>/<name>.mid` (folder and file named the same) and reload the page.

## Layout

- `app/`: the web app (`server.js` serves it, the synth under `/lab/`, songs under `/api/`). No build step.
- `drumify.py`: command line, audio → MIDI → rendered drums.
- `synth-cli/`: a MIDI-file player and headless CLI for the tearout-gun engines; `setup.sh` installs them into `vendor/tearout-gun/cli/`. `kit.default.json` maps MIDI drum notes to sounds.
- `examples/`: the demo song.
- `out/`, `songs/`: the person's transcriptions, forks, renders and audio (git-ignored).

## Troubleshooting

- Port in use: `PORT=8651 node app/server.js`.
- No sound: browsers start audio only after a click on the page; click once, then press space.
- `401` or "Accept the model license" from MuScriptor: step 4.1 or 4.2 is missing, or the token was made before the license was accepted.
- Apple Silicon or Linux both work; the lock file picks a MuScriptor build per platform.
