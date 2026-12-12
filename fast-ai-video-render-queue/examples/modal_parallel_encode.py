"""Example cloud command for render-queue's `final` overflow: parallel ffmpeg encode on Modal.

STATUS: template, not covered by this repository's tests (they never touch the cloud). Running it
bills your Modal account. Try it on a 10 second clip first and read your Modal usage page.

What it does: splits the input video into N time slices, encodes each slice on its own 1-core
container in parallel, then concatenates the slices locally. Slices are cut on a fixed grid
and re-encoded, so the output has one extra keyframe at each slice boundary.

Setup:
    pip install modal && modal setup          # one time, signs you in
Use with render-queue (the cost file lets the queue replace its estimate with the real number):
    export RQ_CLOUD_CMD='modal run examples/modal_parallel_encode.py --src in.mp4 --dst out.mp4 --chunks 16'
    export RQ_CLOUD_CAP_USD=20
    node scripts/render-queue.mjs final --minutes 3 -- ffmpeg -i in.mp4 -c:v libx264 -crf 20 out.mp4
"""
import os
import shutil
import subprocess
import tempfile

import modal

app = modal.App("render-queue-parallel-encode")
image = modal.Image.debian_slim().apt_install("ffmpeg")


@app.function(image=image, cpu=1.0, timeout=900)
def encode_slice(src_bytes: bytes, start: float, length: float, crf: int) -> bytes:
    """Encode [start, start+length) of the source video and return the encoded bytes."""
    with tempfile.TemporaryDirectory() as d:
        src, out = os.path.join(d, "in.mp4"), os.path.join(d, "out.mp4")
        with open(src, "wb") as f:
            f.write(src_bytes)
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-ss", str(start), "-t", str(length), "-i", src,
             "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf), "-c:a", "aac", out],
            check=True,
        )
        with open(out, "rb") as f:
            return f.read()


def probe_duration(path: str) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path],
        check=True, capture_output=True, text=True,
    ).stdout
    return float(out.strip())


@app.local_entrypoint()
def main(src: str, dst: str, chunks: int = 16, crf: int = 20):
    duration = probe_duration(src)
    length = duration / chunks
    with open(src, "rb") as f:
        data = f.read()
    slices = list(encode_slice.starmap([(data, i * length, length, crf) for i in range(chunks)]))
    with tempfile.TemporaryDirectory() as d:
        listing = os.path.join(d, "list.txt")
        with open(listing, "w") as lst:
            for i, blob in enumerate(slices):
                name = f"s{i:03d}.mp4"  # relative names: the concat list is resolved next to list.txt, so no absolute or Windows paths in it
                with open(os.path.join(d, name), "wb") as f:
                    f.write(blob)
                lst.write(f"file '{name}'\n")
        out = os.path.join(d, "joined.mp4")
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-i", "list.txt", "-c", "copy", "joined.mp4"], check=True, cwd=d)
        shutil.copyfile(out, dst)
    # Report the real cost if you can compute it (for example from Modal's billing report);
    # render-queue replaces its estimate with this number.
    cost_file = os.environ.get("RQ_CLOUD_COST_FILE")
    if cost_file and os.environ.get("EXAMPLE_COST_USD"):
        with open(cost_file, "w") as f:
            f.write(os.environ["EXAMPLE_COST_USD"])
