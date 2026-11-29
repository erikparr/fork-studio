"""Audio → MuScriptor MIDI → tearout-gun drum render.

    uv run drumify.py song.wav [--model large] [--bass] [--quantize] [--kit kit.json] [--mix] [--play]

Writes to out/<song>/: <song>.mid (full transcription), <song>.drums.wav (synth render),
and with --mix <song>.mix.wav (original + render) for A/B.
"""

import argparse
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).parent
GUN_LAB = Path(os.environ.get("GUN_LAB", ROOT / "vendor" / "tearout-gun"))


def run(cmd: list[str]) -> None:
    print("$", " ".join(str(c) for c in cmd), file=sys.stderr)
    subprocess.run([str(c) for c in cmd], check=True)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("audio", type=Path)
    ap.add_argument("--model", default="large", help="MuScriptor model: small, medium, large (default: large)")
    ap.add_argument("--instruments", help="restrict transcription, e.g. drums,electric_bass")
    ap.add_argument("--quantize", action="store_true", help="snap notes to the detected beat grid")
    ap.add_argument("--bass", action="store_true", help="also play the bass track through the 808 voice")
    ap.add_argument("--kit", type=Path, help="kit JSON (default: synth-cli/kit.default.json)")
    ap.add_argument("--stems", action="store_true", help="also write one wav per voice")
    ap.add_argument("--mix", action="store_true", help="write original + drum render mixed for A/B")
    ap.add_argument("--play", action="store_true", help="play the result when done")
    ap.add_argument("--out", type=Path, help="output dir (default: out/<song>)")
    ap.add_argument("--retranscribe", action="store_true", help="redo the transcription even if the MIDI exists")
    a = ap.parse_args()

    audio = a.audio.resolve()
    if not audio.exists():
        sys.exit(f"no such file: {audio}")
    out = (a.out or ROOT / "out" / audio.stem).resolve()
    out.mkdir(parents=True, exist_ok=True)
    mid, drums, mix = out / f"{audio.stem}.mid", out / f"{audio.stem}.drums.wav", out / f"{audio.stem}.mix.wav"

    # 1. transcribe (cached: the render step is the one you iterate on)
    if a.retranscribe or not mid.exists():
        cmd = ["muscriptor", "transcribe", audio, "-m", a.model, "-o", mid]
        if a.instruments:
            cmd += ["--instruments", a.instruments]
        if a.quantize:
            cmd += ["--quantize"]
        run(cmd)
    else:
        print(f"using cached {mid.name} (--retranscribe to redo)", file=sys.stderr)

    # 2. render through the synth
    cmd = ["node", GUN_LAB / "cli" / "midi.js", mid, "-o", drums]
    if a.kit:
        cmd += ["--kit", a.kit.resolve()]
    if a.bass:
        cmd += ["--bass"]
    if a.stems:
        cmd += ["--stems"]
    run(cmd)

    # 3. optional A/B mix with the original
    result = drums
    if a.mix:
        if not shutil.which("ffmpeg"):
            sys.exit("--mix needs ffmpeg on PATH")
        run(["ffmpeg", "-loglevel", "error", "-y", "-i", audio, "-i", drums, "-filter_complex",
             "[0:a]aresample=48000,volume=0.6[a];[1:a]volume=0.8[b];[a][b]amix=inputs=2:normalize=0", mix])
        result = mix

    print(result)
    if a.play:
        player = shutil.which("afplay") or shutil.which("ffplay")
        if player:
            subprocess.run([player, *(["-autoexit", "-nodisp"] if player.endswith("ffplay") else []), str(result)])


if __name__ == "__main__":
    main()
