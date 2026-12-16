"""Build the CLIP files for the browser (web build): a small image encoder + precomputed text embeddings.

    python backend/scripts/build_clip_web.py                    # -> frontend/public/models/clip/
    python backend/scripts/build_clip_web.py --eval 60          # also compare against fp32 on library photos

What it writes (frontend/public/models/clip/, git-ignored, rebuilt by CI):
  visual.int8.onnx (or .partN files)  CLIP ViT-B-32 image encoder, MatMul/Gemm weights int8
                                       (dynamic quantization), everything else fp32
  text_embeddings.json                 L2-normalised text embeddings of every fixed prompt list
                                       (abs, sleeves, face, the default Snapchat filter prompts)
  textual.int8.onnx + bpe_vocab.txt.gz text encoder for prompts edited in Settings (loaded only
                                       when the user's Snapchat prompts differ from the defaults)
  clip_web.json                        image_size, mean, std, file list, prompt lists

Needs torch + open_clip + onnx + onnxruntime (CPU is fine). The CLIP weights come from
data/models/ when present, else they are downloaded from the URL the desktop app uses
(backend/app/services/model_files.py). Prompt lists are read from the backend sources with
`ast` (no app imports), so CI needs no other backend dependency.

--quant fp16 stores weights as float16 (cast to float32 at load) instead: twice the size of
int8 and split into parts, for when int8 is not accurate enough.
"""

from __future__ import annotations

import argparse
import ast
import gzip
import hashlib
import json
import shutil
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
APP = BACKEND / "app"
DEFAULT_OUT = ROOT / "frontend" / "public" / "models" / "clip"
MODEL_NAME = "ViT-B-32"
OPSET = 17
PART_BYTES = 90 * 1024 * 1024  # GitHub refuses files over 100 MB


# ----------------------------------------------------------------------------- prompts / weights


def _module_constants(path: Path) -> dict[str, object]:
    """Module-level NAME = <literal> assignments of a Python file, without importing it."""
    out: dict[str, object] = {}
    for node in ast.parse(path.read_text(encoding="utf-8")).body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            try:
                out[node.targets[0].id] = ast.literal_eval(node.value)
            except ValueError:
                continue
    return out


def prompt_lists() -> dict[str, list[str]]:
    absv = _module_constants(APP / "services" / "abs_view.py")
    slv = _module_constants(APP / "services" / "sleeves.py")
    face = _module_constants(APP / "services" / "face_view.py")
    st = _module_constants(APP / "settings.py")
    lists = {
        "abs_positive": absv["POSITIVE"],
        "abs_negative": absv["NEGATIVE"],
        "arm_positive": slv["ARM_POSITIVE"],
        "arm_negative": slv["ARM_NEGATIVE"],
        "person_positive": slv["PERSON_POSITIVE"],
        "person_negative": slv["PERSON_NEGATIVE"],
        "face_center_positive": face["CENTER_POSITIVE"],
        "face_center_negative": face["CENTER_NEGATIVE"],
        "face_mouth_positive": face["MOUTH_POSITIVE"],
        "face_mouth_negative": face["MOUTH_NEGATIVE"],
        "snapchat_positive": st["DEFAULT_POSITIVE_PROMPTS"],
        "snapchat_negative": st["DEFAULT_NEGATIVE_PROMPTS"],
    }
    for k, v in lists.items():
        assert isinstance(v, list) and v and all(isinstance(x, str) for x in v), k
    return lists  # type: ignore[return-value]


def clip_url() -> str:
    return str(_module_constants(APP / "services" / "model_files.py")["CLIP_URL"])


def weights_path(download_dir: Path) -> Path:
    local = ROOT / "data" / "models" / "clip_vit_b32_laion2b.safetensors"
    if local.is_file() and local.stat().st_size > 1_000_000:
        return local
    dest = download_dir / "clip_vit_b32_laion2b.safetensors"
    if dest.is_file() and dest.stat().st_size > 1_000_000:
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    url = clip_url()
    print(f"downloading {url}")
    tmp = dest.with_suffix(".part")
    req = urllib.request.Request(url, headers={"User-Agent": "physiquelapse-build"})
    with urllib.request.urlopen(req, timeout=60) as r, open(tmp, "wb") as f:
        shutil.copyfileobj(r, f, 1 << 20)
    tmp.replace(dest)
    return dest


