# MangaLens Local Detector Server (Phase 12A)

Runs local ONNX manga bubble / text detection on `http://127.0.0.1:8765` at
zero API cost so the MangaLens Firefox extension only sends numbered bubble
crops to your VLM API key.

## 1. Install

```bash
cd tools/detector-server
python -m venv .venv
# Windows PowerShell: .venv\Scripts\Activate.ps1
# macOS / Linux:      source .venv/bin/activate
pip install -r requirements.txt
```

*(If you have an NVIDIA GPU on Windows/Linux, replace `onnxruntime` with
`onnxruntime-gpu`, or `onnxruntime-directml` on Windows for AMD/Intel/NVIDIA
DirectML acceleration.)*

## 2. Add ONNX Model Weights

Run the helper script from `tools/detector-server/` (downloads into `models/`):

```bash
python download_models.py
# Or download just one:
# python download_models.py --yolo
# python download_models.py --ctd
```

Or download them manually in your browser and save them inside
`tools/detector-server/models/`:

- **`models/yolo-bubble.onnx`** (speech/thought bubbles + polygons):
  Download `manga_bubble_seg.onnx` from
  <https://huggingface.co/khanhromvn/manga_bubble_seg/resolve/main/manga_bubble_seg.onnx>
  and rename it to `yolo-bubble.onnx`.
- **`models/comic-text-detector.onnx`** (bubbles + captions + floating SFX):
  Download `comictextdetector.pt.onnx` from
  <https://github.com/zyddnys/manga-image-translator/releases/download/beta-0.3/comictextdetector.pt.onnx>
  and rename it to `comic-text-detector.onnx`.

*(You only need one to get started — `yolo-bubble.onnx` is the default.)*

You can also point to custom file paths via environment variables:

```bash
YOLO_BUBBLE_ONNX=/path/to/bubble.onnx
CTD_ONNX=/path/to/comictextdetector.onnx
```

## 3. Run

```bash
python server.py
```

Verify in MangaLens **Options → Region detection**:
1. Set **Detection mode** to **Local detector + VLM crops**.
2. Pick **YOLO Bubble** or **Comic Text Detector**.
3. Click **Test** next to `http://127.0.0.1:8765` to confirm the server and loaded
   models are detected.
