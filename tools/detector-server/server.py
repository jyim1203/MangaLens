"""
MangaLens Local Detector Server (Phase 12A)

Lightweight FastAPI + ONNX Runtime server that detects manga speech bubbles
("yolo-bubble") or all text blocks ("comic-text-detector") locally at $0 cost
and returns normalized [0..1] regions to the MangaLens Firefox extension.

Endpoints:
  GET  /health  -> { ok, providers, models }
  POST /detect  -> multipart(image, model) -> { regions: [{ bbox, shape?, kind?, confidence? }] }
"""

from __future__ import annotations

import io
import os
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import onnxruntime as ort
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from PIL import Image

MODELS_DIR = Path(
    os.environ.get("MANGALENS_MODELS_DIR", Path(__file__).parent / "models")
)
YOLO_PATH = Path(
    os.environ.get("YOLO_BUBBLE_ONNX", MODELS_DIR / "yolo-bubble.onnx")
)
CTD_PATH = Path(
    os.environ.get("CTD_ONNX", MODELS_DIR / "comic-text-detector.onnx")
)

CONF_THRESHOLD = float(os.environ.get("DETECTOR_CONF", "0.35"))
NMS_IOU_THRESHOLD = float(os.environ.get("DETECTOR_NMS_IOU", "0.5"))

app = FastAPI(title="MangaLens Detector Server", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)

_sessions: dict[str, ort.InferenceSession] = {}


def preferred_providers() -> list[str]:
    avail = set(ort.get_available_providers())
    order = [
        "CUDAExecutionProvider",
        "DmlExecutionProvider",
        "CoreMLExecutionProvider",
        "CPUExecutionProvider",
    ]
    picked = [p for p in order if p in avail]
    return picked or ["CPUExecutionProvider"]


def get_session(model_id: str) -> ort.InferenceSession:
    if model_id in _sessions:
        return _sessions[model_id]

    path = YOLO_PATH if model_id == "yolo-bubble" else CTD_PATH
    if not path.is_file():
        raise HTTPException(
            status_code=503,
            detail=(
                f"Model weights for '{model_id}' not found at {path}. "
                "See tools/detector-server/README.md for download instructions."
            ),
        )

    sess = ort.InferenceSession(str(path), providers=preferred_providers())
    _sessions[model_id] = sess
    return sess


def letterbox(
    img_rgb: np.ndarray, target_size: tuple[int, int]
) -> tuple[np.ndarray, float, int, int]:
    """Resize preserving aspect ratio with 114-gray padding."""
    h, w = img_rgb.shape[:2]
    tw, th = target_size
    scale = min(tw / w, th / h)
    nw, nh = max(1, int(round(w * scale))), max(1, int(round(h * scale)))
    resized = cv2.resize(img_rgb, (nw, nh), interpolation=cv2.INTER_LINEAR)
    canvas = np.full((th, tw, 3), 114, dtype=np.uint8)
    pad_x = (tw - nw) // 2
    pad_y = (th - nh) // 2
    canvas[pad_y : pad_y + nh, pad_x : pad_x + nw] = resized
    return canvas, scale, pad_x, pad_y


def resolve_hw(sess: ort.InferenceSession, fallback: int) -> tuple[int, int]:
    shape = sess.get_inputs()[0].shape
    h = shape[2] if len(shape) >= 4 and isinstance(shape[2], int) else fallback
    w = shape[3] if len(shape) >= 4 and isinstance(shape[3], int) else fallback
    return (w, h)


def nms_boxes(
    boxes_xyxy: np.ndarray, scores: np.ndarray, iou_thresh: float
) -> list[int]:
    if len(boxes_xyxy) == 0:
        return []
    xywh = np.stack(
        [
            boxes_xyxy[:, 0],
            boxes_xyxy[:, 1],
            boxes_xyxy[:, 2] - boxes_xyxy[:, 0],
            boxes_xyxy[:, 3] - boxes_xyxy[:, 1],
        ],
        axis=1,
    ).tolist()
    indices = cv2.dnn.NMSBoxes(xywh, scores.tolist(), CONF_THRESHOLD, iou_thresh)
    if len(indices) == 0:
        return []
    return [int(i) for i in np.array(indices).flatten()]


def mask_to_polygon(
    mask_bin: np.ndarray, orig_w: int, orig_h: int
) -> list[list[float]] | None:
    contours, _ = cv2.findContours(
        mask_bin.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE
    )
    if not contours:
        return None
    largest = max(contours, key=cv2.contourArea)
    if cv2.contourArea(largest) < 16:
        return None
    peri = cv2.arcLength(largest, True)
    approx = cv2.approxPolyDP(largest, max(1.5, 0.008 * peri), True)
    pts = approx.reshape(-1, 2)
    if len(pts) < 3:
        return None
    return [
        [round(float(x / orig_w), 4), round(float(y / orig_h), 4)] for x, y in pts
    ]


