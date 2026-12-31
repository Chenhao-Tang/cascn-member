#!/usr/bin/env python3
"""Manual multi-catalog host-galaxy lookup for one CASCN Fink candidate.

Triggered by the member-center Worker through GitHub Actions workflow_dispatch,
because the Cloudflare Worker egress cannot reach the astronomy catalogues
reliably.  The runner queries, in parallel, four independent host-galaxy
catalogues around the candidate position:

  * SDSS DR18 Galaxy view (SkyServer, cumulative SDSS DR9+ imaging)
  * NED (NASA/IPAC Extragalactic Database, NEDTAP.objdir)
  * Pan-STARRS1 DR2 mean objects (MAST/GSSS VO cone search), extended sources
  * 2MASS All-Sky Extended Source Catalog (IRSA TAP, fp_xsc)

Each catalogue is queried independently and its result (or error) is returned
separately; the nearest galaxy in every catalogue is included.  The result is
POSTed back to the Worker with the shared internal secret and stored in the
candidate's fink_alerts payload.
"""
import argparse
import csv
import io
import json
import math
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone

SDSS_CATALOG = "SDSS DR18 Galaxy (SkyServer, cumulative SDSS DR9+ imaging)"
SDSS_UA = "cascn-fink-sdss-manual/2.0"
SDSS_SQL_ENDPOINTS = [
    "https://skyserver.sdss.org/dr18/SkyServerWS/SearchTools/SqlSearch",
]

NED_TAP_URL = "https://ned.ipac.caltech.edu/tap/sync"
NED_CATALOG = "NED (NASA/IPAC Extragalactic Database, NEDTAP.objdir)"
NED_UA = "cascn-fink-galaxy-manual/2.0"

PS1_CONE_URL = "https://gsss.stsci.edu/webservices/vo/CatalogSearch.aspx"
PS1_CATALOG = "Pan-STARRS1 DR2 mean objects (MAST/GSSS VO cone search)"
PS1_UA = "cascn-fink-galaxy-manual/2.0"

XSC_TAP_URL = "https://irsa.ipac.caltech.edu/TAP/sync"
XSC_CATALOG = "2MASS All-Sky Extended Source Catalog (IRSA fp_xsc)"
XSC_UA = "cascn-fink-galaxy-manual/2.0"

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


class CatalogLookupError(RuntimeError):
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
    if v is None:
        return None
    s = str(v).strip()
    if s == "" or s.lower() in ("null", "nan", "none", "-999", "-999.0", "-999.000"):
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


def luminosity_distance_mpc(z, h0=70.0, om=0.3):
    """Approximate flat-LambdaCDM luminosity distance (Mpc) from redshift."""
    try:
        zz = float(z)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(zz) or zz <= 0.0005 or zz > 2.0:
        return None
    ol = 1.0 - om
    n = 64
    # Simpson's rule over z' in [0, z]
    h = zz / n
    vals = []
    for i in range(n + 1):
        zp = h * i
        vals.append(1.0 / math.sqrt(om * (1.0 + zp) ** 3 + ol))
    total = vals[0] + vals[-1] + 4.0 * sum(vals[1:-1:2]) + 2.0 * sum(vals[2:-1:2])
    integral = total * h / 3.0
    c_km_s = 299792.458
    return round((c_km_s / h0) * (1.0 + zz) * integral, 2)


def parse_votable(text):
    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        raise CatalogLookupError(f"returned non-XML response: {text[:160]!r}") from exc
    for elem in root.iter():
        if local_name(elem.tag) == "INFO" and (elem.attrib.get("ID") == "Error" or elem.attrib.get("name") == "Error"):
            val = elem.attrib.get("value") or ""
            if "Objects found : 0" in val:
                return []
            raise CatalogLookupError(val or "VO cone-search error")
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


def http_text(url, timeout=40, headers=None, data=None, method=None):
    h = {"User-Agent": SDSS_UA}
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", "replace")


