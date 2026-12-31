#!/usr/bin/env python3
"""Manual AAVSO VSX known-variable cone-search check for one CASCN Fink candidate.

Triggered by the member-center Worker through GitHub Actions workflow_dispatch
because the Cloudflare Worker egress cannot reach the VSX services directly.
The public AAVSO VSX website is protected/blocked for automated clients, so we
use the HEASARC-hosted VSX VO cone-search service (table ``aavsovsx``), which
mirrors the AAVSO VSX catalogue.  Results are POSTed back to the Worker and
stored in the candidate's fink_alerts payload (legacy ``gaia_check`` key, now
carrying the VSX catalogue metadata).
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

VSX_CONE_URL = "https://heasarc.gsfc.nasa.gov/xamin/vo/cone"
VSX_TABLE = "aavsovsx"
VSX_CATALOG = "AAVSO VSX (HEASARC aavsovsx VO cone search)"
VSX_UA = "cascn-fink-vsx-manual/1.0"


class VsxLookupError(RuntimeError):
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


def parse_float(v):
    try:
        if v in (None, "", "null", "NaN", "-999", "-999.0"):
            return None
        n = float(v)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError):
        return None


def parse_votable(text):
    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        raise VsxLookupError(f"VSX service returned non-XML response: {text[:160]!r}") from exc
    for elem in root.iter():
        if local_name(elem.tag) == "INFO" and (elem.attrib.get("ID") == "Error" or elem.attrib.get("name") == "Error"):
            raise VsxLookupError(elem.attrib.get("value") or "VSX cone-search error")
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


def query_vsx(ra, dec, radius_arcsec, max_attempts=8, timeout=40):
    """Cone-search the HEASARC VSX table.

    NOTE: the HEASARC xamin ``SR`` parameter is a radius in DEGREES even
    though the returned query text internally converts it to a cone; pass
    radius_arcsec / 3600 so a 30 arcsec search is actually 30 arcsec.
    """
    params = {
        "table": VSX_TABLE,
        "RA": f"{float(ra):.8f}",
        "DEC": f"{float(dec):.8f}",
        "SR": f"{float(radius_arcsec) / 3600.0:.8f}",
    }
    url = VSX_CONE_URL + "?" + urllib.parse.urlencode(params)
    last_error = None
    for attempt in range(max(1, int(max_attempts))):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": VSX_UA, "Accept": "application/xml"})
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
            time.sleep(min(8.0, 2.0 + 1.5 * attempt))
    raise VsxLookupError(f"VSX cone search failed after {max_attempts} attempts: {last_error}")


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
                    "User-Agent": "cascn-fink-vsx-manual",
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


def vsx_match_from_row(row, cand_ra, cand_dec):
    sra = parse_float(row.get("ra"))
    sdec = parse_float(row.get("dec"))
    if sra is None or sdec is None:
        return None
    sep = angular_separation_arcsec(cand_ra, cand_dec, sra, sdec)
    return {
        "name": (row.get("name") or "").strip()[:120],
        "ra": sra,
        "dec": sdec,
        "separation_arcsec": round(sep, 4),
        "variability_type": (row.get("variability_type") or "").strip()[:40],
        "period": parse_float(row.get("period")),
        "period_flag": (row.get("period_flag") or "").strip()[:20],
        "max_mag": parse_float(row.get("max_mag")),
        "max_mag_limit": (row.get("max_mag_limit") or "").strip()[:20],
        "max_mag_flag": (row.get("max_mag_flag") or "").strip()[:20],
        "max_mag_system": (row.get("max_mag_system") or "").strip()[:20],
        "spect_type": (row.get("spect_type") or "").strip()[:40],
        "ref_bibcode_1": (row.get("ref_bibcode_1") or "").strip()[:40],
        "ref_bibcode_2": (row.get("ref_bibcode_2") or "").strip()[:40],
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--alert-id", type=int, required=True)
    ap.add_argument("--object-id", default="")
    ap.add_argument("--ra", type=float, required=True)
    ap.add_argument("--dec", type=float, required=True)
    ap.add_argument("--radius-arcsec", type=float, default=30.0)
    ap.add_argument("--worker-url", required=True)
    ap.add_argument("--secret", default="")
    ap.add_argument("--max-attempts", type=int, default=8)
    args = ap.parse_args()
    radius = max(2.0, min(float(args.radius_arcsec or 30.0), 120.0))
    started = time.time()
    try:
        rows = query_vsx(args.ra, args.dec, radius, max_attempts=args.max_attempts)
        matches = []
        for row in rows:
            m = vsx_match_from_row(row, args.ra, args.dec)
            if m is None:
                continue
            if m["separation_arcsec"] > radius + 0.25:
                continue
            matches.append(m)
        matches.sort(key=lambda m: m["separation_arcsec"])
        matches = matches[:100]
        nearest = matches[0] if matches else None
        payload = {
            "alert_id": args.alert_id,
            "object_id": args.object_id,
            "ok": True,
            "checked_at": now_iso(),
            "elapsed_sec": round(time.time() - started, 2),
            "catalog": VSX_CATALOG,
            "source": "HEASARC xamin VO cone search, table aavsovsx (AAVSO VSX mirror)",
            "radius_arcsec": radius,
            "n_sources": len(matches),
            "variable": bool(matches),
            "variable_count": len(matches),
            "nearest": nearest,
            "matches": matches,
        }
        resp = post_json(
            args.worker_url,
            f"/api/fink/internal/manual-gaia-result/{args.alert_id}",
            payload,
            args.secret,
        )
        print(
            f"[vsx-manual] alert={args.alert_id} object={args.object_id} "
            f"n={len(matches)} nearest={nearest.get('name') if nearest else None} "
            f"sep={nearest.get('separation_arcsec') if nearest else None} "
            f"type={nearest.get('variability_type') if nearest else None} "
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
        print(f"[vsx-manual] ERROR alert={args.alert_id}: {err}", flush=True)
        try:
            post_json(
                args.worker_url,
                f"/api/fink/internal/manual-gaia-fail/{args.alert_id}",
                {"alert_id": args.alert_id, "error": err},
                args.secret,
            )
        except Exception as cb_exc:
            print(f"[vsx-manual] fail callback error: {cb_exc}", flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