def run_yolo_bubble(sess: ort.InferenceSession, img_rgb: np.ndarray) -> list[dict[str, Any]]:
    orig_h, orig_w = img_rgb.shape[:2]
    in_w, in_h = resolve_hw(sess, 640)
    lb, scale, pad_x, pad_y = letterbox(img_rgb, (in_w, in_h))
    tensor = lb.astype(np.float32).transpose(2, 0, 1)[None] / 255.0

    input_name = sess.get_inputs()[0].name
    outputs = sess.run(None, {input_name: tensor})
    pred = outputs[0]
    protos = outputs[1] if len(outputs) > 1 else None

    # Handle standard Ultralytics [1, 4+C(+32), N] or end-to-end [1, N, 6]
    if pred.ndim == 3 and pred.shape[1] < pred.shape[2]:
        pred = pred.transpose(0, 2, 1)  # -> [1, N, dims]
    rows = pred[0]

    # End-to-end YOLO26 format: [x1, y1, x2, y2, score, class_id]
    if rows.shape[1] == 6 and protos is None:
        regions = []
        for x1, y1, x2, y2, score, _cls in rows:
            if score < CONF_THRESHOLD:
                continue
            bx1 = max(0.0, (float(x1) - pad_x) / scale / orig_w)
            by1 = max(0.0, (float(y1) - pad_y) / scale / orig_h)
            bx2 = min(1.0, (float(x2) - pad_x) / scale / orig_w)
            by2 = min(1.0, (float(y2) - pad_y) / scale / orig_h)
            if bx2 <= bx1 or by2 <= by1:
                continue
            regions.append(
                {
                    "bbox": [bx1, by1, bx2 - bx1, by2 - by1],
                    "kind": "bubble",
                    "confidence": float(score),
                }
            )
        return regions

    mask_dim = protos.shape[1] if protos is not None else 0
    num_classes = rows.shape[1] - 4 - mask_dim
    if num_classes <= 0:
        raise HTTPException(
            status_code=500, detail=f"Unexpected YOLO output shape: {rows.shape}"
        )

    cx, cy, bw, bh = rows[:, 0], rows[:, 1], rows[:, 2], rows[:, 3]
    cls_scores = rows[:, 4 : 4 + num_classes]
    scores = cls_scores.max(axis=1)
    keep_mask = scores >= CONF_THRESHOLD
    if not np.any(keep_mask):
        return []

    rows = rows[keep_mask]
    scores = scores[keep_mask]
    cx, cy, bw, bh = cx[keep_mask], cy[keep_mask], bw[keep_mask], bh[keep_mask]

    boxes_lb = np.stack(
        [cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2], axis=1
    )
    keep = nms_boxes(boxes_lb, scores, NMS_IOU_THRESHOLD)

    regions: list[dict[str, Any]] = []
    proto_map = protos[0] if protos is not None else None  # [32, mh, mw]
    for idx in keep:
        x1_lb, y1_lb, x2_lb, y2_lb = boxes_lb[idx]
        x1 = max(0.0, min(orig_w, (x1_lb - pad_x) / scale))
        y1 = max(0.0, min(orig_h, (y1_lb - pad_y) / scale))
        x2 = max(0.0, min(orig_w, (x2_lb - pad_x) / scale))
        y2 = max(0.0, min(orig_h, (y2_lb - pad_y) / scale))
        if x2 <= x1 or y2 <= y1:
            continue

        item: dict[str, Any] = {
            "bbox": [
                float(x1 / orig_w),
                float(y1 / orig_h),
                float((x2 - x1) / orig_w),
                float((y2 - y1) / orig_h),
            ],
            "kind": "bubble",
            "confidence": float(scores[idx]),
        }

        if proto_map is not None:
            coeffs = rows[idx, 4 + num_classes :]
            mh, mw = proto_map.shape[1], proto_map.shape[2]
            raw_mask = (coeffs @ proto_map.reshape(mask_dim, -1)).reshape(mh, mw)
            prob = 1.0 / (1.0 + np.exp(-np.clip(raw_mask, -30, 30)))
            # Un-letterbox mask to original image size
            up = cv2.resize(prob, (in_w, in_h), interpolation=cv2.INTER_LINEAR)
            crop_h = max(1, int(round(orig_h * scale)))
            crop_w = max(1, int(round(orig_w * scale)))
            cropped = up[pad_y : pad_y + crop_h, pad_x : pad_x + crop_w]
            full_mask = cv2.resize(
                cropped, (orig_w, orig_h), interpolation=cv2.INTER_LINEAR
            )
            bin_mask = np.zeros((orig_h, orig_w), dtype=np.uint8)
            ix1, iy1, ix2, iy2 = int(x1), int(y1), int(np.ceil(x2)), int(np.ceil(y2))
            bin_mask[iy1:iy2, ix1:ix2] = (
                full_mask[iy1:iy2, ix1:ix2] > 0.5
            ).astype(np.uint8)
            poly = mask_to_polygon(bin_mask, orig_w, orig_h)
            if poly:
                item["shape"] = poly

        regions.append(item)

    return regions


