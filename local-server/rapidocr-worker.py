"""Opt-in CPU OCR. Provision dependencies and models separately."""
import argparse
import hashlib
import importlib.metadata
import json
from pathlib import Path
import sys

MODELS = {
    "Det": ("en_PP-OCRv3_det_mobile", "ea07c15d38ac40cd69da3c493444ec75b44ff23840553ff8ba102c1219ed39c2"),
    "Rec": ("en_PP-OCRv4_rec_mobile", "e8770c967605983d1570cdf5352041dfb68fa0c21664f49f47b155abd3e0e318"),
    "Cls": ("ch_ppocr_mobile_v2.0_cls_mobile", "e47acedf663230f8863ff1ab0e64dd2d82b838fceb5957146dab185a89d6215c"),
}

def deny_network(event, args):
    if event in ("socket.connect", "socket.getaddrinfo", "socket.sendto", "socket.bind"):
        raise OSError("Local OCR does not permit network operations")

def run():
    parser = argparse.ArgumentParser()
    parser.add_argument("--models", required=True)
    parser.add_argument("--health", action="store_true")
    parser.add_argument("--input")
    args = parser.parse_args()
    root = Path(args.models)
    if not root.is_absolute():
        raise ValueError("Absolute local models required")
    for name, version in (("rapidocr", "3.10.0"), ("onnxruntime", "1.32.0")):
        if importlib.metadata.version(name) != version:
            raise ValueError("Dependency version mismatch")
    paths = {}
    for stage, (name, digest) in MODELS.items():
        path = root / (name + ".onnx")
        if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError("Model missing or hash mismatch")
        paths[stage] = str(path)
    sys.addaudithook(deny_network)
    import onnxruntime
    onnxruntime.disable_telemetry_events()
    from rapidocr import RapidOCR, ModelType, OCRVersion
    params = {"Global.log_level": "critical",
              "EngineConfig.onnxruntime.intra_op_num_threads": 1,
              "EngineConfig.onnxruntime.inter_op_num_threads": 1}
    for stage, path in paths.items():
        params[stage + ".model_path"] = path
        params[stage + ".ocr_version"] = OCRVersion.PPOCRV4
        params[stage + ".model_type"] = ModelType.MOBILE
        if stage != "Cls":
            params[stage + ".lang_type"] = "en"
    engine = RapidOCR(params=params)
    result = {"provider": "rapidocr_onnx", "version": "3.10.0", "runtimeVersion": "1.32.0",
              "modelLoaded": True, "device": "CPU", "language": "en"}
    if not args.health:
        if not args.input or not Path(args.input).is_absolute():
            raise ValueError("Absolute local input required")
        from PIL import Image
        with Image.open(args.input) as image:
            width, height = image.size
            if width <= 0 or height <= 0 or width * height > 25000000:
                raise ValueError("Page exceeds OCR budget")
        output = engine(args.input)
        result.update(width=width, height=height,
                      boxes=[] if output.boxes is None else output.boxes.tolist(),
                      txts=list(output.txts or []), scores=list(output.scores or []))
    print(json.dumps(result, ensure_ascii=True))

if __name__ == "__main__":
    try:
        run()
    except Exception:
        print('{"error":"Local RapidOCR dependencies, models or page are unavailable"}')
        sys.exit(1)
