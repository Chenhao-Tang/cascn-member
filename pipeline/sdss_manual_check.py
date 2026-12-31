#!/usr/bin/env python3
"""Manual SDSS nearest-galaxy lookup (DR9 imaging fields; SkyServer DR18 catalog) for one CASCN Fink candidate.

Triggered by the member-center Worker through GitHub Actions workflow_dispatch,
because the Cloudflare Worker egress cannot reliably reach the SDSS SkyServer.
The runner queries the SDSS Galaxy view (SkyServer DR18, cumulative DR9+ imaging) around the candidate, computes the
angular separation, fetches photo-z / spectroscopic redshift for the nearest
galaxy, and POSTs the result back to the Worker with the shared internal secret.
"""
import argparse
import csv
import io
import json
import math
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

SDSS_CATALOG = "SDSS DR18 Galaxy (SkyServer, cumulative SDSS DR9+ imaging)"
SDSS_UA = "cascn-fink-sdss-manual/1.0"
# SkyServer DR9 SQL Search web service.  The SciScript-Python client uses the
# same SearchTools/SqlSearch endpoint (format=csv) under the release path.
SDSS_SQL_ENDPOINTS = [
    "https://skyserver.sdss.org/dr18/SkyServerWS/SearchTools/SqlSearch",
]

GALAXY_COLUMNS = [
    "objID", "ra", "dec", "type", "clean", "flags",
    "u", "g", "r", "i", "z",
    "err_u", "err_g", "err_r", "err_i", "err_z",
    "dered_u", "dered_g", "dered_r", "dered_i", "dered_z",
    "petroR50_r", "petroR90_r", "petroRad_r",
    "expRad_r", "deVRad_r", "fracDeV_r",
    "expAB_r", "expPhi_r", "deVAB_r", "deVPhi_r",
    "mE1_r", "mE2_r", "mRrCc_r",
    "specObjID",
]


class SdssLookupError(RuntimeError):
    pass


def now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def angular_separation_arcsec(ra1, dec1, ra2, dec2):
    r1, d1, r2, d2 = map(math.radians, (float(ra1), float(dec1), float(ra2), float(dec2)))
    dra = r2 - r1
    ddec = d2 - d1
    a = math.sin(ddec / 2.0) ** 2 + math.cos(d1) * math.cos(d2) * math.sin(dra / 2.0) ** 2
    return math.degrees(2.0 * math.asin(min(1.0, math.sqrt(max(0.0, a))))) * 3600.0


def parse_float(v):
    if v is None:
        return None
    s = str(v).strip()
    if s == "" or s.lower() in ("null", "nan", "none"):
        return None
    try:
        n = float(s)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError):
        return None


def parse_int_string(v):
    if v is None:
        return ""
    s = str(v).strip()
    if s == "" or s.lower() in ("null", "nan", "none"):
        return ""
    try:
        return str(int(s))
    except (TypeError, ValueError):
        try:
            return str(int(float(s)))
        except (TypeError, ValueError):
            return s


def query_sdss(sql, max_attempts=3, timeout=35):
    """Run one SDSS SkyServer SQL query and return a list of row dicts.

    Tries the DR9 SkyServer service endpoints and accepts CSV or JSON replies
    (SciScript/SkyServer normally returns CSV for format=csv).
    """
    # SkyServer SQL Search accepts GET with cmd/format; keep the query URL-safe.
    params = {"cmd": sql, "format": "csv"}
    errors = []
    for attempt in range(max(1, int(max_attempts))):
        for endpoint in SDSS_SQL_ENDPOINTS:
            url = endpoint + "?" + urllib.parse.urlencode(params)
            try:
                req = urllib.request.Request(
                    url,
                    headers={"User-Agent": SDSS_UA, "Accept": "text/csv, application/json;q=0.8, */*;q=0.1"},
                )
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    body = resp.read().decode("utf-8", "replace")
                    status = getattr(resp, "status", 200)
                if status != 200:
                    errors.append(f"{endpoint} -> HTTP {status}")
                    continue
                stripped = body.lstrip("\ufeff \t\r\n")
                if not stripped:
                    return []
                if stripped.startswith("["):
                    data = json.loads(stripped)
                    if isinstance(data, list):
                        return [dict(x) for x in data if isinstance(x, dict)]
                    errors.append(f"{endpoint} -> unexpected JSON object")
                    continue
                # SkyServer CSV can contain leading '#' comment/error lines.
                lines = [ln for ln in body.splitlines() if ln.strip() and not ln.lstrip().startswith("#")]
                if not lines:
                    return []
                low = lines[0].lower()
                if "error" in low and "," not in lines[0]:
                    errors.append(f"{endpoint} -> {lines[0][:180]}")
                    continue
                reader = csv.DictReader(io.StringIO("\n".join(lines)))
                rows = []
                for row in reader:
                    if not row:
                        continue
                    clean_row = {}
                    for k, v in row.items():
                        if k is None:
                            continue
                        clean_row[str(k).strip()] = v.strip() if isinstance(v, str) else v
                    if any(clean_row.values()):
                        rows.append(clean_row)
                return rows
            except urllib.error.HTTPError as exc:
                detail = ""
                try:
                    detail = exc.read().decode("utf-8", "replace")[:180]
                except Exception:
                    pass
                errors.append(f"{endpoint} -> HTTP {exc.code}: {detail[:80]}")
            except Exception as exc:
                errors.append(f"{endpoint} -> {type(exc).__name__}: {exc}")
        if attempt + 1 < max(1, int(max_attempts)):
            time.sleep(2.0 + 2.0 * attempt)
    raise SdssLookupError("SDSS SQL query failed: " + " | ".join(errors[-8:]))