# ---------------------------------------------------------------------------
# SDSS DR18
# ---------------------------------------------------------------------------
def query_sdss(sql, max_attempts=3, timeout=35):
    params = {"cmd": sql, "format": "csv"}
    errors = []
    for attempt in range(max(1, int(max_attempts))):
        for endpoint in SDSS_SQL_ENDPOINTS:
            url = endpoint + "?" + urllib.parse.urlencode(params)
            try:
                body = http_text(url, timeout=timeout, headers={"Accept": "text/csv, application/json;q=0.8, */*;q=0.1"})
                stripped = body.lstrip("\ufeff \t\r\n")
                if not stripped:
                    return []
                if stripped.startswith("["):
                    data = json.loads(stripped)
                    if isinstance(data, list):
                        return [dict(x) for x in data if isinstance(x, dict)]
                    errors.append(f"{endpoint} -> unexpected JSON object")
                    continue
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
    raise CatalogLookupError("SDSS SQL query failed: " + " | ".join(errors[-8:]))


def galaxy_dict(row, cand_ra, cand_dec):
    ra = parse_float(row.get("ra"))
    dec = parse_float(row.get("dec"))
    if ra is None or dec is None:
        return None
    sep = angular_separation_arcsec(cand_ra, cand_dec, ra, dec)
    out = {
        "name": f"SDSS objID {parse_int_string(row.get('objID'))}",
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


def attach_sdss_redshifts(galaxy, max_attempts=2):
    obj_id = galaxy.get("objID")
    if obj_id:
        try:
            rows = query_sdss(
                f"SELECT TOP 1 z, zErr, nnCount, nnSpecz FROM Photoz WHERE objID = {obj_id}",
                max_attempts=max_attempts,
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
                max_attempts=max_attempts,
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
    z_best = galaxy.get("spec_z") if galaxy.get("spec_z") is not None else galaxy.get("photo_z")
    galaxy["z"] = z_best
    galaxy["distance_mpc"] = luminosity_distance_mpc(z_best)


def lookup_sdss(ra, dec, radius, max_attempts=3):
    started = time.time()
    result = {
        "id": "sdss",
        "name": SDSS_CATALOG,
        "short_name": "SDSS DR18",
        "source": "SDSS SkyServer DR18 SQL Search (Galaxy + Photoz + SpecObj)",
        "ok": False,
        "error": "",
        "radius_arcsec": radius,
        "elapsed_sec": 0.0,
        "n_galaxies": 0,
        "nearest": None,
        "matches": [],
        "sdss_coverage": None,
        "coverage_checked": False,
        "photoobj_count_2arcmin": None,
        "coverage_radius_arcsec": 120.0,
        "coverage_error": "",
    }
    try:
        radius_arcmin = radius / 60.0
        cols = ", ".join(f"g.{c}" for c in GALAXY_COLUMNS)
        sql = (
            f"SELECT TOP 200 {cols} "
            "FROM Galaxy g "
            "JOIN dbo.fGetNearbyObjEq"
            f"({float(ra):.8f}, {float(dec):.8f}, {radius_arcmin:.8f}) n "
            "ON n.objID = g.objID"
        )
        rows = query_sdss(sql, max_attempts=max_attempts)
        matches = []
        for row in rows:
            g = galaxy_dict(row, ra, dec)
            if g is None:
                continue
            if g["separation_arcsec"] > radius + 0.25:
                continue
            matches.append(g)
        matches.sort(key=lambda m: m["separation_arcsec"])
        nearest = matches[0] if matches else None
        if nearest:
            attach_sdss_redshifts(nearest, max_attempts=min(2, max_attempts))
        result["sdss_coverage"] = True if matches else None
        if not matches:
            # Distinguish "inside SDSS footprint but no galaxy in radius" from
            # "outside SDSS imaging coverage".
            try:
                cov_radius_arcmin = 120.0 / 60.0
                cov_sql = (
                    "SELECT COUNT(*) AS n FROM PhotoObj p "
                    "JOIN dbo.fGetNearbyObjEq("
                    f"{float(ra):.8f}, {float(dec):.8f}, {cov_radius_arcmin:.8f}) n "
                    "ON n.objID = p.objID"
                )
                cov_rows = query_sdss(cov_sql, max_attempts=max_attempts)
                if cov_rows and cov_rows[0].get("n") not in (None, ""):
                    count = max(0, int(float(cov_rows[0]["n"])))
                    result["photoobj_count_2arcmin"] = count
                    result["sdss_coverage"] = count > 0
                    result["coverage_checked"] = True
            except Exception as exc:
                result["coverage_error"] = str(exc)[:240]
        result.update({
            "ok": True,
            "n_galaxies": len(matches),
            "nearest": nearest,
            "matches": matches[:50],
        })
    except Exception as exc:
        result["error"] = f"{type(exc).__name__}: {exc}"[:400]
    result["elapsed_sec"] = round(time.time() - started, 2)
    return result


# ---------------------------------------------------------------------------
# NED TAP
# ---------------------------------------------------------------------------
def ned_is_galaxy(prefphytype):
    """Best-effort filter keeping galaxy-like NED preferred types."""
    if not prefphytype:
        return False
    t = str(prefphytype).strip()
    u = t.upper()
    if not u:
        return False
    # Explicit non-galaxy classes seen around nearby galaxies / transient fields
    if u == "STAR" or u.startswith((
        "SN", "SUPERNOVA", "NOVA", "X-RAY", "XMM", "RADIO", "QSO", "QUASAR",
        "BL LAC", "BLAZAR", "GAMMA", "GRB", "PULSAR", "GCLUST", "GGROUP",
        "GPAIR", "GTRPL", "GROUP", "PAIR", "CLUSTER", "ASSOCIATION", "STAR*",
    )):
        if u.startswith("STARBURST"):
            return True
        return False
    if u.startswith((
        "G", "E", "S", "SB", "SA", "SAB", "S0", "IRR", "DWARF", "SEYFERT",
        "SEY", "LINER", "HII", "AGN", "ULIRG", "LIRG", "BCG", "CD", "BLUE",
        "SPIRAL", "ELLIPTICAL", "LENTICULAR", "COMPACT", "PECULIAR", "STARBURST",
    )):
        return True
    return "GALAXY" in u


def query_ned(ra, dec, radius, max_attempts=3, timeout=40):
    rad_deg = float(radius) / 3600.0
    sql = (
        "SELECT TOP 200 prefname, ra, dec, prefphytype, z, zunc, zflag, z_bibcode, "
        "n_zdf, n_dist, n_class, uncmaja, uncmina, uncposa, pos_bibcode, objid "
        "FROM NEDTAP.objdir "
        f"WHERE CONTAINS(POINT('ICRS',ra,dec),CIRCLE('ICRS',{float(ra):.8f},{float(dec):.8f},{rad_deg:.8f}))=1"
    )
    params = {"REQUEST": "doQuery", "LANG": "ADQL", "FORMAT": "json", "QUERY": sql}
    url = NED_TAP_URL + "?" + urllib.parse.urlencode(params)
    errors = []
    for attempt in range(max(1, int(max_attempts))):
        try:
            body = http_text(url, timeout=timeout, headers={"User-Agent": NED_UA, "Accept": "application/json"})
            data = json.loads(body)
            md = data.get("metadata") or []
            cols = [m.get("name") for m in md]
            rows = []
            for values in data.get("data") or []:
                rows.append(dict(zip(cols, values)))
            return rows
        except Exception as exc:
            errors.append(f"{type(exc).__name__}: {exc}")
            if attempt + 1 < max(1, int(max_attempts)):
                time.sleep(2.0 + 2.0 * attempt)
    raise CatalogLookupError("NED TAP query failed: " + " | ".join(errors[-4:]))


def lookup_ned(ra, dec, radius, max_attempts=3):
    started = time.time()
    result = {
        "id": "ned",
        "name": NED_CATALOG,
        "short_name": "NED",
        "source": "NED TAP (NEDTAP.objdir), galaxy-like preferred types",
        "ok": False,
        "error": "",
        "radius_arcsec": radius,
        "elapsed_sec": 0.0,
        "n_galaxies": 0,
        "nearest": None,
        "matches": [],
    }
    try:
        rows = query_ned(ra, dec, radius, max_attempts=max_attempts)
        matches = []
        skipped_non_galaxy = 0
        for row in rows:
            sra = parse_float(row.get("ra"))
            sdec = parse_float(row.get("dec"))
            if sra is None or sdec is None:
                continue
            ptype = str(row.get("prefphytype") or "").strip()
            if not ned_is_galaxy(ptype):
                skipped_non_galaxy += 1
                continue
            sep = angular_separation_arcsec(ra, dec, sra, sdec)
            if sep > radius + 0.25:
                continue
            z = parse_float(row.get("z"))
            out = {
                "name": (row.get("prefname") or "").strip()[:120],
                "objid": parse_int_string(row.get("objid")),
                "ra": sra,
                "dec": sdec,
                "separation_arcsec": round(sep, 4),
                "separation_arcmin": round(sep / 60.0, 6),
                "type": ptype[:80],
                "z": z,
                "z_unc": parse_float(row.get("zunc")),
                "z_flag": str(row.get("zflag") or "").strip()[:40],
                "z_bibcode": str(row.get("z_bibcode") or "").strip()[:40],
                "z_df_count": parse_float(row.get("n_zdf")),
                "distance_count": parse_float(row.get("n_dist")),
                "class_count": parse_float(row.get("n_class")),
                "unc_major_arcsec": parse_float(row.get("uncmaja")),
                "unc_minor_arcsec": parse_float(row.get("uncmina")),
                "unc_pa_deg": parse_float(row.get("uncposa")),
                "pos_bibcode": str(row.get("pos_bibcode") or "").strip()[:40],
                "distance_mpc": luminosity_distance_mpc(z),
            }
            matches.append(out)
        matches.sort(key=lambda m: m["separation_arcsec"])
        nearest = matches[0] if matches else None
        result.update({
            "ok": True,
            "n_galaxies": len(matches),
            "nearest": nearest,
            "matches": matches[:50],
            "n_objects_seen": len(rows),
            "n_non_galaxy_skipped": skipped_non_galaxy,
        })
    except Exception as exc:
        result["error"] = f"{type(exc).__name__}: {exc}"[:400]
    result["elapsed_sec"] = round(time.time() - started, 2)
    return result


# ---------------------------------------------------------------------------
# Pan-STARRS1 DR2 (GSSS VO cone search)
# ---------------------------------------------------------------------------
def lookup_ps1(ra, dec, radius, max_attempts=3):
    started = time.time()
    result = {
        "id": "panstarrs",
        "name": PS1_CATALOG,
        "short_name": "Pan-STARRS1 DR2",
        "source": "GSSS VO cone search CAT=PS1dr2OBJECTS; extended sources (qualityFlag & 0x3)",
        "ok": False,
        "error": "",
        "note": "",
        "coverage": None,
        "radius_arcsec": radius,
        "elapsed_sec": 0.0,
        "n_galaxies": 0,
        "nearest": None,
        "matches": [],
    }
    try:
        if float(dec) < -30.5:
            result.update({
                "ok": True,
                "coverage": False,
                "note": "Pan-STARRS1 3π 巡天不覆盖 Dec < -30° 的天区。",
                "n_galaxies": 0,
            })
            result["elapsed_sec"] = round(time.time() - started, 2)
            return result
        rad_deg = float(radius) / 3600.0
        params = {"CAT": "PS1dr2OBJECTS", "RA": f"{float(ra):.8f}", "DEC": f"{float(dec):.8f}", "SR": f"{rad_deg:.8f}"}
        url = PS1_CONE_URL + "?" + urllib.parse.urlencode(params)
        errors = []
        rows = None
        for attempt in range(max(1, int(max_attempts))):
            try:
                body = http_text(url, timeout=50, headers={"User-Agent": PS1_UA, "Accept": "application/xml"})
                rows = parse_votable(body)
                break
            except Exception as exc:
                errors.append(f"{type(exc).__name__}: {exc}")
                if attempt + 1 < max(1, int(max_attempts)):
                    time.sleep(2.0 + 2.0 * attempt)
        if rows is None:
            raise CatalogLookupError("PS1 cone search failed: " + " | ".join(errors[-4:]))
        matches = []
        for row in rows:
            sra = parse_float(row.get("RAmean"))
            sdec = parse_float(row.get("DECmean"))
            if sra is None or sdec is None:
                continue
            qflag = parse_float(row.get("qualityFlag"))
            try:
                qf = int(float(qflag)) if qflag is not None else 0
            except (TypeError, ValueError):
                qf = 0
            if (qf & 0x3) == 0:
                continue
            sep = angular_separation_arcsec(ra, dec, sra, sdec)
            if sep > radius + 0.25:
                continue
            out = {
                "name": str(row.get("objName") or "").strip()[:120],
                "objID": parse_int_string(row.get("objID")),
                "ra": sra,
                "dec": sdec,
                "ra_err": parse_float(row.get("RAmeanErr")),
                "dec_err": parse_float(row.get("DECmeanErr")),
                "separation_arcsec": round(sep, 4),
                "separation_arcmin": round(sep / 60.0, 6),
                "type": "extended source (PS1 QF_OBJ_EXT)",
                "qualityFlag": parse_int_string(row.get("qualityFlag")),
                "objInfoFlag": parse_int_string(row.get("objInfoFlag")),
                "nDetections": parse_float(row.get("nDetections")),
                "nStackDetections": parse_float(row.get("nStackDetections")),
            }
            for band in ["g", "r", "i", "z", "y"]:
                out[f"n{band}"] = parse_float(row.get(f"n{band}"))
                out[f"mag_{band}"] = parse_float(row.get(f"{band}MeanKronMag"))
                out[f"psf_{band}"] = parse_float(row.get(f"{band}MeanPSFMag"))
            matches.append(out)
        matches.sort(key=lambda m: m["separation_arcsec"])
        nearest = matches[0] if matches else None
        result.update({
            "ok": True,
            "coverage": True,
            "n_galaxies": len(matches),
            "nearest": nearest,
            "matches": matches[:50],
            "n_objects_seen": len(rows),
        })
    except Exception as exc:
        result["error"] = f"{type(exc).__name__}: {exc}"[:400]
    result["elapsed_sec"] = round(time.time() - started, 2)
    return result


# ---------------------------------------------------------------------------
# 2MASS XSC (IRSA TAP)
# ---------------------------------------------------------------------------
def lookup_2mass(ra, dec, radius, max_attempts=3):
    started = time.time()
    result = {
        "id": "2mass",
        "name": XSC_CATALOG,
        "short_name": "2MASS XSC",
        "source": "IRSA TAP fp_xsc (2MASS All-Sky Extended Source Catalog)",
        "ok": False,
        "error": "",
        "radius_arcsec": radius,
        "elapsed_sec": 0.0,
        "n_galaxies": 0,
        "nearest": None,
        "matches": [],
    }
    try:
        rad_deg = float(radius) / 3600.0
        sql = (
            "SELECT designation, ra, dec, r_k20fe, j_m_k20fe, h_m_k20fe, k_m_k20fe, "
            "j_msig_k20fe, h_msig_k20fe, k_msig_k20fe, k_ba, k_phi, r_3sig "
            "FROM fp_xsc "
            f"WHERE CONTAINS(POINT('ICRS',ra,dec),CIRCLE('ICRS',{float(ra):.8f},{float(dec):.8f},{rad_deg:.8f}))=1"
        )
        params = {"REQUEST": "doQuery", "LANG": "ADQL", "FORMAT": "votable", "QUERY": sql}
        url = XSC_TAP_URL + "?" + urllib.parse.urlencode(params)
        errors = []
        rows = None
        for attempt in range(max(1, int(max_attempts))):
            try:
                body = http_text(url, timeout=50, headers={"User-Agent": XSC_UA, "Accept": "application/xml"})
                if re.search(r'QUERY_STATUS[^>]*value="ERROR"', body):
                    m = re.search(r'<INFO[^>]*QUERY_STATUS[^>]*value="ERROR"[^>]*>(.*?)</INFO>', body, re.S)
                    raise CatalogLookupError("2MASS XSC TAP error: " + (re.sub(r"\s+", " ", m.group(1)).strip()[:300] if m else "QUERY_STATUS=ERROR"))
                rows = parse_votable(body)
                break
            except Exception as exc:
                errors.append(f"{type(exc).__name__}: {exc}")
                if attempt + 1 < max(1, int(max_attempts)):
                    time.sleep(2.0 + 2.0 * attempt)
        if rows is None:
            raise CatalogLookupError("2MASS XSC TAP query failed: " + " | ".join(errors[-4:]))
        matches = []
        for row in rows:
            sra = parse_float(row.get("ra"))
            sdec = parse_float(row.get("dec"))
            if sra is None or sdec is None:
                continue
            sep = angular_separation_arcsec(ra, dec, sra, sdec)
            if sep > radius + 0.25:
                continue
            out = {
                "name": str(row.get("designation") or "").strip()[:120],
                "ra": sra,
                "dec": sdec,
                "separation_arcsec": round(sep, 4),
                "separation_arcmin": round(sep / 60.0, 6),
                "type": "extended source (2MASS XSC)",
                "r_k20fe": parse_float(row.get("r_k20fe")),
                "r_3sig": parse_float(row.get("r_3sig")),
                "j_m_k20fe": parse_float(row.get("j_m_k20fe")),
                "h_m_k20fe": parse_float(row.get("h_m_k20fe")),
                "k_m_k20fe": parse_float(row.get("k_m_k20fe")),
                "j_msig_k20fe": parse_float(row.get("j_msig_k20fe")),
                "h_msig_k20fe": parse_float(row.get("h_msig_k20fe")),
                "k_msig_k20fe": parse_float(row.get("k_msig_k20fe")),
                "k_ba": parse_float(row.get("k_ba")),
                "k_phi": parse_float(row.get("k_phi")),
            }
            matches.append(out)
        matches.sort(key=lambda m: m["separation_arcsec"])
        nearest = matches[0] if matches else None
        result.update({
            "ok": True,
            "n_galaxies": len(matches),
            "nearest": nearest,
            "matches": matches[:50],
            "n_objects_seen": len(rows),
        })
    except Exception as exc:
        result["error"] = f"{type(exc).__name__}: {exc}"[:400]
    result["elapsed_sec"] = round(time.time() - started, 2)
    return result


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
                    "User-Agent": "cascn-fink-galaxy-manual",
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
    ap.add_argument("--print-only", action="store_true", help="Print catalog results as JSON instead of POSTing back")
    args = ap.parse_args()
    radius = max(5.0, min(float(args.radius_arcsec or 30.0), 120.0))
    started = time.time()
    try:
        tasks = {
            "sdss": lambda: lookup_sdss(args.ra, args.dec, radius, max_attempts=args.max_attempts),
            "ned": lambda: lookup_ned(args.ra, args.dec, radius, max_attempts=args.max_attempts),
            "panstarrs": lambda: lookup_ps1(args.ra, args.dec, radius, max_attempts=args.max_attempts),
            "2mass": lambda: lookup_2mass(args.ra, args.dec, radius, max_attempts=args.max_attempts),
        }
        catalogs_map = {}
        with ThreadPoolExecutor(max_workers=4) as ex:
            futs = {ex.submit(fn): key for key, fn in tasks.items()}
            for fut in as_completed(futs):
                key = futs[fut]
                try:
                    catalogs_map[key] = fut.result()
                except Exception as exc:
                    catalogs_map[key] = {
                        "id": key, "name": key, "ok": False,
                        "error": f"{type(exc).__name__}: {exc}"[:400],
                        "n_galaxies": 0, "nearest": None, "matches": [], "radius_arcsec": radius,
                    }
        ordered = [catalogs_map[k] for k in ["sdss", "ned", "panstarrs", "2mass"]]
        sdss = catalogs_map["sdss"]
        ok_catalogs = [c for c in ordered if c.get("ok")]
        nearest_candidates = []
        for c in ok_catalogs:
            n = c.get("nearest")
            if isinstance(n, dict) and n.get("separation_arcsec") is not None:
                nearest_candidates.append({
                    "catalog_id": c.get("id"),
                    "catalog": c.get("short_name") or c.get("name"),
                    "name": n.get("name") or n.get("objID") or "",
                    "separation_arcsec": n.get("separation_arcsec"),
                    "ra": n.get("ra"),
                    "dec": n.get("dec"),
                })
        nearest_candidates.sort(key=lambda x: x.get("separation_arcsec", 1e9))
        nearest_any = nearest_candidates[0] if nearest_candidates else None
        if not ok_catalogs:
            errs = "; ".join(f"{c.get('id')}: {c.get('error','')}" for c in ordered)
            raise CatalogLookupError(f"全部星系星表查询失败：{errs[:800]}")
        payload = {
            "alert_id": args.alert_id,
            "object_id": args.object_id,
            "ok": True,
            "checked_at": now_iso(),
            "elapsed_sec": round(time.time() - started, 2),
            "catalog": SDSS_CATALOG,
            "source": "SDSS SkyServer DR18 + NED TAP + Pan-STARRS1 DR2 VO + 2MASS XSC (IRSA TAP)",
            "radius_arcsec": radius,
            "n_galaxies": sdss.get("n_galaxies", 0),
            "nearest": sdss.get("nearest"),
            "matches": sdss.get("matches", []),
            "sdss_coverage": sdss.get("sdss_coverage"),
            "coverage_checked": sdss.get("coverage_checked", False),
            "photoobj_count_2arcmin": sdss.get("photoobj_count_2arcmin"),
            "coverage_radius_arcsec": sdss.get("coverage_radius_arcsec", 120.0),
            "coverage_error": sdss.get("coverage_error", ""),
            "catalogs": ordered,
            "nearest_any": nearest_any,
        }
        if args.print_only:
            print(json.dumps(payload, ensure_ascii=False, indent=2), flush=True)
            return 0
        resp = post_json(
            args.worker_url,
            f"/api/fink/internal/manual-sdss-result/{args.alert_id}",
            payload,
            args.secret,
        )
        print(
            f"[galaxy-manual] alert={args.alert_id} object={args.object_id} radius={radius} "
            f"ok={','.join(c['id'] for c in ok_catalogs)} nearest_any={nearest_any} "
            f"elapsed={payload['elapsed_sec']}s callback={json.dumps(resp, ensure_ascii=False)[:160]}",
            flush=True,
        )
        return 0
    except Exception as exc:
        err = f"{type(exc).__name__}: {exc}"
        if args.secret:
            err = err.replace(args.secret, "***")
        err = err[:500]
        print(f"[galaxy-manual] ERROR alert={args.alert_id}: {err}", flush=True)
        if args.print_only:
            return 1
        try:
            post_json(
                args.worker_url,
                f"/api/fink/internal/manual-sdss-fail/{args.alert_id}",
                {"alert_id": args.alert_id, "error": err},
                args.secret,
            )
        except Exception as cb_exc:
            print(f"[galaxy-manual] fail callback error: {cb_exc}", flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
