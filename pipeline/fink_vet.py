#!/usr/bin/env python3
"""Fink candidate stream -> ZTF/BGO transient CNN -> CASCN superadmin.

Runs inside the public CASCN GitHub Action. Fink credentials are passed in as
workflow_dispatch inputs at runtime and are never written into the repository.

Only alerts predicted as SN, variable, or TDE are sent back to the Worker.
"""
import argparse
import gzip
import io
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

import numpy as np
from astropy.io import fits

ALLOWED_CLASSES = ("SN", "variable", "TDE")
CUTOUT_FIELDS = ("cutoutScience", "cutoutTemplate", "cutoutDifference")


def now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def to_float(value, default=None):
    try:
        x = float(value)
        if not np.isfinite(x):
            return default
        return x
    except (TypeError, ValueError):
        return default


def alert_value(alert, key, default=None):
    """Fink distribution schema nests candidate fields under `candidate`."""
    cand = alert.get("candidate")
    if isinstance(cand, dict) and key in cand and cand[key] is not None:
        return cand[key]
    val = alert.get(key)
    return default if val is None else val


def decode_cutout(alert, key):
    """Decode one Fink/ZTF 63x63 cutout (gzip-compressed FITS or plain FITS)."""
    cutout = alert.get(key)
    if not isinstance(cutout, dict):
        raise ValueError(f"missing {key}")
    raw = cutout.get("stampData")
    if raw is None:
        raise ValueError(f"missing {key}.stampData")
    if isinstance(raw, str):
        raw = raw.encode("latin1")
    if isinstance(raw, bytearray):
        raw = bytes(raw)
    if not isinstance(raw, (bytes, memoryview)):
        raise ValueError(f"invalid {key}.stampData type")
    raw = bytes(raw)
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    with fits.open(io.BytesIO(raw), memmap=False) as hdul:
        data = None
        for hdu in hdul:
            if getattr(hdu, "data", None) is not None:
                data = np.asarray(hdu.data, dtype=np.float32)
                break
    if data is None:
        raise ValueError(f"empty {key} FITS data")
    data = np.squeeze(data)
    if data.ndim != 2:
        raise ValueError(f"unexpected {key} shape {data.shape}")
    if data.shape != (63, 63):
        # ZTF cutouts are 63x63; keep the central 63x63 for unexpected slightly
        # different cutouts rather than throwing away an otherwise usable alert.
        if data.shape[0] > 63 and data.shape[1] > 63:
            y0 = (data.shape[0] - 63) // 2
            x0 = (data.shape[1] - 63) // 2
            data = data[y0 : y0 + 63, x0 : x0 + 63]
        else:
            raise ValueError(f"unexpected {key} shape {data.shape}")
    return data


def decode_images(alert):
    return np.stack([decode_cutout(alert, k) for k in CUTOUT_FIELDS]).astype(np.float32)


def load_model_module(model_dir):
    src_dir = os.path.join(os.path.abspath(model_dir), "src")
    if src_dir not in sys.path:
        sys.path.insert(0, src_dir)
    import predict  # noqa: E402
    from model import NAMES, load_model  # noqa: E402

    return predict, NAMES, load_model


def result_from_prediction(alert, topic, probs, names):
    pred_idx = int(np.argmax(probs))
    pred = names[pred_idx]
    cand = alert.get("candidate") if isinstance(alert.get("candidate"), dict) else {}
    object_id = str(alert.get("objectId") or alert_value(alert, "objectid") or "")
    candid = alert.get("candid") or cand.get("candid")
    ra = to_float(alert_value(alert, "ra"))
    dec = to_float(alert_value(alert, "dec"))
    rec = {
        "objectId": object_id,
        "candid": str(candid) if candid is not None else "",
        "ra": ra,
        "dec": dec,
        "jd": to_float(alert_value(alert, "jd")),
        "magpsf": to_float(alert_value(alert, "magpsf")),
        "sigmapsf": to_float(alert_value(alert, "sigmapsf")),
        "distnr": to_float(alert_value(alert, "distnr")),
        "fink_classification": str(alert.get("v:classification") or alert.get("classification") or ""),
        "topic": topic,
        "pred": pred,
        "pred_index": pred_idx,
        "probabilities": {
            names[i]: round(float(probs[i]), 4) for i in range(len(names))
        },
        "score": round(float(probs[pred_idx]), 4),
        "fink_url": f"https://fink-portal.org/{object_id}" if object_id else "",
    }
    return rec


