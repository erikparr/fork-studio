# Changelog

## v0.1.0: Fork Studio, first iteration (2026-10-17)

- `drumify.py`: audio → MuScriptor MIDI (cached) → tearout-gun render, optional mix with the source.
- Fork Studio (`app/`): per-lane palettes rolled from synth families, morph field between pinned sounds,
  feel steering in gun space, per-hit variation (cycle / evolve), takes, roll kit, forks saved next to the song,
  bounce to mix + stems, drag-and-drop transcription.

## Shareable release (2026-11-29)

- The synth engine is fetched from its public upstream repo by `setup.sh` instead of a private local copy.
- A demo MIDI song, so the app runs without the transcription model.
- `AGENTS.md`: install steps for a coding agent.
