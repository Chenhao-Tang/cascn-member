#!/usr/bin/env python3
"""Manual SIMBAD lookup for one CASCN Fink candidate.

Triggered by the member-center Worker through GitHub Actions workflow_dispatch.
The runner queries the SIMBAD TAP service (CDS main service is currently
unavailable; use the CfA Harvard and IDIA mirrors with fallback) around the
candidate position and reports the result back to the Worker.

For every SIMBAD object inside the search radius the script returns the main
identifier, object type, coordinates, angular separation, redshift/radial
velocity, spectral/morphological type, identifiers and basic flux measurements.
"""
import argparse
import json
import math
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

SIMBAD_TAP_ENDPOINTS = [
    "https://simbad.idia.ac.za/simbad/sim-tap/sync",
    "https://simbad.cfa.harvard.edu/simbad/sim-tap/sync",
]
SIMBAD_UA = "cascn-fink-simbad-manual/1.0"
SIMBAD_CATALOG = "SIMBAD"
SIMBAD_SOURCE = "SIMBAD TAP (CDS; CfA Harvard / IDIA mirrors)"

BASIC_COLUMNS = [
    "main_id", "oid", "ra", "dec", "otype", "otype_txt",
    "rvz_type", "rvz_radvel", "rvz_redshift", "rvz_err", "rvz_nature",
    "sp_type", "morph_type", "plx_value", "plx_err",
    "galdim_majaxis", "galdim_minaxis", "galdim_angle", "nbref",
]


class SimbadLookupError(RuntimeError):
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


def parse_int(v):
    n = parse_float(v)
    if n is None:
        return None
    try:
        return int(n)
    except (TypeError, ValueError, OverflowError):
        return None


def latin1_safe(v, max_len=200):
    if v is None:
        return ""
    s = str(v)
    # SIMBAD identifiers occasionally contain non-UTF8 characters from legacy
    # catalogues. Keep a clean UTF-8 safe string for the JSON callback.
    try:
        s = s.encode("utf-8", "replace").decode("utf-8")
    except Exception:
        s = s.encode("ascii", "replace").decode("ascii")
    return s[:max_len]


def tap_query(sql, max_attempts=3, timeout=45):
    """Run one ADQL query against SIMBAD TAP with mirror and retry fallback."""
    params = urllib.parse.urlencode({
        "REQUEST": "doQuery",
        "LANG": "ADQL",
        "FORMAT": "json",
        "QUERY": sql,
    })
    errors = []
    for attempt in range(max(1, int(max_attempts))):
        for endpoint in SIMBAD_TAP_ENDPOINTS:
            url = endpoint + "?" + params
            try:
                req = urllib.request.Request(url, headers={
                    "User-Agent": SIMBAD_UA,
                    "Accept": "application/json",
                })
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    raw = resp.read().decode("utf-8", "replace")
                if not raw.strip():
                    raise SimbadLookupError("empty response")
                data = json.loads(raw)
                if isinstance(data, dict) and (data.get("error") or data.get("fault")):
                    raise SimbadLookupError(str(data.get("error") or data.get("fault"))[:200])
                meta = data.get("metadata") if isinstance(data, dict) else None
                rows = data.get("data") if isinstance(data, dict) else None
                if not isinstance(meta, list) or not isinstance(rows, list):
                    raise SimbadLookupError(f"unexpected TAP response: {raw[:160]!r}")
                names = [str(c.get("name") or "") for c in meta]
                return [dict(zip(names, row)) for row in rows if isinstance(row, list)]
            except urllib.error.HTTPError as exc:
                detail = ""
                try:
                    detail = exc.read().decode("utf-8", "replace")[:160]
                except Exception:
                    pass
                errors.append(f"{endpoint} -> HTTP {exc.code}: {detail[:100]}")
            except Exception as exc:
                errors.append(f"{endpoint} -> {type(exc).__name__}: {str(exc)[:160]}")
        if attempt + 1 < max(1, int(max_attempts)):
            time.sleep(1.5 + 1.5 * attempt)
    raise SimbadLookupError("SIMBAD TAP query failed: " + " | ".join(errors[-8:]))