def galaxy_dict(row, cand_ra, cand_dec):
    ra = parse_float(row.get("ra"))
    dec = parse_float(row.get("dec"))
    if ra is None or dec is None:
        return None
    sep = angular_separation_arcsec(cand_ra, cand_dec, ra, dec)
    out = {
        "objID": parse_int_string(row.get("objID")),
        "ra": ra,
        "dec": dec,
        "separation_arcsec": round(sep, 4),
        "separation_arcmin": round(sep / 60.0, 6),
        "type": parse_float(row.get("type")),
        "clean": parse_float(row.get("clean")),
        "flags": parse_int_string(row.get("flags")),
    }
    numeric_fields = [
        "u", "g", "r", "i", "z",
        "err_u", "err_g", "err_r", "err_i", "err_z",
        "dered_u", "dered_g", "dered_r", "dered_i", "dered_z",
        "petroR50_r", "petroR90_r", "petroRad_r",
        "expRad_r", "deVRad_r", "fracDeV_r",
        "expAB_r", "expPhi_r", "deVAB_r", "deVPhi_r",
        "mE1_r", "mE2_r", "mRrCc_r",
    ]
    for key in numeric_fields:
        out[key] = parse_float(row.get(key))
    out["specObjID"] = parse_int_string(row.get("specObjID")) or ""
    return out


def attach_redshifts(galaxy):
    """Attach SDSS Photoz and SpecObj values for the nearest galaxy."""
    obj_id = galaxy.get("objID")
    if obj_id:
        try:
            rows = query_sdss(
                f"SELECT TOP 1 z, zErr, nnCount, nnSpecz FROM Photoz WHERE objID = {obj_id}",
                max_attempts=2,
            )
            if rows:
                r = rows[0]
                galaxy["photo_z"] = parse_float(r.get("z"))
                galaxy["photo_z_err"] = parse_float(r.get("zErr"))
                galaxy["photo_nnCount"] = parse_float(r.get("nnCount"))
                galaxy["photo_nnSpecz"] = parse_float(r.get("nnSpecz"))
        except Exception as exc:
            galaxy["photo_z_error"] = str(exc)[:240]
    spec_obj_id = galaxy.get("specObjID") or ""
    if spec_obj_id and spec_obj_id != "0":
        try:
            rows = query_sdss(
                "SELECT TOP 1 z, zErr, class, subClass, zWarning "
                f"FROM SpecObj WHERE specObjID = {spec_obj_id}",
                max_attempts=2,
            )
            if rows:
                r = rows[0]
                galaxy["spec_z"] = parse_float(r.get("z"))
                galaxy["spec_z_err"] = parse_float(r.get("zErr"))
                galaxy["spec_class"] = (r.get("class") or "").strip()
                galaxy["spec_subClass"] = (r.get("subClass") or "").strip()
                galaxy["spec_warning"] = parse_int_string(r.get("zWarning")) or ""
        except Exception as exc:
            galaxy["spec_z_error"] = str(exc)[:240]


