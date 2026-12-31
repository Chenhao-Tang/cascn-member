#!/usr/bin/env python3
"""Manual Gaia DR4 cone-search check for one CASCN Fink candidate.

Triggered by the member-center Worker through GitHub Actions workflow_dispatch
because the Cloudflare Worker egress cannot connect to the ESA Gaia archive
directly.  Results are POSTed back to the Worker with the shared internal
secret and stored in the candidate's fink_alerts payload.
"""
import argparse
import json
import math
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

GAIA_DR4_CONE_URL = "https://gea.esac.esa.int/tap-server/conesearch"
GAIA_DR4_TABLE = "gaiadr4.gaia_source"
GAIA_DR4_UA = "cascn-fink-gaia-manual/1.0"


class GaiaLookupError(RuntimeError):
    pass


def now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def local_name(tag):
    return tag.rsplit("}", 1)[-1].split(":")[-1]


def angular_separation_arcsec(ra1, dec1, ra2, dec2):
    r1, d1, r2, d2 = map(math.radians, (float(ra1), float(dec1), float(ra2), float(dec2)))
    dra = r2 - r1
    ddec = d2 - d1
    a = math.sin(ddec / 2.0) ** 2 + math.cos(d1) * math.cos(d2) * math.sin(dra / 2.0) ** 2
    return math.degrees(2.0 * math.asin(min(1.0, math.sqrt(max(0.0, a))))) * 3600.0


def parse_votable(text):
    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        raise GaiaLookupError(f"Gaia archive returned non-XML response: {text[:160]!r}") from exc
    for elem in root.iter():
        if local_name(elem.tag) == "INFO" and (elem.attrib.get("ID") == "Error" or elem.attrib.get("name") == "Error"):
            raise GaiaLookupError(elem.attrib.get("value") or "Gaia archive cone-search error")
    fields = []
    for elem in root.iter():
        if local_name(elem.tag) == "FIELD" and elem.attrib.get("name"):
            fields.append(elem.attrib["name"])
    rows = []
    for elem in root.iter():
        if local_name(elem.tag) != "TR":
            continue
        cells = []
        for child in list(elem):
            if local_name(child.tag) == "TD":
                cells.append("".join(child.itertext()).strip())
        if len(cells) == len(fields):
            rows.append(dict(zip(fields, cells)))
    return rows


def query_gaia(ra, dec, radius_arcsec, max_attempts=15, timeout=40):
    params = {
        "TABLE": GAIA_DR4_TABLE,
        "IDCOL": "source_id",
        "RACOL": "ra",
        "DECCOL": "dec",
        "RA": f"{float(ra):.8f}",
        "DEC": f"{float(dec):.8f}",
        "SR": f"{float(radius_arcsec) / 3600.0:.8f}",
    }
    url = GAIA_DR4_CONE_URL + "?" + urllib.parse.urlencode(params)
    last_error = None
    for attempt in range(max(1, int(max_attempts))):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": GAIA_DR4_UA, "Accept": "application/xml"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                body = resp.read().decode("utf-8", "replace")
            return parse_votable(body)
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8", "replace")[:200]
            except Exception:
                pass
            last_error = f"HTTP {exc.code}: {detail}"
        except Exception as exc:
            last_error = f"{type(exc).__name__}: {exc}"
        if attempt + 1 < max(1, int(max_attempts)):
            time.sleep(min(9.0, 3.5 + 1.2 * attempt + 0.5 * (attempt % 3)))
    raise GaiaLookupError(f"Gaia DR4 cone search failed after {max_attempts} attempts: {last_error}")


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
                    "User-Agent": "cascn-fink-gaia-manual",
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


def parse_float(v):
    try:
        if v in (None, "", "null", "NaN"):
            return None
        n = float(v)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError):
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--alert-id", type=int, required=True)
    ap.add_argument("--object-id", default="")
    ap.add_argument("--ra", type=float, required=True)
    ap.add_argument("--dec", type=float, required=True)
    ap.add_argument("--radius-arcsec", type=float, default=5.0)
    ap.add_argument("--worker-url", required=True)
    ap.add_argument("--secret", default="")
    ap.add_argument("--max-attempts", type=int, default=15)
    args = ap.parse_args()
    radius = max(0.5, min(float(args.radius_arcsec or 5.0), 60.0))
    started = time.time()
    try:
        rows = query_gaia(args.ra, args.dec, radius, max_attempts=args.max_attempts)
        matches = []
        for row in rows:
            sra = parse_float(row.get("ra"))
            sdec = parse_float(row.get("dec"))
            if sra is None or sdec is None:
                continue
            sep = angular_separation_arcsec(args.ra, args.dec, sra, sdec)
            if sep > radius + 0.05:
                continue
            matches.append({
                "source_id": (row.get("source_id") or "").strip(),
                "ra": sra,
                "dec": sdec,
                "separation_arcsec": round(sep, 4),
                "phot_variable_flag": (row.get("phot_variable_flag") or "").strip().upper(),
                "phot_variable_score": parse_float(row.get("phot_variable_score")),
                "phot_variable_best_class": (row.get("phot_variable_best_class") or "").strip(),
                "phot_g_mean_mag": parse_float(row.get("phot_g_mean_mag")),
            })
        matches.sort(key=lambda m: m["separation_arcsec"])
        variable_matches = [m for m in matches if m["phot_variable_flag"] == "VARIABLE"]
        payload = {
            "alert_id": args.alert_id,
            "object_id": args.object_id,
            "ok": True,
            "checked_at": now_iso(),
            "elapsed_sec": round(time.time() - started, 2),
            "catalog": GAIA_DR4_TABLE,
            "radius_arcsec": radius,
            "n_sources": len(matches),
            "variable": bool(variable_matches),
            "possible_count": len([m for m in matches if m["phot_variable_flag"] == "POSSIBLE"]),
            "variable_count": len(variable_matches),
            "nearest": matches[0] if matches else None,
            "matches": matches,
        }
        resp = post_json(
            args.worker_url,
            f"/api/fink/internal/manual-gaia-result/{args.alert_id}",
            payload,
            args.secret,
        )
        print(
            f"[gaia-manual] alert={args.alert_id} object={args.object_id} "
            f"n={len(matches)} variable={len(variable_matches)} elapsed={payload['elapsed_sec']}s "
            f"callback={json.dumps(resp, ensure_ascii=False)[:160]}",
            flush=True,
        )
        return 0
    except Exception as exc:
        err = f"{type(exc).__name__}: {exc}"
        if args.secret:
            err = err.replace(args.secret, "***")
        err = err[:500]
        print(f"[gaia-manual] ERROR alert={args.alert_id}: {err}", flush=True)
        try:
            post_json(
                args.worker_url,
                f"/api/fink/internal/manual-gaia-fail/{args.alert_id}",
                {"alert_id": args.alert_id, "error": err},
                args.secret,
            )
        except Exception as cb_exc:
            print(f"[gaia-manual] fail callback error: {cb_exc}", flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
