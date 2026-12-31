#!/usr/bin/env python3
"""Fink candidate stream -> ZTF/BGO transient CNN -> CASCN superadmin.

Runs inside the public CASCN GitHub Action. Fink credentials are passed in as
workflow_dispatch inputs at runtime and are never written into the repository.

Only alerts predicted as SN, variable, or TDE are sent back to the Worker.
"""
import argparse
import base64
import csv
import gzip
import io
import json
import math
import os
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timezone

import numpy as np
from astropy.io import fits

ALLOWED_CLASSES = ("SN", "variable", "TDE")
CUTOUT_FIELDS = ("cutoutScience", "cutoutTemplate", "cutoutDifference")
FINK_CANDIDATE_FIELDS = (
    "rb", "drb", "rbversion", "drbversion", "fid", "field", "rcid", "pid",
    "programid", "programpi", "ndethist", "ncovhist", "distpsnr1", "distpsnr2",
    "distpsnr3", "sgscore1", "sgscore2", "sgscore3", "sgmag1", "sgmag2", "sgmag3",
    "srmag1", "srmag2", "srmag3", "simag1", "simag2", "simag3", "szmag1", "szmag2",
    "szmag3", "chipsf", "chinr", "sharpnr", "sky", "classtar", "fwhm", "elong",
    "aimage", "bimage", "aimagerat", "bimagerat", "nneg", "nbad", "nmatches",
    "nmtchps", "seeratio", "diffmaglim", "magap", "sigmagap", "magapbig",
    "sigmagapbig", "magdiff", "magfromlim", "isdiffpos", "ranr", "decnr", "magnr",
    "sigmagnr", "neargaia", "neargaiabright", "maggaia", "maggaiabright",
    "ssdistnr", "ssmagnr", "ssnamenr", "jdstarthist", "jdendhist", "jdstartref",
    "jdendref", "nframesref", "exptime", "tooflag", "objectidps1", "objectidps2",
    "objectidps3", "xpos", "ypos", "zpmed", "zpclrcov", "clrcoeff", "clrcounc",
    "magzpsci", "magzpscirms", "magzpsciunc", "mindtoedge", "dsdiff", "dsnrms",
    "scorr", "sumrat",
)
PRV_CANDIDATE_FIELDS = ("jd", "fid", "magpsf", "sigmapsf", "diffmaglim", "rb", "isdiffpos", "candid")
TNS_CSV_URL = "https://www.wis-tns.org/sites/default/files/tns_public_objects/tns_public_objects.csv.zip"
TNS_GUEST_UA = 'tns_marker{"tns_id":0,"type":"guest","name":"CASCN"}'
# Gaia DR4 is not in the CDS VizieR staging yet (VizieR currently stops at the
# DR3 variability catalogue I/358).  Use the authoritative Gaia DR4 archive
# cone-search endpoint instead; it serves the same vari_summary/vari_classifier
# flags consolidated into gaiadr4.gaia_source (phot_variable_flag,
# phot_variable_score, phot_variable_best_class).
GAIA_DR4_CONE_URL = "https://gea.esac.esa.int/tap-server/conesearch"
GAIA_DR4_TABLE = "gaiadr4.gaia_source"
GAIA_DR4_RADIUS_ARCSEC_DEFAULT = 5.0
GAIA_DR4_UA = "cascn-fink-vet/1.0 (Gaia DR4 known-variable crossmatch)"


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
        # The model was trained on exact 63x63 ZTF cutouts.  Do not pad/crop:
        # a different shape is not the same model input and would produce
        # meaningless scores.
        raise ValueError(f"unexpected {key} shape {data.shape}; expected (63, 63)")
    return data


def decode_images(alert):
    return np.stack([decode_cutout(alert, k) for k in CUTOUT_FIELDS]).astype(np.float32)