def post_json(base_url, path, payload, secret):
    url = base_url.rstrip("/") + path
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    last_error = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(
                url,
                data=data,
                method="POST",
                headers={
                    "User-Agent": "cascn-fink-sdss-manual",
                    "Content-Type": "application/json",
                    "X-Verify-Secret": secret or "",
                },
            )
            with urllib.request.urlopen(req, timeout=40) as resp:
                body = resp.read().decode("utf-8", "replace")
                if 200 <= resp.status < 300:
                    try:
                        return json.loads(body) if body else {}
                    except json.JSONDecodeError:
                        return {"raw": body[:300]}
                last_error = f"HTTP {resp.status}: {body[:200]}"
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8", "replace")[:200]
            except Exception:
                pass
            last_error = f"HTTP {exc.code}: {detail}"
        except Exception as exc:
            last_error = f"{type(exc).__name__}: {exc}"
        time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"callback failed: {last_error}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--alert-id", type=int, required=True)
    ap.add_argument("--object-id", default="")
    ap.add_argument("--ra", type=float, required=True)
    ap.add_argument("--dec", type=float, required=True)
    ap.add_argument("--radius-arcsec", type=float, default=30.0)
    ap.add_argument("--worker-url", required=True)
    ap.add_argument("--secret", default="")
    ap.add_argument("--max-attempts", type=int, default=3)
    args = ap.parse_args()
    radius = max(5.0, min(float(args.radius_arcsec or 30.0), 120.0))
    started = time.time()
    try:
        radius_arcmin = radius / 60.0
        cols = ", ".join(f"g.{c}" for c in GALAXY_COLUMNS)
        sql = (
            f"SELECT TOP 200 {cols} "
            "FROM Galaxy g "
            "JOIN dbo.fGetNearbyObjEq"
            f"({float(args.ra):.8f}, {float(args.dec):.8f}, {radius_arcmin:.8f}) n "
            "ON n.objID = g.objID"
        )
        rows = query_sdss(sql, max_attempts=args.max_attempts)
        matches = []
        for row in rows:
            g = galaxy_dict(row, args.ra, args.dec)
            if g is None:
                continue
            if g["separation_arcsec"] > radius + 0.25:
                continue
            matches.append(g)
        matches.sort(key=lambda m: m["separation_arcsec"])
        nearest = matches[0] if matches else None
        if nearest:
            attach_redshifts(nearest)
        coverage_checked = False
        sdss_coverage = True if matches else None
        photoobj_count = None
        coverage_radius_arcsec = 120.0
        coverage_error = ""
        if not matches:
            # Distinguish "inside the SDSS footprint but no galaxy within the
            # requested radius" from "this position is outside SDSS coverage".
            try:
                cov_radius_arcmin = coverage_radius_arcsec / 60.0
                cov_sql = (
                    "SELECT COUNT(*) AS n FROM PhotoObj p "
                    "JOIN dbo.fGetNearbyObjEq("
                    f"{float(args.ra):.8f}, {float(args.dec):.8f}, {cov_radius_arcmin:.8f}) n "
                    "ON n.objID = p.objID"
                )
                cov_rows = query_sdss(cov_sql, max_attempts=args.max_attempts)
                if cov_rows and cov_rows[0].get("n") not in (None, ""):
                    photoobj_count = max(0, int(float(cov_rows[0]["n"])))
                    sdss_coverage = photoobj_count > 0
                    coverage_checked = True
            except Exception as exc:
                coverage_error = str(exc)[:240]
        payload = {
            "alert_id": args.alert_id,
            "object_id": args.object_id,
            "ok": True,
            "checked_at": now_iso(),
            "elapsed_sec": round(time.time() - started, 2),
            "catalog": SDSS_CATALOG,
            "source": "SDSS SkyServer DR18 SQL Search (Galaxy + Photoz + SpecObj)",
            "radius_arcsec": radius,
            "n_galaxies": len(matches),
            "nearest": nearest,
            "matches": matches[:50],
            "sdss_coverage": sdss_coverage,
            "coverage_checked": coverage_checked,
            "photoobj_count_2arcmin": photoobj_count,
            "coverage_radius_arcsec": coverage_radius_arcsec,
            "coverage_error": coverage_error,
        }
        resp = post_json(
            args.worker_url,
            f"/api/fink/internal/manual-sdss-result/{args.alert_id}",
            payload,
            args.secret,
        )
        print(
            f"[sdss-manual] alert={args.alert_id} object={args.object_id} "
            f"n={len(matches)} nearest={nearest.get('objID') if nearest else None} "
            f"sep={nearest.get('separation_arcsec') if nearest else None} "
            f"elapsed={payload['elapsed_sec']}s "
            f"callback={json.dumps(resp, ensure_ascii=False)[:160]}",
            flush=True,
        )
        return 0
    except Exception as exc:
        err = f"{type(exc).__name__}: {exc}"
        if args.secret:
            err = err.replace(args.secret, "***")
        err = err[:500]
        print(f"[sdss-manual] ERROR alert={args.alert_id}: {err}", flush=True)
        try:
            post_json(
                args.worker_url,
                f"/api/fink/internal/manual-sdss-fail/{args.alert_id}",
                {"alert_id": args.alert_id, "error": err},
                args.secret,
            )
        except Exception as cb_exc:
            print(f"[sdss-manual] fail callback error: {cb_exc}", flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
