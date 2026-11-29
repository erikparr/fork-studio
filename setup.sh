#!/usr/bin/env bash
# Fetches the synth engine (lyramakesmusic/tearout-gun, pinned) into vendor/tearout-gun and adds the
# small MIDI-player CLI from synth-cli/ to it. Safe to re-run.
set -euo pipefail
cd "$(dirname "$0")"
REPO=https://github.com/lyramakesmusic/tearout-gun.git
PIN=417d6bed2b8cbd2de1b747e80855cd2f40d12f75
DEST=vendor/tearout-gun
if [ ! -d "$DEST/.git" ]; then
  mkdir -p vendor
  git clone --quiet "$REPO" "$DEST"
fi
git -C "$DEST" fetch --quiet origin "$PIN" 2>/dev/null || true
git -C "$DEST" -c advice.detachedHead=false checkout --quiet "$PIN"
mkdir -p "$DEST/cli"
cp synth-cli/*.js synth-cli/kit.default.json "$DEST/cli/"
test -f "$DEST/dsp/engine.js" && test -f "$DEST/web/presets.json"
echo "synth ready in $DEST (tearout-gun @ ${PIN:0:7})"
# a demo song, so the app has something to play before anything is transcribed
if [ ! -f "out/demo groove/demo groove.mid" ]; then mkdir -p "out/demo groove"; cp "examples/demo groove/demo groove.mid" "out/demo groove/"; fi