def model_aux_from_images(images, distnr):
    """Raw aux [distnr, snr_diff, tmpl_ratio] matching training index v5.

    The training v5 index computed these from the raw 63x63 cutouts as:
      - snr_diff  = max(diff[21:42, 21:42]) / (1.4826 * MAD(diff full 63x63))
      - tmpl_ratio = max(tmpl[21:42, 21:42]) / max(science[21:42, 21:42])
    This intentionally differs from preprocess.aux_from_cutouts(), which uses
    full-frame maxima and border-row MAD and therefore does not reproduce the
    training index values.
    """
    arr = np.asarray(images, dtype=np.float32)
    if arr.ndim == 3:
        arr = arr[None]
    arr = np.where(np.isfinite(arr), arr, 0.0).astype(np.float32, copy=False)
    n = arr.shape[0]
    d = np.broadcast_to(np.asarray(distnr, dtype=np.float32), (n,)).copy()
    out = np.zeros((n, 3), dtype=np.float32)
    for i in range(n):
        dif = arr[i, 2]
        med = float(np.median(dif))
        mad = 1.4826 * float(np.median(np.abs(dif - med)))
        peak = float(np.max(dif[21:42, 21:42]))
        snr = peak / mad if mad > 1e-8 else 0.0
        smax = float(np.max(arr[i, 0, 21:42, 21:42]))
        tmax = float(np.max(arr[i, 1, 21:42, 21:42]))
        ratio = tmax / smax if smax > 0 else 9.9
        out[i] = [max(float(d[i]), 0.0), snr, ratio]
    return out


def load_model_module(model_dir):
    src_dir = os.path.join(os.path.abspath(model_dir), "src")
    if src_dir not in sys.path:
        sys.path.insert(0, src_dir)
    import predict  # noqa: E402
    from model import NAMES, load_model  # noqa: E402

    return predict, NAMES, load_model


def _json_scalar(value):
    if value is None or isinstance(value, (str, bool, int, float)):
        return value
    if isinstance(value, np.generic):
        try:
            return value.item()
        except Exception:
            return str(value)
    if hasattr(value, "isoformat"):
        try:
            return value.isoformat()
        except Exception:
            pass
    return str(value)


def result_from_prediction(alert, topic, probs, names):
    pred_idx = int(np.argmax(probs))
    pred = names[pred_idx]
    cand = alert.get("candidate") if isinstance(alert.get("candidate"), dict) else {}
    object_id = str(alert.get("objectId") or alert_value(alert, "objectid") or "")
    candid = alert.get("candid") or cand.get("candid")
    ra = to_float(alert_value(alert, "ra"))
    dec = to_float(alert_value(alert, "dec"))
    fink_candidate = {}
    for key in FINK_CANDIDATE_FIELDS:
        if key in cand and cand.get(key) is not None:
            fink_candidate[key] = _json_scalar(cand.get(key))
    prv = []
    raw_prv = alert.get("prv_candidates")
    if isinstance(raw_prv, list):
        for item in raw_prv[-30:]:
            if not isinstance(item, dict):
                continue
            row = {}
            for key in PRV_CANDIDATE_FIELDS:
                if key in item and item.get(key) is not None:
                    row[key] = _json_scalar(item.get(key))
            if row:
                prv.append(row)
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
        "fink_candidate": fink_candidate,
        "prv_candidates": prv,
        "alert_meta": {
            "schemavsn": _json_scalar(alert.get("schemavsn")),
            "publisher": _json_scalar(alert.get("publisher")),
            "timestamp": _json_scalar(alert.get("timestamp")),
            "n_prv_candidates": len(raw_prv) if isinstance(raw_prv, list) else 0,
        },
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


# ---------- Fink 三视图渲染（Science / Template / Difference） ----------

def _stretch_gray(arr, symmetric=False):
    """Robust grayscale stretch for a 63x63 cutout panel."""
    a = np.asarray(arr, dtype=np.float32)
    finite = np.isfinite(a)
    vals = a[finite]
    if vals.size == 0:
        return np.zeros(a.shape, dtype=np.uint8)
    if symmetric:
        med = float(np.median(vals))
        vmax = float(np.percentile(np.abs(vals - med), 99.5))
        if not np.isfinite(vmax) or vmax <= 0:
            vmax = 1.0
        scaled = np.clip((a - med) / (2.0 * vmax) + 0.5, 0.0, 1.0)
    else:
        lo, hi = np.percentile(vals, [0.5, 99.5])
        if not np.isfinite(hi) or hi <= lo:
            hi = lo + 1.0
        x = np.clip((a - lo) / (hi - lo), 0.0, 1.0)
        # Mild asinh stretch: keeps faint host/background visible without
        # blowing out the transient peak.
        scaled = np.arcsinh(x * 3.0) / np.arcsinh(3.0)
    scaled = np.clip(scaled, 0.0, 1.0)
    scaled[~finite] = 0.0
    return (scaled * 255.0).astype(np.uint8)