def lookup_simbad(ra, dec, radius_arcsec, max_attempts=3):
    radius_deg = max(5.0, min(float(radius_arcsec), 300.0)) / 3600.0
    cols = ", ".join(BASIC_COLUMNS)
    sql = (
        f"SELECT TOP 80 {cols} FROM basic "
        f"WHERE CONTAINS(POINT('ICRS', ra, dec), "
        f"CIRCLE('ICRS', {float(ra):.8f}, {float(dec):.8f}, {radius_deg:.8f})) = 1"
    )
    basic_rows = tap_query(sql, max_attempts=max_attempts)

    objects = []
    for row in basic_rows:
        ra_obj = parse_float(row.get("ra"))
        dec_obj = parse_float(row.get("dec"))
        if ra_obj is None or dec_obj is None:
            continue
        sep = angular_separation_arcsec(ra, dec, ra_obj, dec_obj)
        obj = {
            "main_id": latin1_safe(row.get("main_id"), 160),
            "oid": str(parse_int(row.get("oid")) or ""),
            "ra": round(ra_obj, 8),
            "dec": round(dec_obj, 8),
            "separation_arcsec": round(sep, 4),
            "separation_arcmin": round(sep / 60.0, 6),
            "otype": latin1_safe(row.get("otype"), 40),
            "otype_txt": latin1_safe(row.get("otype_txt"), 100),
            "rvz_type": latin1_safe(row.get("rvz_type"), 20),
            "rvz_radvel": parse_float(row.get("rvz_radvel")),
            "rvz_redshift": parse_float(row.get("rvz_redshift")),
            "rvz_err": parse_float(row.get("rvz_err")),
            "rvz_nature": latin1_safe(row.get("rvz_nature"), 20),
            "sp_type": latin1_safe(row.get("sp_type"), 80),
            "morph_type": latin1_safe(row.get("morph_type"), 80),
            "plx_value": parse_float(row.get("plx_value")),
            "plx_err": parse_float(row.get("plx_err")),
            "galdim_majaxis": parse_float(row.get("galdim_majaxis")),
            "galdim_minaxis": parse_float(row.get("galdim_minaxis")),
            "galdim_angle": parse_float(row.get("galdim_angle")),
            "nbref": parse_int(row.get("nbref")),
            "identifiers": [],
            "fluxes": [],
        }
        objects.append(obj)

    objects.sort(key=lambda x: x["separation_arcsec"])
    objects = objects[:30]

    # Collect identifiers and basic fluxes for the nearest objects in two
    # batched queries; enrichment failures should not discard the basic matches.
    oids = [int(o["oid"]) for o in objects if str(o.get("oid") or "").isdigit()]
    warnings = []
    ids_map = {}
    flux_map = {}
    if oids:
        oid_list = ",".join(str(x) for x in oids)
        try:
            for r in tap_query(f"SELECT oidref, ids FROM ids WHERE oidref IN ({oid_list})", max_attempts=2):
                oid = str(parse_int(r.get("oidref")) or "")
                if not oid:
                    continue
                ident_list = [latin1_safe(x, 180) for x in str(r.get("ids") or "").split("|") if str(x).strip()]
                ids_map[oid] = ident_list
        except Exception as exc:
            warnings.append(f"identifiers: {type(exc).__name__}: {str(exc)[:180]}")
        try:
            for r in tap_query(
                f"SELECT oidref, filter, flux, flux_err, system FROM flux WHERE oidref IN ({oid_list})",
                max_attempts=2,
            ):
                oid = str(parse_int(r.get("oidref")) or "")
                if not oid:
                    continue
                flux_map.setdefault(oid, []).append({
                    "filter": latin1_safe(r.get("filter"), 40),
                    "flux": parse_float(r.get("flux")),
                    "flux_err": parse_float(r.get("flux_err")),
                    "system": latin1_safe(r.get("system"), 10),
                })
        except Exception as exc:
            warnings.append(f"fluxes: {type(exc).__name__}: {str(exc)[:180]}")

    for obj in objects:
        oid = str(obj.get("oid") or "")
        if oid in ids_map:
            obj["identifiers"] = ids_map[oid][:40]
        if oid in flux_map:
            obj["fluxes"] = flux_map[oid][:40]

    nearest = objects[0] if objects else None
    return {
        "catalog": SIMBAD_CATALOG,
        "source": SIMBAD_SOURCE,
        "radius_arcsec": round(float(radius_arcsec), 2),
        "n_objects": len(objects),
        "nearest": nearest,
        "matches": objects,
        "warnings": warnings,
    }


def post_json(base_url, path, payload, secret):
    url = base_url.rstrip("/") + path
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    last_error = ""
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, data=body, method="POST", headers={
                "content-type": "application/json",
                "user-agent": SIMBAD_UA,
                "x-verify-secret": secret or "",
            })
            with urllib.request.urlopen(req, timeout=45) as resp:
                text = resp.read().decode("utf-8", "replace")
                if 200 <= resp.status < 300:
                    try:
                        return json.loads(text) if text else {}
                    except json.JSONDecodeError:
                        return {"raw": text[:300]}
                last_error = f"HTTP {resp.status}: {text[:200]}"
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
    ap.add_argument("--radius-arcsec", type=float, default=60.0)
    ap.add_argument("--worker-url", required=True)
    ap.add_argument("--secret", default="")
    ap.add_argument("--max-attempts", type=int, default=3)
    ap.add_argument("--print-only", action="store_true", help="Print results as JSON instead of POSTing back")
    args = ap.parse_args()
    radius = max(5.0, min(float(args.radius_arcsec or 60.0), 300.0))
    started = time.time()
    try:
        result = lookup_simbad(args.ra, args.dec, radius, max_attempts=args.max_attempts)
        payload = {
            "alert_id": args.alert_id,
            "object_id": args.object_id,
            "ok": True,
            "checked_at": now_iso(),
            "elapsed_sec": round(time.time() - started, 2),
            **result,
        }
        if args.print_only:
            print(json.dumps(payload, ensure_ascii=False, indent=2), flush=True)
            return 0
        resp = post_json(
            args.worker_url,
            f"/api/fink/internal/manual-simbad-result/{args.alert_id}",
            payload,
            args.secret,
        )
        print(
            f"[simbad-manual] alert={args.alert_id} object={args.object_id} radius={radius} "
            f"objects={result['n_objects']} nearest={(result['nearest'] or {}).get('main_id')} "
            f"elapsed={payload['elapsed_sec']}s callback={json.dumps(resp, ensure_ascii=False)[:160]}",
            flush=True,
        )
        return 0
    except Exception as exc:
        err = f"{type(exc).__name__}: {exc}"
        if args.secret:
            err = err.replace(args.secret, "***")
        err = err[:500]
        print(f"[simbad-manual] ERROR alert={args.alert_id}: {err}", flush=True)
        if args.print_only:
            return 1
        try:
            post_json(
                args.worker_url,
                f"/api/fink/internal/manual-simbad-fail/{args.alert_id}",
                {"alert_id": args.alert_id, "error": err},
                args.secret,
            )
        except Exception as cb_exc:
            print(f"[simbad-manual] fail callback error: {cb_exc}", flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