def run_comic_text_detector(
    sess: ort.InferenceSession, img_rgb: np.ndarray
) -> list[dict[str, Any]]:
    orig_h, orig_w = img_rgb.shape[:2]
    in_w, in_h = resolve_hw(sess, 1024)
    lb, scale, pad_x, pad_y = letterbox(img_rgb, (in_w, in_h))
    tensor = lb.astype(np.float32).transpose(2, 0, 1)[None] / 255.0

    input_name = sess.get_inputs()[0].name
    outputs = sess.run(None, {input_name: tensor})

    # Standard comic-text-detector ONNX exports `blk` (YOLO detections [1, N, 7])
    # and/or segmentation mask `seg` ([1, 1, H, W]).
    blk_out = None
    seg_out = None
    for out in outputs:
        if out.ndim == 3 and out.shape[-1] >= 6:
            blk_out = out
        elif out.ndim == 4 and out.shape[1] == 1:
            seg_out = out

    regions: list[dict[str, Any]] = []
    if blk_out is not None:
        rows = blk_out[0]
        obj = rows[:, 4]
        cls_probs = rows[:, 5:]
        cls_ids = cls_probs.argmax(axis=1)
        scores = obj * cls_probs.max(axis=1)
        keep_mask = scores >= CONF_THRESHOLD
        if np.any(keep_mask):
            rows = rows[keep_mask]
            scores = scores[keep_mask]
            cls_ids = cls_ids[keep_mask]
            cx, cy, bw, bh = rows[:, 0], rows[:, 1], rows[:, 2], rows[:, 3]
            boxes_lb = np.stack(
                [cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2], axis=1
            )
            for idx in nms_boxes(boxes_lb, scores, NMS_IOU_THRESHOLD):
                x1_lb, y1_lb, x2_lb, y2_lb = boxes_lb[idx]
                x1 = max(0.0, (float(x1_lb) - pad_x) / scale / orig_w)
                y1 = max(0.0, (float(y1_lb) - pad_y) / scale / orig_h)
                x2 = min(1.0, (float(x2_lb) - pad_x) / scale / orig_w)
                y2 = min(1.0, (float(y2_lb) - pad_y) / scale / orig_h)
                if x2 <= x1 or y2 <= y1:
                    continue
                # CTD class 0 = text/bubble, class 1 = floating/free text
                kind = "bubble" if int(cls_ids[idx]) == 0 else "caption"
                regions.append(
                    {
                        "bbox": [x1, y1, x2 - x1, y2 - y1],
                        "kind": kind,
                        "confidence": float(scores[idx]),
                    }
                )
        return regions

    # Fallback if an export only exposes the text segmentation mask.
    if seg_out is not None:
        mask = (seg_out[0, 0] > 0.4).astype(np.uint8)
        kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (11, 11))
        merged = cv2.dilate(mask, kernel, iterations=1)
        num_labels, _labels, stats, _ = cv2.connectedComponentsWithStats(merged)
        for lbl in range(1, num_labels):
            x, y, w, h, area = stats[lbl]
            if area < 64:
                continue
            x1 = max(0.0, (float(x) - pad_x) / scale / orig_w)
            y1 = max(0.0, (float(y) - pad_y) / scale / orig_h)
            x2 = min(1.0, (float(x + w) - pad_x) / scale / orig_w)
            y2 = min(1.0, (float(y + h) - pad_y) / scale / orig_h)
            if x2 > x1 and y2 > y1:
                regions.append(
                    {"bbox": [x1, y1, x2 - x1, y2 - y1], "kind": "caption"}
                )
    return regions


@app.get("/health")
def health() -> dict[str, Any]:
    return {
        "ok": True,
        "providers": preferred_providers(),
        "models": {
            "yolo-bubble": YOLO_PATH.is_file(),
            "comic-text-detector": CTD_PATH.is_file(),
        },
    }


@app.post("/detect")
async def detect(
    image: UploadFile = File(...),
    model: str = Form("yolo-bubble"),
) -> dict[str, Any]:
    if model not in ("yolo-bubble", "comic-text-detector"):
        raise HTTPException(status_code=400, detail=f"Unknown model: {model}")

    raw_bytes = await image.read()
    try:
        pil = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid image: {exc}") from exc

    img_rgb = np.array(pil)
    sess = get_session(model)
    if model == "yolo-bubble":
        regions = run_yolo_bubble(sess, img_rgb)
    else:
        regions = run_comic_text_detector(sess, img_rgb)
    return {"regions": regions}


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("PORT", "8765"))
    uvicorn.run(app, host="127.0.0.1", port=port)