class GaiaLookupError(RuntimeError):
    """Raised when the Gaia DR4 archive cannot be queried after retries."""


def _xml_local_name(tag):
    return tag.rsplit("}", 1)[-1].split(":")[-1]


def _angular_separation_arcsec(ra1, dec1, ra2, dec2):
    """Great-circle separation between two ICRS positions, in arcseconds."""
    r1, d1, r2, d2 = map(math.radians, (float(ra1), float(dec1), float(ra2), float(dec2)))
    dra = r2 - r1
    ddec = d2 - d1
    a = math.sin(ddec / 2.0) ** 2 + math.cos(d1) * math.cos(d2) * math.sin(dra / 2.0) ** 2
    return math.degrees(2.0 * math.asin(min(1.0, math.sqrt(max(0.0, a))))) * 3600.0


def parse_gaia_conesearch_votable(text):
    """Parse a Gaia archive Simple Cone Search VOTable into row dicts."""
    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        raise GaiaLookupError(f"Gaia archive returned non-XML response: {text[:160]!r}") from exc
    for elem in root.iter():
        if _xml_local_name(elem.tag) == "INFO":
            if elem.attrib.get("ID") == "Error" or elem.attrib.get("name") == "Error":
                raise GaiaLookupError(elem.attrib.get("value") or "Gaia archive cone-search error")
    fields = []
    for elem in root.iter():
        if _xml_local_name(elem.tag) == "FIELD":
            name = elem.attrib.get("name")
            if name:
                fields.append(name)
    rows = []
    for elem in root.iter():
        if _xml_local_name(elem.tag) != "TR":
            continue
        cells = []
        for child in list(elem):
            if _xml_local_name(child.tag) == "TD":
                cells.append("".join(child.itertext()).strip())
        if len(cells) == len(fields):
            rows.append(dict(zip(fields, cells)))
    return rows


def query_gaia_dr4_cone(ra, dec, radius_arcsec, max_attempts=10, timeout=40):
    """Cone-search gaiadr4.gaia_source around a candidate position.

    The ESA TAP sync queue is frequently saturated since the DR4 release, so
    503 / overload responses are retried with a modest backoff.  A final
    failure raises GaiaLookupError and aborts the scan (fail-closed): we never
    silently return candidates whose Gaia known-variable check did not run.
    """
    try:
        ra_f = float(ra)
        dec_f = float(dec)
    except (TypeError, ValueError) as exc:
        raise GaiaLookupError(f"invalid candidate coordinates: ra={ra!r} dec={dec!r}") from exc
    radius_arcsec = float(radius_arcsec)
    params = {
        "TABLE": GAIA_DR4_TABLE,
        "IDCOL": "source_id",
        "RACOL": "ra",
        "DECCOL": "dec",
        "RA": f"{ra_f:.8f}",
        "DEC": f"{dec_f:.8f}",
        "SR": f"{radius_arcsec / 3600.0:.8f}",
    }
    url = GAIA_DR4_CONE_URL + "?" + urllib.parse.urlencode(params)
    last_error = None
    for attempt in range(max(1, int(max_attempts))):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": GAIA_DR4_UA})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                body = resp.read().decode("utf-8", "replace")
            return parse_gaia_conesearch_votable(body)
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8", "replace")[:200]
            except Exception:
                pass
            last_error = f"HTTP {exc.code}: {detail}"
        except Exception as exc:  # timeout, connection reset, overloaded VOTable INFO, etc.
            last_error = f"{type(exc).__name__}: {exc}"
        if attempt + 1 < max(1, int(max_attempts)):
            time.sleep(min(9.0, 3.5 + 1.2 * attempt + 0.5 * (attempt % 3)))
    raise GaiaLookupError(
        f"Gaia DR4 cone search failed after {max(1, int(max_attempts))} attempts: {last_error}"
    )