# ----------------------------------------------------------------------------- export


def load_model(weights: Path):
    import open_clip

    model, _, preprocess = open_clip.create_model_and_transforms(MODEL_NAME, pretrained=str(weights))
    model.eval()
    model.requires_grad_(False)
    return model, preprocess, open_clip.get_tokenizer(MODEL_NAME)


def export_fp32(model, work: Path, size: int, tok) -> tuple[Path, Path]:
    import torch

    class Visual(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.m = model

        def forward(self, image):
            return self.m.encode_image(image)

    class Textual(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.m = model

        def forward(self, text):
            return self.m.encode_text(text)

    vis, txt = work / "visual.fp32.onnx", work / "textual.fp32.onnx"
    kw = dict(opset_version=OPSET, do_constant_folding=True, dynamo=False)
    with torch.no_grad():
        torch.onnx.export(Visual(), (torch.randn(2, 3, size, size),), str(vis), input_names=["image"], output_names=["embedding"],
                          dynamic_axes={"image": {0: "batch"}, "embedding": {0: "batch"}}, **kw)
        torch.onnx.export(Textual(), (tok(["a photo of a person", "a plain red square"]),), str(txt), input_names=["text"],
                          output_names=["embedding"], dynamic_axes={"text": {0: "batch"}, "embedding": {0: "batch"}}, **kw)
    return vis, txt


def quantize_int8(src: Path, dst: Path) -> None:
    from onnxruntime.quantization import QuantType, quantize_dynamic
    from onnxruntime.quantization.shape_inference import quant_pre_process

    pre = src.with_suffix(".pre.onnx")
    try:
        quant_pre_process(str(src), str(pre), skip_symbolic_shape=True)
    except Exception as e:  # pre-processing is an optimisation only
        print(f"  (quant pre-process skipped: {e})")
        shutil.copyfile(src, pre)
    quantize_dynamic(str(pre), str(dst), op_types_to_quantize=["MatMul", "Gemm"], weight_type=QuantType.QInt8, per_channel=True)
    pre.unlink(missing_ok=True)


def weight_only_int8(src: Path, dst: Path, min_elems: int = 4096) -> None:
    """Weight-only int8: every large MatMul / Gemm / Conv weight becomes int8 with one scale per
    output channel, dequantized inside the graph (DequantizeLinear -> MatMul), so activations stay
    float32 (dynamic quantization of the activations is what costs CLIP its accuracy). The
    token-embedding table (Gather) gets one scale for the whole table and is dequantized after
    the lookup, so only the looked-up rows are ever expanded."""
    import numpy as np
    import onnx
    from onnx import TensorProto, helper, numpy_helper

    m = onnx.load(str(src))
    g = m.graph
    inits = {i.name: i for i in g.initializer}
    done: dict[tuple[str, int], str] = {}
    new_nodes, drop = [], set()

    def q_channel(name: str, axis: int) -> str:
        key = (name, axis)
        if key in done:
            return done[key]
        w = numpy_helper.to_array(inits[name]).astype(np.float32)
        red = tuple(i for i in range(w.ndim) if i != axis)
        scale = np.abs(w).max(axis=red) / 127.0
        scale[scale == 0] = 1.0
        shape = [1] * w.ndim
        shape[axis] = -1
        q = np.clip(np.round(w / scale.reshape(shape)), -127, 127).astype(np.int8)
        g.initializer.extend([
            numpy_helper.from_array(q, name + "__q"),
            numpy_helper.from_array(scale.astype(np.float32), name + "__s"),
            numpy_helper.from_array(np.zeros(scale.shape, np.int8), name + "__z"),
        ])
        out = name + "__dq"
        new_nodes.append(helper.make_node("DequantizeLinear", [name + "__q", name + "__s", name + "__z"], [out], axis=axis, name=out))
        done[key] = out
        drop.add(name)
        return out

    def big(name: str) -> bool:
        i = inits.get(name)
        return i is not None and i.data_type == TensorProto.FLOAT and int(np.prod(i.dims)) >= min_elems

    for n in list(g.node):
        if n.op_type == "MatMul" and len(n.input) > 1 and big(n.input[1]) and len(inits[n.input[1]].dims) == 2:
            n.input[1] = q_channel(n.input[1], 1)
        elif n.op_type == "Gemm" and len(n.input) > 1 and big(n.input[1]):
            trans_b = next((a.i for a in n.attribute if a.name == "transB"), 0)
            n.input[1] = q_channel(n.input[1], 0 if trans_b else 1)
        elif n.op_type == "Conv" and big(n.input[1]):
            n.input[1] = q_channel(n.input[1], 0)
        elif n.op_type == "Gather" and big(n.input[0]) and len(inits[n.input[0]].dims) == 2:
            name = n.input[0]
            w = numpy_helper.to_array(inits[name]).astype(np.float32)
            scale = float(np.abs(w).max() / 127.0) or 1.0
            q = np.clip(np.round(w / scale), -127, 127).astype(np.int8)
            g.initializer.extend([
                numpy_helper.from_array(q, name + "__q"),
                numpy_helper.from_array(np.array(scale, np.float32), name + "__s"),
                numpy_helper.from_array(np.array(0, np.int8), name + "__z"),
            ])
            out = n.output[0]
            n.input[0] = name + "__q"
            n.output[0] = out + "__qrows"
            new_nodes.append(("after", n, helper.make_node("DequantizeLinear", [out + "__qrows", name + "__s", name + "__z"], [out], name=out + "__dq")))
            drop.add(name)
    # keep initializers that something still reads
    used = {i for n in g.node for i in n.input}
    keep = [i for i in g.initializer if i.name not in drop or i.name in used]
    del g.initializer[:]
    g.initializer.extend(keep)
    nodes = list(g.node)
    pre = [x for x in new_nodes if not isinstance(x, tuple)]
    after = {id(x[1]): x[2] for x in new_nodes if isinstance(x, tuple)}
    ordered = []
    for n in nodes:
        ordered.append(n)
        if id(n) in after:
            ordered.append(after[id(n)])
    del g.node[:]
    g.node.extend(pre + ordered)
    onnx.checker.check_model(m)
    onnx.save(m, str(dst))


def to_fp16_weights(src: Path, dst: Path, min_elems: int = 4096) -> None:
    """Store large float32 initializers as float16, cast back to float32 inside the graph."""
    import numpy as np
    import onnx
    from onnx import TensorProto, helper, numpy_helper

    m = onnx.load(str(src))
    g = m.graph
    new_init, casts = [], []
    for init in g.initializer:
        if init.data_type == TensorProto.FLOAT and int(np.prod(init.dims)) >= min_elems:
            arr = numpy_helper.to_array(init).astype(np.float16)
            h = numpy_helper.from_array(arr, init.name + "__fp16")
            new_init.append(h)
            casts.append(helper.make_node("Cast", [h.name], [init.name], to=TensorProto.FLOAT, name=init.name + "__cast"))
        else:
            new_init.append(init)
    del g.initializer[:]
    g.initializer.extend(new_init)
    nodes = list(g.node)
    del g.node[:]
    g.node.extend(casts + nodes)
    onnx.save(m, str(dst))


def write_parts(src: Path, out: Path, name: str) -> list[dict]:
    """Copy src into out as `name`, or as name.part0, name.part1, ... when it is too big for GitHub."""
    data = src.read_bytes()
    for old in out.glob(name + "*"):
        old.unlink()
    if len(data) <= PART_BYTES:
        (out / name).write_bytes(data)
        return [{"file": name, "bytes": len(data)}]
    parts = []
    for i in range(0, len(data), PART_BYTES):
        p = f"{name}.part{i // PART_BYTES}"
        (out / p).write_bytes(data[i : i + PART_BYTES])
        parts.append({"file": p, "bytes": len(data[i : i + PART_BYTES])})
    return parts


# ----------------------------------------------------------------------------- scoring helpers


def preprocess_np(im, size: int, mean, std):
    """open_clip's eval transform (same arithmetic as OnnxClipScorer.preprocess)."""
    import numpy as np
    from PIL import Image

    im = im.convert("RGB")
    w, h = im.size
    nw, nh = (size, int(size * h / w)) if w <= h else (int(size * w / h), size)
    if (nw, nh) != (w, h):
        im = im.resize((nw, nh), Image.Resampling.BICUBIC)
    top, left = int(round((nh - size) / 2.0)), int(round((nw - size) / 2.0))
    im = im.crop((left, top, left + size, top + size))
    a = (np.asarray(im, np.float32) / 255.0 - np.asarray(mean, np.float32)) / np.asarray(std, np.float32)
    return a.transpose(2, 0, 1)


def share(img_feats, text_feats, n_pos: int):
    import numpy as np

    logits = 100.0 * img_feats @ text_feats.T
    logits -= logits.max(axis=1, keepdims=True)
    p = np.exp(logits)
    p /= p.sum(axis=1, keepdims=True)
    return p[:, :n_pos].sum(axis=1)


def session(path: Path):
    import onnxruntime as ort

    so = ort.SessionOptions()
    so.log_severity_level = 3
    return ort.InferenceSession(str(path), so, providers=["CPUExecutionProvider"])


def embed(sess, batch):
    import numpy as np

    f = sess.run(None, {sess.get_inputs()[0].name: batch.astype(np.float32)})[0]
    return f / np.linalg.norm(f, axis=-1, keepdims=True)


def evaluate(n: int, fp32: Path, small: Path, text: dict[str, list[list[float]]], lists: dict[str, list[str]], cfg: dict) -> dict:
    """Score abs / sleeves / face crops of up to n library photos with fp32 and the small model."""
    import sqlite3

    import numpy as np

    sys.path.insert(0, str(BACKEND))
    from app.services import abs_view, face_view, images, sleeves  # noqa: E402
    from app.services import landmarks as L  # noqa: E402

    dbp = ROOT / "data" / "physiquelapse.db"
    if not dbp.exists():
        print("  no library database: --eval skipped")
        return {}
    con = sqlite3.connect(f"file:{dbp}?mode=ro", uri=True)
    rows = con.execute(
        "select id, original_path, flip_horizontal from photos where landmarks_status='ok' order by id"
    ).fetchall()
    step = max(1, len(rows) // n)
    rows = rows[::step][:n]
    T = {k: np.asarray(v, np.float32) for k, v in text.items()}
    s32, s8 = session(fp32), session(small)
    pre = lambda im: preprocess_np(im, cfg["image_size"], cfg["mean"], cfg["std"])  # noqa: E731
    res = {"abs": [], "sleeves": [], "face": [], "cos": []}

    def score(ims, pos_key, neg_key):
        if not ims:
            return [], []
        b = np.stack([pre(i) for i in ims])
        txt = np.concatenate([T[pos_key], T[neg_key]])
        a, q = embed(s32, b), embed(s8, b)
        res["cos"].extend((a * q).sum(1).tolist())
        return share(a, txt, len(T[pos_key])).tolist(), share(q, txt, len(T[pos_key])).tolist()

    from PIL import Image

    for pid, opath, flip in rows:
        raw = L.load_raw(pid)
        if not raw or not raw.get("detected"):
            continue
        data = L.apply_flip(raw, bool(flip)) if hasattr(L, "apply_flip") else raw
        pts = L.points_dict(data)
        from app import config as appcfg  # noqa: E402

        img, _ = images.open_image(appcfg.abs_path(opath))
        if flip:
            img = img.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        c = abs_view.torso_crop(img, pts)
        if c is not None:
            a, q = score([images.resize_long_side(c, 448)], "abs_positive", "abs_negative")
            res["abs"].append((a[0], q[0]))
        arm, person = sleeves.crops_for(img, pts)
        sc32, sc8 = [], []
        if arm is not None:
            a, q = score([arm], "arm_positive", "arm_negative")
            sc32.append(a[0]), sc8.append(q[0])
        if person is not None:
            a, q = score([person], "person_positive", "person_negative")
            sc32.append(a[0]), sc8.append(q[0])
        if sc32:
            res["sleeves"].append((min(sc32), min(sc8)))
        if face_view.face_points_ok(pts):
            import cv2

            rgb = np.asarray(img.convert("RGB"))
            tr = face_view.closeup_transform(pts)
            M = tr.matrix().copy()
            if tr.scale < 0.95:
                f = max(tr.scale, 1e-3) * 1.05
                small_img = cv2.resize(rgb, (max(1, round(rgb.shape[1] * f)), max(1, round(rgb.shape[0] * f))), interpolation=cv2.INTER_AREA)
                M[:, 0] /= small_img.shape[1] / rgb.shape[1]
                M[:, 1] /= small_img.shape[0] / rgb.shape[0]
                rgb = small_img
            out = Image.fromarray(cv2.warpAffine(rgb, M, (720, 720), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=(24, 24, 27)))
            a1, q1 = score([face_view._box(out, face_view.CENTER_BOX)], "face_center_positive", "face_center_negative")
            a2, q2 = score([face_view._box(out, face_view.MOUTH_BOX)], "face_mouth_positive", "face_mouth_negative")
            res["face"].append((min(a1[0], a2[0]), min(q1[0], q2[0])))
        img.close()
    thr = {"abs": 0.5, "sleeves": 0.5, "face": 0.85}
    out = {"photos": len(rows), "embedding_cosine_min": float(np.min(res["cos"])), "embedding_cosine_mean": float(np.mean(res["cos"]))}
    for k in ("abs", "sleeves", "face"):
        if not res[k]:
            continue
        a = np.asarray(res[k])
        out[k] = {
            "n": len(a),
            "mean_abs_diff": round(float(np.abs(a[:, 0] - a[:, 1]).mean()), 4),
            "max_abs_diff": round(float(np.abs(a[:, 0] - a[:, 1]).max()), 4),
            "threshold_agreement": round(float(((a[:, 0] >= thr[k]) == (a[:, 1] >= thr[k])).mean()), 4),
        }
    return out


# ----------------------------------------------------------------------------- main


def build(out: Path, quant: str, text_encoder: bool, eval_n: int, work: Path | None) -> dict:
    import numpy as np
    import open_clip
    import torch
    from open_clip import tokenizer as oc_tok

    t0 = time.time()
    tmp_ctx = tempfile.TemporaryDirectory() if work is None else None
    work = Path(tmp_ctx.name) if tmp_ctx else work
    work.mkdir(parents=True, exist_ok=True)
    weights = weights_path(ROOT / "data" / "models" if (ROOT / "data").exists() else work)
    model, _, tok = load_model(weights)
    pcfg = model.visual.preprocess_cfg
    size = model.visual.image_size
    size = int(size[0] if isinstance(size, (tuple, list)) else size)
    assert pcfg.get("resize_mode", "shortest") == "shortest" and pcfg.get("interpolation", "bicubic") == "bicubic", pcfg
    mean = [float(x) for x in pcfg.get("mean", open_clip.OPENAI_DATASET_MEAN)]
    std = [float(x) for x in pcfg.get("std", open_clip.OPENAI_DATASET_STD)]

    print("exporting ONNX (fp32)")
    vis32, txt32 = export_fp32(model, work, size, tok)

    lists = prompt_lists()
    print("text embeddings for", sum(len(v) for v in lists.values()), "prompts")
    text: dict[str, list[list[float]]] = {}
    with torch.no_grad():
        for k, prompts in lists.items():
            t = model.encode_text(tok(prompts)).float()
            t = t / t.norm(dim=-1, keepdim=True)
            text[k] = [[round(float(x), 6) for x in row] for row in t.numpy()]

    out.mkdir(parents=True, exist_ok=True)
    for old in out.iterdir():
        if old.is_file():
            old.unlink()
    print(f"making the {quant} image encoder")
    vis_small = work / f"visual.{quant}.onnx"
    if quant == "int8w":
        weight_only_int8(vis32, vis_small)
    elif quant == "int8":
        quantize_int8(vis32, vis_small)
    else:
        to_fp16_weights(vis32, vis_small)
    visual_files = write_parts(vis_small, out, f"visual.{quant}.onnx")

    # check: the small encoder against PyTorch on random images
    rng = np.random.default_rng(0)
    from PIL import Image

    ims = [Image.fromarray(rng.integers(0, 255, (h, w, 3), dtype=np.uint8)) for h, w in ((300, 500), (640, 480))]
    batch = np.stack([preprocess_np(i, size, mean, std) for i in ims])
    a, b = embed(session(vis32), batch), embed(session(vis_small), batch)
    with torch.no_grad():
        ref = model.encode_image(torch.from_numpy(batch)).numpy()
    ref /= np.linalg.norm(ref, axis=-1, keepdims=True)
    print(f"  fp32 ONNX vs PyTorch cosine {float((a * ref).sum(1).min()):.6f}; {quant} vs fp32 cosine {float((a * b).sum(1).min()):.4f}")

    text_files: list[dict] = []
    if text_encoder:
        print("making the int8 text encoder (custom Snapchat prompts)")
        txt_small = work / "textual.int8.onnx"
        weight_only_int8(txt32, txt_small)
        text_files = write_parts(txt_small, out, "textual.int8.onnx")
        shutil.copyfile(Path(oc_tok.__file__).parent / "bpe_simple_vocab_16e6.txt.gz", out / "bpe_simple_vocab_16e6.txt.gz")
        # check the int8 text encoder against fp32 PyTorch
        ts = session(txt_small)
        probe = ["a shirtless man flexing", "a photo of food", "café, naïve—test!! 123"]
        q = ts.run(None, {"text": tok(probe).numpy()})[0]
        q /= np.linalg.norm(q, axis=-1, keepdims=True)
        with torch.no_grad():
            r = model.encode_text(tok(probe)).numpy()
        r /= np.linalg.norm(r, axis=-1, keepdims=True)
        print(f"  int8 text vs fp32 cosine {float((q * r).sum(1).min()):.4f}")

    (out / "text_embeddings.json").write_text(json.dumps({"prompts": lists, "embeddings": text}, separators=(",", ":")))
    sha = hashlib.sha256(b"".join((out / f["file"]).read_bytes() for f in visual_files)).hexdigest()[:16]
    cfg = {
        "model": MODEL_NAME,
        "pretrained": "laion2b_s34b_b79k",
        "image_size": size,
        "mean": mean,
        "std": std,
        "logit_scale": 100.0,
        "context_length": int(model.context_length),
        "quant": quant,
        "visual": visual_files,
        "textual": text_files,
        "vocab": "bpe_simple_vocab_16e6.txt.gz" if text_files else None,
        "version": sha,
        "built": time.strftime("%Y-%m-%d"),
    }
    report: dict = {}
    if eval_n:
        print(f"comparing against fp32 on {eval_n} library photos")
        report = evaluate(eval_n, vis32, vis_small, text, lists, cfg)
        cfg["eval"] = report
        print(json.dumps(report, indent=2))
    (out / "clip_web.json").write_text(json.dumps(cfg, indent=2))
    if work and eval_n and tmp_ctx is None:
        print(f"fp32 models kept in {work}")
    if tmp_ctx:
        tmp_ctx.cleanup()
    total = sum(f.stat().st_size for f in out.iterdir()) / 1e6
    print(f"CLIP web files written to {out} ({total:.0f} MB, {time.time() - t0:.0f}s)")
    for f in sorted(out.iterdir()):
        print(f"  {f.name:40s} {f.stat().st_size / 1e6:8.1f} MB")
    return report


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--quant", choices=["int8w", "int8", "fp16"], default="int8w",
                    help="int8w: int8 weights, float32 maths (default); int8: dynamic int8 (smaller error budget); fp16: float16 weights")
    ap.add_argument("--no-text-encoder", action="store_true", help="skip the text encoder (custom prompts fall back to the defaults)")
    ap.add_argument("--eval", type=int, default=0, metavar="N", help="compare with fp32 on N library photos (needs data/)")
    ap.add_argument("--work", type=Path, default=None, help="keep intermediate fp32 models here")
    a = ap.parse_args()
    build(a.out.resolve(), a.quant, not a.no_text_encoder, a.eval, a.work.resolve() if a.work else None)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
