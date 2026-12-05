"""
Download ONNX weights for tools/detector-server/models/.

Usage:
  python download_models.py           # downloads both models
  python download_models.py --yolo    # downloads only yolo-bubble.onnx
  python download_models.py --ctd     # downloads only comic-text-detector.onnx
"""

from __future__ import annotations

import argparse
import sys
import urllib.request
from pathlib import Path

MODELS_DIR = Path(__file__).parent / "models"

MODELS = {
    "yolo": (
        "yolo-bubble.onnx",
        "https://huggingface.co/khanhromvn/manga_bubble_seg/resolve/main/manga_bubble_seg.onnx",
    ),
    "ctd": (
        "comic-text-detector.onnx",
        "https://github.com/zyddnys/manga-image-translator/releases/download/beta-0.3/comictextdetector.pt.onnx",
    ),
}


def download(filename: str, url: str) -> None:
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    dest = MODELS_DIR / filename
    if dest.exists() and dest.stat().st_size > 0:
        print(f"[skip] {dest} already exists ({dest.stat().st_size // (1024 * 1024)} MB)")
        return

    tmp = dest.with_suffix(".onnx.part")
    print(f"[downloading] {filename}\n  from: {url}")

    def progress(blocks: int, block_size: int, total: int) -> None:
        if total <= 0:
            return
        pct = min(100, int(blocks * block_size * 100 / total))
        mb = min(total, blocks * block_size) / (1024 * 1024)
        total_mb = total / (1024 * 1024)
        sys.stdout.write(f"\r  {pct:3d}% ({mb:.1f} / {total_mb:.1f} MB)")
        sys.stdout.flush()

    req = urllib.request.Request(url, headers={"User-Agent": "MangaLens-Downloader/1.0"})
    try:
        with urllib.request.urlopen(req) as resp, tmp.open("wb") as out:
            total = int(resp.headers.get("Content-Length") or 0)
            downloaded = 0
            chunk_size = 1024 * 256
            blocks = 0
            while True:
                chunk = resp.read(chunk_size)
                if not chunk:
                    break
                out.write(chunk)
                downloaded += len(chunk)
                blocks += 1
                progress(blocks, chunk_size, total)
        print()
        tmp.replace(dest)
        print(f"[done] saved to {dest}")
    except Exception:
        if tmp.exists():
            tmp.unlink()
        raise


def main() -> None:
    parser = argparse.ArgumentParser(description="Download MangaLens ONNX models")
    parser.add_argument("--yolo", action="store_true", help="Download yolo-bubble.onnx only")
    parser.add_argument("--ctd", action="store_true", help="Download comic-text-detector.onnx only")
    args = parser.parse_args()

    picks = []
    if args.yolo:
        picks.append("yolo")
    if args.ctd:
        picks.append("ctd")
    if not picks:
        picks = ["yolo", "ctd"]

    for key in picks:
        filename, url = MODELS[key]
        download(filename, url)


if __name__ == "__main__":
    main()