def crossmatch_gaia_dr4(ra, dec, radius_arcsec=GAIA_DR4_RADIUS_ARCSEC_DEFAULT, max_attempts=10):
    """Find Gaia DR4 sources within radius and flag known VARIABLE sources."""
    radius_arcsec = float(radius_arcsec)
    rows = query_gaia_dr4_cone(ra, dec, radius_arcsec, max_attempts=max_attempts)
    matches = []
    for row in rows:
        try:
            sra = float(row.get("ra"))
            sdec = float(row.get("dec"))
        except (TypeError, ValueError):
            continue
        sep = _angular_separation_arcsec(ra, dec, sra, sdec)
        if sep > radius_arcsec + 0.05:
            continue
        flag = (row.get("phot_variable_flag") or "").strip().upper()
        best_class = (row.get("phot_variable_best_class") or "").strip()
        gmag = None
        try:
            if row.get("phot_g_mean_mag") not in (None, "", "null", "NaN"):
                gmag = float(row["phot_g_mean_mag"])
        except (TypeError, ValueError):
            gmag = None
        matches.append({
            "source_id": (row.get("source_id") or "").strip(),
            "ra": sra,
            "dec": sdec,
            "separation_arcsec": round(sep, 3),
            "phot_variable_flag": flag,
            "phot_variable_score": (row.get("phot_variable_score") or "").strip(),
            "phot_variable_best_class": best_class,
            "phot_g_mean_mag": gmag,
        })
    matches.sort(key=lambda m: m["separation_arcsec"])
    variable_matches = [m for m in matches if m["phot_variable_flag"] == "VARIABLE"]
    possible_matches = [m for m in matches if m["phot_variable_flag"] == "POSSIBLE"]
    return {
        "catalog": GAIA_DR4_TABLE,
        "radius_arcsec": radius_arcsec,
        "n_sources": len(matches),
        "variable_matches": variable_matches,
        "possible_matches": possible_matches,
        "nearest": matches[0] if matches else None,
    }


def render_triplet_png(images, object_id="", pred=""):
    """Render Fink-style Science / Template / Difference triplet as PNG base64."""
    from PIL import Image, ImageDraw

    scale = 4
    panel = 63 * scale
    pad = 6
    header = 46
    width = panel * 3 + pad * 4
    height = panel + header + pad * 2
    canvas = Image.new("RGB", (width, height), (10, 12, 18))
    draw = ImageDraw.Draw(canvas)
    titles = ("Science", "Template", "Difference")
    for i, (img, title) in enumerate(zip(images, titles)):
        gray = _stretch_gray(img, symmetric=(i == 2))
        panel_img = Image.fromarray(gray, mode="L").resize(
            (panel, panel), Image.Resampling.BILINEAR
        ).convert("RGB")
        x = pad + i * (panel + pad)
        y = header + pad
        canvas.paste(panel_img, (x, y))
        draw.rectangle([x - 1, y - 1, x + panel, y + panel], outline=(60, 70, 90))
        draw.text((x + 2, 6), title, fill=(230, 235, 245))
    tag = " · ".join(x for x in (object_id, pred) if x)
    if tag:
        draw.text((8, 25), tag[:72], fill=(160, 200, 255))
    buf = io.BytesIO()
    canvas.save(buf, format="PNG", optimize=True)
    return base64.b64encode(buf.getvalue()).decode("ascii")


# ---------- TNS 已知目标剔除（每日公开 CSV 本地交叉比对，不消耗 Search API 额度） ----------

def download_tns_csv(dest_path, url=TNS_CSV_URL):
    os.makedirs(os.path.dirname(dest_path) or ".", exist_ok=True)
    last_err = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(
                url,
                headers={"User-Agent": TNS_GUEST_UA, "Accept": "application/zip"},
            )
            tmp_path = dest_path + ".part"
            with urllib.request.urlopen(req, timeout=180) as resp, open(tmp_path, "wb") as out:
                shutil.copyfileobj(resp, out)
            if os.path.getsize(tmp_path) < 1024:
                raise RuntimeError("TNS CSV download too small")
            os.replace(tmp_path, dest_path)
            return
        except Exception as exc:
            last_err = exc
            if attempt < 2:
                time.sleep(3 * (attempt + 1))
    raise RuntimeError(f"TNS daily CSV download failed: {last_err}")