def class_counts_for(results):
    counts = {"bogus": 0, "SN": 0, "variable": 0, "TDE": 0}
    for r in results:
        lab = r.get("pred")
        if lab in counts:
            counts[lab] += 1
    return counts


def http_json(url, method="GET", payload=None, secret="", timeout=60):
    data = None
    headers = {"User-Agent": "cascn-fink-vet", "Accept": "application/json"}
    if secret:
        headers["X-Verify-Secret"] = secret
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        try:
            return resp.status, json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            return resp.status, {"raw": raw[:500]}


def post_callback(base_url, path, payload, secret):
    url = base_url.rstrip("/") + path
    last_err = None
    for attempt in range(3):
        try:
            status, body = http_json(url, method="POST", payload=payload, secret=secret, timeout=45)
            if 200 <= status < 300:
                return True, body
            last_err = f"HTTP {status}: {str(body)[:200]}"
        except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, OSError) as exc:
            last_err = str(exc)[:300]
            if isinstance(exc, urllib.error.HTTPError):
                try:
                    last_err = f"HTTP {exc.code}: {exc.read().decode('utf-8', 'replace')[:200]}"
                except Exception:
                    pass
        time.sleep(2 * (attempt + 1))
    return False, last_err or "callback failed"


def read_fink_config(args):
    # fink-client <= 11 used `groupid` / `servers`; v12 uses `group.id` /
    # `bootstrap.servers`. Include both so the public Action works on either.
    return {
        "survey": "ztf",
        "username": args.username,
        "groupid": args.groupid,
        "group.id": args.groupid,
        "servers": args.server,
        "bootstrap.servers": args.server,
        "maxtimeout": 15,
        "topics": {args.topic: {}},
    }