def load_tns_catalog(zip_path):
    """Load the daily TNS public-objects CSV (staged zip) into numpy arrays."""
    with zipfile.ZipFile(zip_path) as zf:
        names_in_zip = [n for n in zf.namelist() if n.lower().endswith(".csv")]
        if not names_in_zip:
            raise RuntimeError("TNS CSV zip has no .csv member")
        with zf.open(names_in_zip[0]) as fh:
            txt = io.TextIOWrapper(fh, encoding="utf-8-sig", errors="replace")
            csv_date = txt.readline().strip()
            reader = csv.DictReader(txt)
            ras = []
            decs = []
            names = []
            types = []
            internal_map = {}
            name_set = set()
            for row in reader:
                try:
                    ra = float((row.get("ra") or "").strip())
                    dec = float((row.get("declination") or "").strip())
                except (TypeError, ValueError):
                    continue
                nm = (row.get("name") or "").strip()
                ras.append(ra)
                decs.append(dec)
                names.append(nm)
                if nm:
                    name_set.add(nm.lower())
                types.append((row.get("type") or "").strip())
                for tok in (row.get("internal_names") or "").split(","):
                    tok = tok.strip().lower()
                    if tok and tok not in internal_map:
                        internal_map[tok] = nm
    if not ras:
        raise RuntimeError("TNS CSV contains no valid coordinates")
    ra_rad = np.radians(np.asarray(ras, dtype=np.float64))
    dec_rad = np.radians(np.asarray(decs, dtype=np.float64))
    return {
        "csv_date": csv_date,
        "ra_deg": np.asarray(ras, dtype=np.float64),
        "dec_deg": np.asarray(decs, dtype=np.float64),
        "ra_rad": ra_rad,
        "dec_rad": dec_rad,
        "cos_dec": np.cos(dec_rad),
        "names": names,
        "types": types,
        "internal": internal_map,
        "name_set": name_set,
    }


def crossmatch_tns(ra, dec, object_id, catalog, radius_arcsec):
    """Return known-match info against the local TNS daily catalog.

    A candidate is known if its Fink/ZTF objectId appears in TNS
    `internal_names`, or if any TNS public object lies within radius_arcsec.
    """
    info = {"known": False}
    oid = (object_id or "").strip().lower()
    if oid:
        hit = catalog["internal"].get(oid)
        if hit is None and oid in catalog["name_set"]:
            hit = oid.upper()
        if hit:
            info.update({"known": True, "reason": "internal_name", "matched_name": hit})
    if ra is None or dec is None:
        return info
    ra_c = math.radians(float(ra))
    dec_c = math.radians(float(dec))
    sin_ddec = np.sin((catalog["dec_rad"] - dec_c) / 2.0)
    sin_dra = np.sin((catalog["ra_rad"] - ra_c) / 2.0)
    h = sin_ddec * sin_ddec + math.cos(dec_c) * catalog["cos_dec"] * sin_dra * sin_dra
    sep_arcsec = np.degrees(2.0 * np.arcsin(np.sqrt(np.clip(h, 0.0, 1.0)))) * 3600.0
    j = int(np.argmin(sep_arcsec))
    sep = float(sep_arcsec[j])
    info["separation_arcsec"] = round(sep, 3)
    info["nearest_name"] = catalog["names"][j]
    info["nearest_type"] = catalog["types"][j]
    if sep <= radius_arcsec:
        if not info["known"]:
            info.update(
                {
                    "known": True,
                    "reason": "coordinate",
                    "matched_name": catalog["names"][j],
                    "matched_type": catalog["types"][j],
                }
            )
    return info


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
    ap.add_argument("--tns-csv-zip", default="", help="local test only: use an existing TNS daily CSV zip")
    ap.add_argument("--tns-csv-url", default=TNS_CSV_URL)
    ap.add_argument("--tns-radius-arcsec", type=float, default=30.0)
    ap.add_argument("--gaia-radius-arcsec", type=float, default=GAIA_DR4_RADIUS_ARCSEC_DEFAULT)
    ap.add_argument("--gaia-max-attempts", type=int, default=10)
    args = ap.parse_args()

    args.duration_sec = max(1, min(int(args.duration_sec or 90), 600))
    args.max_alerts = max(1, min(int(args.max_alerts or 100), 500))
    args.tns_radius_arcsec = max(0.5, min(float(args.tns_radius_arcsec or 30.0), 300.0))
    args.gaia_radius_arcsec = max(0.5, min(float(args.gaia_radius_arcsec or GAIA_DR4_RADIUS_ARCSEC_DEFAULT), 30.0))
    args.gaia_max_attempts = max(1, min(int(args.gaia_max_attempts or 10), 30))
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
        "model_candidates": 0,
        "tns_csv_date": "",
        "tns_catalog_rows": 0,
        "tns_radius_arcsec": args.tns_radius_arcsec,
        "tns_excluded": 0,
        "tns_excluded_classes": {"SN": 0, "variable": 0, "TDE": 0},
        "tns_unknown": 0,
        "gaia_catalog": GAIA_DR4_TABLE,
        "gaia_radius_arcsec": args.gaia_radius_arcsec,
        "gaia_checked": 0,
        "gaia_excluded": 0,
        "gaia_excluded_classes": {"SN": 0, "variable": 0, "TDE": 0},
        "gaia_excluded_objects": [],
        "gaia_unknown": 0,
        "gaia_lookup_errors": 0,
        "render_errors": 0,
        "returned": 0,
        "truncated": False,
    }
    results = []
    tns_unknown_count = 0
    model_candidates = []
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
                aux_raw = model_aux_from_images(images, [distnr])
                P = predict.score_images(
                    images[None, :, :, :], aux_raw=aux_raw, net=net
                )
                probs = np.asarray(P[0], dtype=np.float64)
                rec = result_from_prediction(alert, tp, probs, names)
                summary["alerts_classified"] += 1
                label = rec["pred"]
                if label in summary["class_counts"]:
                    summary["class_counts"][label] += 1
                if label in ALLOWED_CLASSES:
                    if len(model_candidates) < 500:
                        model_candidates.append((rec, images))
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

        summary["model_candidates"] = len(model_candidates)
        if model_candidates:
            csv_path = args.tns_csv_zip or os.path.join(
                tempfile.gettempdir(), "tns_public_objects.csv.zip"
            )
            if not args.tns_csv_zip:
                print("[fink-vet] downloading TNS daily public CSV (guest access)...", flush=True)
                download_tns_csv(csv_path, args.tns_csv_url)
            catalog = load_tns_catalog(csv_path)
            summary["tns_csv_date"] = catalog["csv_date"]
            summary["tns_catalog_rows"] = len(catalog["names"])
            print(
                f"[fink-vet] TNS catalog rows={summary['tns_catalog_rows']} "
                f"date={summary['tns_csv_date']} radius={args.tns_radius_arcsec} arcsec",
                flush=True,
            )
            for rec, images in model_candidates:
                match = crossmatch_tns(
                    rec.get("ra"), rec.get("dec"), rec.get("objectId"), catalog, args.tns_radius_arcsec
                )
                if match.get("known"):
                    summary["tns_excluded"] += 1
                    if rec["pred"] in summary["tns_excluded_classes"]:
                        summary["tns_excluded_classes"][rec["pred"]] += 1
                    print(
                        f"[fink-vet] TNS known excluded {rec['objectId']} ({rec['pred']}) -> "
                        f"{match.get('matched_name')} [{match.get('reason')}, "
                        f"{match.get('separation_arcsec', '?')} arcsec]",
                        flush=True,
                    )
                    continue
                rec["tns_check"] = {
                    "known": False,
                    "nearest_name": match.get("nearest_name"),
                    "nearest_type": match.get("nearest_type"),
                    "separation_arcsec": match.get("separation_arcsec"),
                    "radius_arcsec": args.tns_radius_arcsec,
                    "csv_date": catalog["csv_date"],
                }
                tns_unknown_count += 1
                # Gaia DR4 known-variable crossmatch (gaiadr4.gaia_source cone search).
                summary["gaia_checked"] += 1
                try:
                    gmatch = crossmatch_gaia_dr4(
                        rec.get("ra"),
                        rec.get("dec"),
                        radius_arcsec=args.gaia_radius_arcsec,
                        max_attempts=args.gaia_max_attempts,
                    )
                except Exception as gexc:
                    summary["gaia_lookup_errors"] += 1
                    raise GaiaLookupError(
                        f"Gaia DR4 known-variable lookup failed for {rec.get('objectId')}: {gexc}"
                    ) from gexc
                if gmatch["variable_matches"]:
                    gbest = gmatch["variable_matches"][0]
                    summary["gaia_excluded"] += 1
                    if rec["pred"] in summary["gaia_excluded_classes"]:
                        summary["gaia_excluded_classes"][rec["pred"]] += 1
                    summary["gaia_excluded_objects"].append({
                        "objectId": rec.get("objectId"),
                        "pred": rec.get("pred"),
                        "source_id": gbest.get("source_id"),
                        "separation_arcsec": gbest.get("separation_arcsec"),
                        "phot_variable_flag": gbest.get("phot_variable_flag"),
                        "phot_variable_best_class": gbest.get("phot_variable_best_class"),
                        "phot_variable_score": gbest.get("phot_variable_score"),
                        "phot_g_mean_mag": gbest.get("phot_g_mean_mag"),
                    })
                    print(
                        f"[fink-vet] Gaia DR4 known variable excluded {rec['objectId']} ({rec['pred']}) -> "
                        f"Gaia DR4 {gbest.get('source_id')} [{gbest.get('phot_variable_flag')}, "
                        f"class={gbest.get('phot_variable_best_class') or '?'}, "
                        f"G={gbest.get('phot_g_mean_mag')}, {gbest.get('separation_arcsec')} arcsec]",
                        flush=True,
                    )
                    continue
                gnearest = gmatch.get("nearest") or {}
                rec["gaia_check"] = {
                    "checked": True,
                    "variable": False,
                    "catalog": GAIA_DR4_TABLE,
                    "radius_arcsec": args.gaia_radius_arcsec,
                    "n_sources": gmatch.get("n_sources", 0),
                    "nearest_source_id": gnearest.get("source_id", ""),
                    "nearest_flag": gnearest.get("phot_variable_flag", ""),
                    "nearest_best_class": gnearest.get("phot_variable_best_class", ""),
                    "nearest_gmag": gnearest.get("phot_g_mean_mag"),
                    "nearest_separation_arcsec": gnearest.get("separation_arcsec"),
                    "possible_count": len(gmatch.get("possible_matches") or []),
                }
                try:
                    rec["image_png_base64"] = render_triplet_png(
                        images, rec.get("objectId", ""), rec.get("pred", "")
                    )
                except Exception as exc:
                    summary["render_errors"] += 1
                    rec["image_png_base64"] = ""
                    print(
                        f"[fink-vet] triplet render failed for {rec.get('objectId')}: "
                        f"{type(exc).__name__}: {exc}",
                        flush=True,
                    )
                results.append(rec)
                print(
                    f"[fink-vet] TNS+Gaia unknown returned {rec['objectId']} ({rec['pred']}, "
                    f"nearest TNS {match.get('nearest_name')} at {match.get('separation_arcsec')} arcsec, "
                    f"Gaia DR4 within {args.gaia_radius_arcsec} arcsec: "
                    f"{gmatch.get('n_sources', 0)} source(s), nearest "
                    f"{(gnearest or {}).get('phot_variable_flag', 'none')} at "
                    f"{(gnearest or {}).get('separation_arcsec', '?')} arcsec, "
                    f"triplet={'yes' if rec.get('image_png_base64') else 'no'})",
                    flush=True,
                )
        summary["tns_unknown"] = tns_unknown_count
        summary["gaia_unknown"] = len(results)
        summary["returned"] = len(results)
        summary["finished_at"] = now_iso()
        summary["elapsed_sec"] = round(time.time() - t0, 1)
        payload = {"summary": summary, "alerts": results}
        if args.result_path:
            with open(args.result_path, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, indent=2)
        print(
            f"[fink-vet] done: seen={summary['alerts_seen']} classified={summary['alerts_classified']} "
            f"counts={summary['class_counts']} model_candidates={summary['model_candidates']} "
            f"tns_excluded={summary['tns_excluded']} tns_unknown={summary['tns_unknown']} "
            f"gaia_excluded={summary['gaia_excluded']} gaia_unknown={summary['gaia_unknown']} "
            f"returned_unknown={summary['returned']} "
            f"render_errors={summary['render_errors']} decode_errors={summary['decode_errors']}",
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