def iter_alerts(args):
    """Yield (topic, alert) from a local Avro file or the live Fink stream."""
    if args.avro_file:
        from fink_client.avro_utils import AlertReader

        for alert in AlertReader(args.avro_file).to_list():
            yield args.topic, alert
        return

    from fink_client.consumer import AlertConsumer

    conf = read_fink_config(args)
    consumer = AlertConsumer([args.topic], conf, survey="ztf")
    deadline = time.time() + max(1, args.duration_sec)
    try:
        while time.time() < deadline:
            timeout = min(8.0, max(0.5, deadline - time.time()))
            res = consumer.poll(timeout=timeout)
            if res is None:
                continue
            # fink-client v12 returns (topic, alert, key); older versions
            # returned a bare alert dict.
            if isinstance(res, tuple):
                if len(res) >= 2:
                    tp, alert = res[0], res[1]
                else:
                    continue
            else:
                tp, alert = args.topic, res
            if not alert:
                continue
            yield str(tp or args.topic), alert
    finally:
        consumer.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--job-id", required=True)
    ap.add_argument("--username", default="")
    ap.add_argument("--groupid", default="")
    ap.add_argument("--server", default="")
    ap.add_argument("--topic", default="fink_sn_candidates_ztf")
    ap.add_argument("--duration-sec", type=int, default=90)
    ap.add_argument("--max-alerts", type=int, default=100)
    ap.add_argument("--model-dir", default="/tmp/ztf-transient-cnn")
    ap.add_argument("--worker-url", default="")
    ap.add_argument("--secret", default="")
    ap.add_argument("--avro-file", default="", help="local test only: read alerts from an Avro file")
    ap.add_argument("--no-callback", action="store_true", help="local test only: do not call Worker")
    ap.add_argument("--result-path", default="")
    args = ap.parse_args()

    args.duration_sec = max(1, min(int(args.duration_sec or 90), 600))
    args.max_alerts = max(1, min(int(args.max_alerts or 100), 500))
    started = now_iso()
    t0 = time.time()

    if not args.no_callback and args.worker_url and args.secret:
        try:
            http_json(
                f"{args.worker_url.rstrip('/')}/api/fink/internal/job/{args.job_id}",
                method="GET",
                secret=args.secret,
                timeout=30,
            )
        except Exception as exc:
            print(f"[fink-vet] warning: job start callback failed: {exc}", flush=True)

    summary = {
        "topic": args.topic,
        "started_at": started,
        "duration_sec": args.duration_sec,
        "alerts_seen": 0,
        "alerts_classified": 0,
        "decode_errors": 0,
        "class_counts": {"bogus": 0, "SN": 0, "variable": 0, "TDE": 0},
        "returned": 0,
        "truncated": False,
    }
    results = []
    seen_keys = set()
    try:
        predict, names, load_model = load_model_module(args.model_dir)
        model_path = os.path.join(args.model_dir, "model", "model_v5.pt")
        net, ck = load_model(model_path)
        summary["model"] = os.path.basename(model_path)
        summary["model_epoch"] = ck.get("epoch")
        summary["model_val_acc"] = (ck.get("val") or {}).get("acc")
        print(
            f"[fink-vet] model={model_path} epoch={summary['model_epoch']} "
            f"topic={args.topic} duration={args.duration_sec}s max={args.max_alerts}",
            flush=True,
        )

        for tp, alert in iter_alerts(args):
            if summary["alerts_seen"] >= args.max_alerts:
                break
            summary["alerts_seen"] += 1
            oid = str(alert.get("objectId") or "")
            candid = str(alert.get("candid") or "")
            key = (oid, candid)
            if key in seen_keys:
                continue
            seen_keys.add(key)
            try:
                images = decode_images(alert)
                cand = alert.get("candidate") if isinstance(alert.get("candidate"), dict) else {}
                distnr = to_float(alert_value(alert, "distnr"), 999.0)
                if distnr is None or distnr < -900:
                    distnr = 999.0
                P = predict.score_images(
                    images[None, :, :, :], aux_raw=None, distnr=[distnr], net=net
                )
                probs = np.asarray(P[0], dtype=np.float64)
                rec = result_from_prediction(alert, tp, probs, names)
                summary["alerts_classified"] += 1
                label = rec["pred"]
                if label in summary["class_counts"]:
                    summary["class_counts"][label] += 1
                if label in ALLOWED_CLASSES:
                    if len(results) < 200:
                        results.append(rec)
                    else:
                        summary["truncated"] = True
                print(
                    f"[fink-vet] #{summary['alerts_classified']} {rec['objectId']} "
                    f"pred={label} score={rec['score']:.3f} p_SN={rec['probabilities'].get('SN', 0):.3f} "
                    f"p_var={rec['probabilities'].get('variable', 0):.3f} "
                    f"p_TDE={rec['probabilities'].get('TDE', 0):.3f}",
                    flush=True,
                )
            except Exception as exc:
                summary["decode_errors"] += 1
                print(f"[fink-vet] skip alert #{summary['alerts_seen']}: {type(exc).__name__}: {exc}", flush=True)

        summary["returned"] = len(results)
        summary["finished_at"] = now_iso()
        summary["elapsed_sec"] = round(time.time() - t0, 1)
        payload = {"summary": summary, "alerts": results}
        if args.result_path:
            with open(args.result_path, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, indent=2)
        print(
            f"[fink-vet] done: seen={summary['alerts_seen']} classified={summary['alerts_classified']} "
            f"counts={summary['class_counts']} returned={summary['returned']} "
            f"decode_errors={summary['decode_errors']}",
            flush=True,
        )
        if not args.no_callback:
            if not args.worker_url or not args.secret:
                raise RuntimeError("worker-url/secret missing")
            ok, body = post_callback(
                args.worker_url,
                f"/api/fink/internal/result/{args.job_id}",
                payload,
                args.secret,
            )
            if not ok:
                raise RuntimeError(f"result callback failed: {body}")
            print(f"[fink-vet] result sent to Worker: {json.dumps(body, ensure_ascii=False)[:200]}", flush=True)
        return 0
    except Exception as exc:
        err = f"{type(exc).__name__}: {exc}"
        for secret_value in (args.username, args.groupid, args.secret):
            if secret_value:
                err = err.replace(secret_value, "***")
        err = err[:600]
        print(f"[fink-vet] ERROR {err}", flush=True)
        if not args.no_callback and args.worker_url and args.secret:
            try:
                post_callback(
                    args.worker_url,
                    f"/api/fink/internal/fail/{args.job_id}",
                    {"error": err},
                    args.secret,
                )
            except Exception:
                pass
        return 1


if __name__ == "__main__":
    sys.exit(main())
