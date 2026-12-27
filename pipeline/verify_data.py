#!/usr/bin/env python3
"""CASCN 在线查验流水线。

由 CASCN 成员中心 Worker 触发的 GitHub Actions 工作流调用：
  1. 从内部接口领取查验任务（含 B2 原图预签名下载链接）；
  2. 读取 FITS 图像与 WCS；无 WCS 时调用本地 astrometry.net 索引做离线 WCS 解算
     （上传时填写的中心 RA/Dec 仅作为加速提示与解算失败时的后备）；
  3. 通过 CDS HiPS2FITS 获取同 WCS 历史模板，按 SDSS DR9 → Pan-STARRS1 DR1 → DSS2
     级联回退并校验有效覆盖；
  4. 星点投票精调平移对齐 + 流量定标；
  5. 按 Zackay/Ofek/Gal-Yam (2016) ZOGY 公式做差分与匹配滤波；
  6. 通过 ESA Gaia DR4/DR3 TAP 轮换 + 缓存做锥形搜索，青色圈标已知星、紫色圈标变星；
  7. 生成黑白差分三联图与三份带 WCS 的 FITS（科学图/模板图/差分图）并回传 Worker。

也支持本地模式：
  python pipeline/verify_data.py --input test.fits --output-dir out --band r
"""

import argparse
import io
import json
import math
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import requests
from astropy.io import fits
from astropy.modeling import fitting, models
from astropy.wcs import WCS
from matplotlib.patches import Circle
from scipy import ndimage
from scipy.interpolate import RectBivariateSpline

MAX_DIM = 1100
GAIA_TOP = 1500
UA = {"User-Agent": "CASCN-Verify/1.0 (online data verification)"}
HIPS_URL = "https://alasky.cds.unistra.fr/hips-image-services/hips2fits"
GAIA_TAP = "https://gea.esac.esa.int/tap-server/tap/sync"
GAIA_RELEASES = [
    ("DR4", "gaiadr4.gaia_source"),
    ("DR3", "gaiadr3.gaia_source"),
]


_T0 = time.time()


def log(msg):
    print(f"[verify +{time.time() - _T0:.1f}s] {msg}", flush=True)


def robust_std(arr):
    a = np.asarray(arr, dtype=float).ravel()
    a = a[np.isfinite(a)]
    if a.size == 0:
        return 1.0
    med = float(np.median(a))
    mad = float(np.median(np.abs(a - med)))
    s = 1.4826 * mad
    if not np.isfinite(s) or s <= 0:
        s = float(np.std(a))
    return float(s if np.isfinite(s) and s > 0 else 1.0)


def parse_angle(raw, is_ra):
    s = str(raw or "").strip()
    if not s:
        return None
    try:
        val = float(s)
        return val % 360.0 if is_ra else val
    except ValueError:
        pass
    sign = -1.0 if (not is_ra and s.lstrip().startswith(("-", "−"))) else 1.0
    s = s.replace("−", "-").replace("+", "")
    s = s.replace("h", ":").replace("m", ":").replace("s", "")
    s = s.replace("d", ":").replace("°", ":").replace("′", ":").replace("'", ":")
    s = s.replace("″", "").replace('"', "").replace("：", ":")
    parts = [p for p in re.split(r"[:\s]+", s) if p.strip() not in ("", "-")]
    try:
        nums = [abs(float(p)) for p in parts]
    except ValueError:
        return None
    if not nums:
        return None
    if len(nums) >= 3:
        val = nums[0] + nums[1] / 60.0 + nums[2] / 3600.0
    elif len(nums) == 2:
        val = nums[0] + nums[1] / 60.0
    else:
        val = nums[0]
    if is_ra:
        # 两段/三段且原串含时分秒符号或空格，按小时转换为度
        looks_sexagesimal = len(parts) >= 2
        val = val * 15.0 if looks_sexagesimal else val
        return val % 360.0
    return sign * val


def downsample_image(data, factor):
    if factor <= 1:
        return np.asarray(data, dtype=float)
    h, w = data.shape
    nh, nw = h // factor, w // factor
    if nh < 16 or nw < 16:
        return np.asarray(data, dtype=float)
    crop = np.asarray(data[: nh * factor, : nw * factor], dtype=float)
    finite = np.isfinite(crop)
    vals = np.where(finite, crop, 0.0)
    sums = vals.reshape(nh, factor, nw, factor).sum(axis=(1, 3))
    counts = finite.reshape(nh, factor, nw, factor).sum(axis=(1, 3))
    out = np.full((nh, nw), np.nan, dtype=float)
    ok = counts > 0
    out[ok] = sums[ok] / counts[ok]
    return out


def scale_wcs_for_factor(wcs, factor):
    if factor <= 1:
        return wcs
    w2 = wcs.deepcopy()
    orig_crpix = np.asarray(wcs.wcs.crpix, dtype=float)
    cd = np.asarray(wcs.pixel_scale_matrix, dtype=float) * factor
    w2.sip = None
    w2.wcs.cd = cd
    w2.wcs.crpix = (orig_crpix + (factor - 1) / 2.0) / factor
    w2.wcs.set()
    return w2


def wcs_to_hips_dict(wcs, width, height):
    cd = np.asarray(wcs.pixel_scale_matrix, dtype=float)
    return {
        "NAXIS": 2,
        "NAXIS1": int(width),
        "NAXIS2": int(height),
        "CTYPE1": "RA---TAN",
        "CTYPE2": "DEC--TAN",
        "CRVAL1": float(wcs.wcs.crval[0]),
        "CRVAL2": float(wcs.wcs.crval[1]),
        "CRPIX1": float(wcs.wcs.crpix[0]),
        "CRPIX2": float(wcs.wcs.crpix[1]),
        "CD1_1": float(cd[0, 0]),
        "CD1_2": float(cd[0, 1]),
        "CD2_1": float(cd[1, 0]),
        "CD2_2": float(cd[1, 1]),
        "RADESYS": "ICRS",
    }


def extract_first_fits(path):
    p = Path(path)
    if p.suffix.lower() == ".zip":
        with zipfile.ZipFile(p) as z:
            names = [
                n
                for n in z.namelist()
                if n.lower().endswith((".fits", ".fit", ".fts", ".fits.gz", ".fit.gz"))
                and not Path(n).name.startswith(".")
                and not n.endswith("/")
            ]
            if not names:
                raise RuntimeError("ZIP 包中没有找到 FITS 文件")
            out = p.parent / ("_fits_" + Path(names[0]).name)
            with open(out, "wb") as f:
                f.write(z.read(names[0]))
            return str(out)
    return str(p)


def load_science_frame(path, job):
    fits_path = extract_first_fits(path)
    notes = []
    with fits.open(fits_path, memmap=False) as hdul:
        picked = None
        for idx, hdu in enumerate(hdul):
            data = getattr(hdu, "data", None)
            if data is None or getattr(data, "ndim", 0) < 2:
                continue
            if max(data.shape[-2:]) < 32:
                continue
            picked = (idx, hdu, np.asarray(data, dtype=float), hdu.header.copy())
            break
        if picked is None:
            raise RuntimeError("FITS 文件中没有可用的二维图像数据")
        idx, hdu, data, header = picked
        if data.ndim == 3:
            notes.append(f"三维数据取第 1 层（原始形状 {list(data.shape)}）")
            data = data[0]
        elif data.ndim > 3:
            data = np.squeeze(data)
            while data.ndim > 2:
                data = data[0]
        wcs = None
        try:
            w = WCS(header)
            if w.has_celestial:
                wc = w.celestial
                cd = np.asarray(wc.pixel_scale_matrix, dtype=float)
                if np.all(np.isfinite(cd)) and np.all(np.isfinite(wc.wcs.crval)):
                    wcs = wc
        except Exception:
            wcs = None

    if wcs is None:
        solved_wcs, solve_notes = solve_wcs_offline(fits_path, data, header, job)
        notes.extend(solve_notes)
        if solved_wcs is not None:
            wcs = solved_wcs
    if wcs is None:
        ra = parse_angle(job.get("ra"), True)
        dec = parse_angle(job.get("dec"), False)
        if ra is None or dec is None:
            raise RuntimeError(
                "FITS 缺少 WCS，离线 astrometry.net 解算未成功；"
                "请确认已配置本地索引文件，或在备注填写像素尺度并填写中心 RA/Dec（J2000）作为后备"
            )
        note = (job.get("note") or "").lower()
        scale_arcsec = infer_pixel_scale_arcsec(header, job) or 1.0
        h, w = data.shape
        wcs = WCS(naxis=2)
        wcs.wcs.ctype = ["RA---TAN", "DEC--TAN"]
        wcs.wcs.crval = [float(ra), float(dec)]
        wcs.wcs.crpix = [w / 2.0 + 0.5, h / 2.0 + 0.5]
        s = scale_arcsec / 3600.0
        wcs.wcs.cd = np.array([[-s, 0.0], [0.0, s]], dtype=float)
        wcs.wcs.set()
        notes.append(f"FITS 无 WCS 且离线解算失败，后备使用上传坐标（假设 {scale_arcsec:.2f} 角秒/像素，北向上东向左）")
    return data, wcs, header, notes


def resolve_astrometry_index_dir():
    """返回包含本地 astrometry.net 索引文件的目录；未配置时返回空字符串。"""
    raw = str(os.environ.get("ASTROMETRY_INDEX_DIR", "") or "").strip()
    candidates = []
    if raw:
        candidates.append(raw)
    candidates.extend(["/usr/share/astrometry", "/usr/local/share/astrometry"])
    for c in candidates:
        p = Path(c)
        try:
            if p.is_dir() and any(p.glob("index-*.fits*")):
                return str(p)
        except OSError:
            continue
    return ""


def infer_pixel_scale_arcsec(header, job):
    """从备注或常见 FITS 头字段推断原始像素尺度（角秒/像素）。"""
    note = (job.get("note") or "").lower()
    m = re.search(
        r"(\d+(?:\.\d+)?)\s*(?:arcsec|as|角秒)\s*/?\s*(?:px|pix|pixel|像素)", note
    )
    if m:
        try:
            val = float(m.group(1))
            if 0.05 <= val <= 60:
                return val
        except ValueError:
            pass
    for key in ("PIXSCALE", "PIXSCALE1", "SECPIX", "SECPIX1", "PLATESCALE"):
        if key in header:
            try:
                val = abs(float(header.get(key)))
                if 0.05 <= val <= 60:
                    return val
            except (TypeError, ValueError):
                pass
    try:
        focal = header.get("FOCALLEN")
        pixsz = header.get("XPIXSZ", header.get("PIXSIZE1"))
        if focal is not None and pixsz is not None:
            focal_mm = float(focal)
            pix_um = float(pixsz)
            if focal_mm > 1 and 0.5 <= pix_um <= 50:
                val = 206.2648 * pix_um / focal_mm
                if 0.05 <= val <= 60:
                    return val
    except (TypeError, ValueError):
        pass
    return None


def _header_to_celestial_wcs(hdr):
    try:
        w = WCS(hdr)
        if not w.has_celestial:
            return None
        wc = w.celestial
        cd = np.asarray(wc.pixel_scale_matrix, dtype=float)
        if not (np.all(np.isfinite(cd)) and np.all(np.isfinite(wc.wcs.crval))):
            return None
        return wc
    except Exception:
        return None


def _unscale_wcs_for_factor(wcs, factor):
    """把在降采样后的像素网格上解出的 WCS 还原到原始像素网格。"""
    if factor <= 1:
        return wcs
    w = WCS(naxis=2)
    w.wcs.ctype = ["RA---TAN", "DEC--TAN"]
    w.wcs.crval = np.asarray(wcs.wcs.crval[:2], dtype=float)
    crpix = np.asarray(wcs.wcs.crpix[:2], dtype=float)
    w.wcs.crpix = crpix * float(factor) - (float(factor) - 1.0) / 2.0
    w.wcs.cd = np.asarray(wcs.pixel_scale_matrix, dtype=float) / float(factor)
    try:
        w.wcs.radesys = wcs.wcs.radesys or "ICRS"
    except Exception:
        w.wcs.radesys = "ICRS"
    w.wcs.set()
    return w


def solve_wcs_offline(fits_path, data, header, job):
    """调用本机 astrometry.net（solve-field + 本地索引）做离线盲解 WCS。

    返回 (wcs 或 None, notes)。无 WCS 的 FITS 会按 MAX_DIM 降采样后送入
    solve-field，避免大图处理过慢；解出的线性 WCS 再还原到原始像素尺度。
    未找到 solve-field 或索引目录时返回 (None, ...)，由调用方决定是否用 RA/Dec 后备。
    """
    notes = []
    tool = shutil.which("solve-field")
    if not tool:
        notes.append("未找到 astrometry.net 的 solve-field，跳过离线 WCS 解算")
        return None, notes
    index_dir = resolve_astrometry_index_dir()
    if not index_dir:
        notes.append("未找到本地 astrometry.net 索引目录（ASTROMETRY_INDEX_DIR），跳过离线 WCS 解算")
        return None, notes
    if data.ndim != 2:
        notes.append("图像不是二维数据，跳过离线 WCS 解算")
        return None, notes
    h0, w0 = data.shape
    factor = max(1, int(math.ceil(max(h0, w0) / MAX_DIM)))
    small = downsample_image(data, factor)
    small = np.asarray(small, dtype=float)
    finite = small[np.isfinite(small)]
    if finite.size < 100:
        notes.append("图像有效像素不足，跳过离线 WCS 解算")
        return None, notes
    med = float(np.median(finite))
    small = np.where(np.isfinite(small), small - med, 0.0)
    # 去掉单像素坏值，避免影响源提取
    sigma = robust_std(small)
    if sigma > 0:
        small = np.clip(small, -10.0 * sigma, 20000.0 * sigma)
    try:
        timeout = int(os.environ.get("ASTROMETRY_TIMEOUT", "180") or "180")
    except ValueError:
        timeout = 180
    tmpdir = tempfile.mkdtemp(prefix="cascn_astro_")
    try:
        solve_file = Path(tmpdir) / "input.fits"
        fits.PrimaryHDU(data=small.astype(np.float32)).writeto(solve_file, overwrite=True)
        # solve-field 没有 --index-dir/--timeout/--center-ra 参数；
        # 索引目录通过 astrometry-engine 配置文件指定，限时用 --cpulimit。
        cfg_file = Path(tmpdir) / "astrometry.cfg"
        cfg_file.write_text(
            "inparallel\n"
            f"add_path {index_dir}\n"
            "autoindex\n"
            f"cpulimit {int(timeout)}\n",
            encoding="utf-8",
        )
        cmd = [
            tool,
            "--dir",
            tmpdir,
            "--overwrite",
            "--no-plots",
            "--config",
            str(cfg_file),
            "--downsample",
            "1",
            "--tweak-order",
            "1",
            "--cpulimit",
            str(timeout),
            "input.fits",
        ]
        ra = parse_angle(job.get("ra"), True)
        dec = parse_angle(job.get("dec"), False)
        if ra is not None and dec is not None:
            cmd += [
                "--ra",
                f"{ra:.6f}",
                "--dec",
                f"{dec:.6f}",
                "--radius",
                "15",
            ]
        scale_hint = infer_pixel_scale_arcsec(header, job)
        if scale_hint is not None:
            scale_small = scale_hint * factor
            cmd += [
                "--scale-units",
                "arcsecperpix",
                "--scale-low",
                f"{scale_small * 0.65:.4f}",
                "--scale-high",
                f"{scale_small * 1.55:.4f}",
            ]
        t0 = time.time()
        log(f"running offline astrometry solve ({w0}x{h0} -> {small.shape[1]}x{small.shape[0]})")
        try:
            proc = subprocess.run(
                cmd,
                cwd=tmpdir,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                timeout=timeout + 60,
            )
            out = proc.stdout or ""
            rc = proc.returncode
        except subprocess.TimeoutExpired as e:
            out = (e.stdout or "") if isinstance(e.stdout, str) else ""
            rc = -9
            notes.append(f"astrometry.net 离线解算超时（>{timeout}s）")
        elapsed = time.time() - t0
        if rc != 0:
            lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
            tail = lines[-12:]
            log(f"offline solve failed rc={rc}: {' | '.join(tail)[:1200]}")
            notes.append(f"astrometry.net 离线解算未成功（返回码 {rc}）")
            return None, notes
        solved_header = None
        candidates = list(Path(tmpdir).glob("*.new")) + list(Path(tmpdir).glob("*.wcs.fits"))
        for cand in candidates:
            try:
                hdr = fits.getheader(cand)
                if _header_to_celestial_wcs(hdr) is not None:
                    solved_header = hdr
                    break
            except Exception:
                continue
        if solved_header is None:
            wcs_txt = Path(tmpdir) / "input.wcs"
            if wcs_txt.exists():
                try:
                    hdr = fits.Header.fromtextfile(str(wcs_txt))
                    if _header_to_celestial_wcs(hdr) is not None:
                        solved_header = hdr
                except Exception:
                    solved_header = None
        if solved_header is None:
            notes.append("astrometry.net 未返回可用的 WCS")
            log("offline solve produced no WCS header")
            return None, notes
        w_small = _header_to_celestial_wcs(solved_header)
        w_orig = _unscale_wcs_for_factor(w_small, factor)
        ra_c = float(w_orig.wcs.crval[0]) % 360.0
        dec_c = float(w_orig.wcs.crval[1])
        scale_orig = math.sqrt(abs(float(np.linalg.det(w_orig.pixel_scale_matrix)))) * 3600.0
        log(
            f"offline WCS solved in {elapsed:.1f}s: center RA={ra_c:.5f} Dec={dec_c:+.5f}, "
            f"scale={scale_orig:.3f} arcsec/px"
        )
        notes.append(
            f"FITS 无 WCS，已用离线 astrometry.net 解算（{elapsed:.1f}s，{w0}x{h0} 原图，"
            f"{scale_orig:.3f}″/px，中心 {ra_c:.5f}° {dec_c:+.5f}°）"
        )
        return w_orig, notes
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def pick_band(job_band, header):
    b = str(job_band or "").strip().lower()
    if b in ("u", "g", "r", "i", "z"):
        return b
    for key in ("FILTER", "FILT1", "FILTER1", "BAND", "INSFILT", "FILTER2"):
        if key not in header:
            continue
        raw = str(header.get(key, "")).strip().lower()
        if not raw:
            continue
        m = re.search(r"(?:^|[^a-z])([ugriz])(?:$|[^a-z])", raw)
        if m:
            return m.group(1)
        for ch in raw:
            if ch in "ugriz":
                return ch
    return "r"


def subtract_background(img):
    arr = np.array(img, dtype=float, copy=True)
    finite = np.isfinite(arr)
    if finite.sum() == 0:
        raise RuntimeError("图像没有有效像素")
    med = float(np.median(arr[finite]))
    arr[~finite] = med
    h, w = arr.shape
    ny = min(12, max(3, h // 80))
    nx = min(12, max(3, w // 80))
    yedges = np.linspace(0, h, ny + 1).astype(int)
    xedges = np.linspace(0, w, nx + 1).astype(int)
    grid = np.zeros((ny, nx), dtype=float)
    for j in range(ny):
        for i in range(nx):
            block = arr[yedges[j] : yedges[j + 1], xedges[i] : xedges[i + 1]].ravel()
            if block.size == 0:
                grid[j, i] = med
                continue
            b = block
            for _ in range(2):
                m = float(np.median(b))
                s = 1.4826 * float(np.median(np.abs(b - m)))
                if s > 0:
                    b = b[np.abs(b - m) < 3.0 * s]
                if b.size < 8:
                    break
            grid[j, i] = float(np.median(b)) if b.size else med
    if ny >= 3 and nx >= 3:
        grid = ndimage.median_filter(grid, size=3, mode="nearest")
    yc = (yedges[:-1] + yedges[1:]) / 2.0
    xc = (xedges[:-1] + xedges[1:]) / 2.0
    if ny >= 2 and nx >= 2 and yc[-1] > yc[0] and xc[-1] > xc[0]:
        try:
            spl = RectBivariateSpline(yc, xc, grid, kx=1, ky=1)
            bg_full = spl(np.arange(h, dtype=float), np.arange(w, dtype=float), grid=True)
        except Exception:
            bg_full = ndimage.zoom(
                grid, (h / ny, w / nx), order=1, mode="nearest"
            )
            bg_full = bg_full[:h, :w]
            if bg_full.shape != (h, w):
                bg_full = np.full((h, w), med, dtype=float)
    else:
        bg_full = np.full((h, w), med, dtype=float)
    resid = arr - bg_full
    sigma = robust_std(resid)
    return resid, sigma, med


def detect_peaks(img, max_peaks=80, thresh_sigma=5.0):
    h, w = img.shape
    margin = 5
    if h < 20 or w < 20:
        return np.zeros((0, 2), dtype=int)
    sm = ndimage.gaussian_filter(img, 1.2, mode="nearest")
    med = float(np.median(sm))
    sig = robust_std(sm)
    mx = ndimage.maximum_filter(sm, size=7, mode="nearest")
    ys, xs = np.where((sm == mx) & (sm > med + thresh_sigma * sig))
    keep = (ys >= margin) & (ys < h - margin) & (xs >= margin) & (xs < w - margin)
    ys, xs = ys[keep], xs[keep]
    if len(xs) == 0:
        return np.zeros((0, 2), dtype=int)
    vals = sm[ys, xs]
    order = np.argsort(vals)[::-1]
    return np.stack([xs[order], ys[order]], axis=1)[:max_peaks]


def estimate_psf_sigma(img):
    h, w = img.shape
    peaks = detect_peaks(img, max_peaks=45, thresh_sigma=6.0)
    if len(peaks) == 0:
        peaks = detect_peaks(img, max_peaks=45, thresh_sigma=4.5)
    r = 7
    fitted = []
    moments = []
    fitter = fitting.LevMarLSQFitter()
    yy, xx = np.mgrid[-r : r + 1, -r : r + 1]
    for x, y in peaks:
        x = int(x)
        y = int(y)
        if x < r or y < r or x >= w - r or y >= h - r:
            continue
        raw_stamp = img[y - r : y + r + 1, x - r : x + r + 1]
        ring = np.concatenate(
            [raw_stamp[0, :], raw_stamp[-1, :], raw_stamp[:, 0], raw_stamp[:, -1]]
        )
        local_bg = float(np.median(ring))
        stamp = raw_stamp - local_bg
        peak_val = float(np.nanmax(stamp))
        if not np.isfinite(peak_val) or peak_val <= 0:
            continue
        # 2D Gaussian fit (more accurate than raw second moments on noisy stamps)
        try:
            amp0 = max(peak_val, 1e-6)
            g0 = models.Gaussian2D(
                amplitude=amp0,
                x_mean=0.0,
                y_mean=0.0,
                x_stddev=2.0,
                y_stddev=2.0,
                bounds={
                    "amplitude": (amp0 * 0.2, amp0 * 3.0),
                    "x_mean": (-2.0, 2.0),
                    "y_mean": (-2.0, 2.0),
                    "x_stddev": (0.45, 8.0),
                    "y_stddev": (0.45, 8.0),
                },
            )
            fit = fitter(g0, xx, yy, stamp)
            sx = float(fit.x_stddev.value)
            sy = float(fit.y_stddev.value)
            if 0.4 <= sx <= 9.0 and 0.4 <= sy <= 9.0:
                elong = max(sx, sy) / max(min(sx, sy), 1e-6)
                if elong <= 2.2:
                    fitted.append(math.sqrt(sx * sy))
        except Exception:
            pass
        # fallback moment estimate
        wgt = np.clip(stamp, 0.0, None)
        total = float(wgt.sum())
        if total > 0 and np.isfinite(total):
            cx = float((wgt * xx).sum() / total)
            cy = float((wgt * yy).sum() / total)
            vx = float((wgt * (xx - cx) ** 2).sum() / total)
            vy = float((wgt * (yy - cy) ** 2).sum() / total)
            mom = max(0.25, (vx + vy) / 2.0 - 1.0 / 12.0)
            sig = math.sqrt(mom)
            if 0.4 <= sig <= 9.0:
                moments.append(sig)
    vals = fitted if len(fitted) >= 3 else (fitted + moments)
    if not vals:
        return 1.6
    arr = np.asarray(vals, dtype=float)
    med = float(np.median(arr))
    mad = 1.4826 * float(np.median(np.abs(arr - med)))
    if len(arr) > 4 and mad > 0:
        arr = arr[np.abs(arr - med) <= 3.0 * max(mad, 0.05)]
        if arr.size:
            med = float(np.median(arr))
    return max(0.4, min(med, 9.0))


def refine_shift(sci, ref):
    ps = detect_peaks(sci, max_peaks=30, thresh_sigma=6.0)
    pr = detect_peaks(ref, max_peaks=120, thresh_sigma=5.0)
    if len(ps) < 2 or len(pr) < 2:
        return 0.0, 0.0, 0
    max_shift = 25
    votes = {}
    for sx, sy in ps:
        for rx, ry in pr:
            dx = int(round(float(sx - rx)))
            dy = int(round(float(sy - ry)))
            if abs(dx) <= max_shift and abs(dy) <= max_shift:
                votes[(dx, dy)] = votes.get((dx, dy), 0) + 1
    if not votes:
        return 0.0, 0.0, 0
    best_votes = max(votes.values())
    if best_votes < 3:
        return 0.0, 0.0, int(best_votes)
    best = [k for k, v in votes.items() if v == best_votes]
    mode = min(best, key=lambda k: k[0] * k[0] + k[1] * k[1])
    if mode == (0, 0):
        return 0.0, 0.0, int(best_votes)

    def score(dx, dy):
        shifted = ndimage.shift(ref, (dy, dx), order=1, mode="nearest", prefilter=False)
        a = sci - float(np.median(sci))
        b = shifted - float(np.median(shifted))
        h, w = a.shape
        sl = (slice(h // 10, h - h // 10), slice(w // 10, w - w // 10))
        aa = np.clip(a[sl], 0.0, None)
        bb = np.clip(b[sl], 0.0, None)
        denom = math.sqrt(float((aa * aa).sum()) * float((bb * bb).sum()))
        return float((aa * bb).sum() / denom) if denom > 0 else -1.0

    s0 = score(0, 0)
    sm = score(mode[0], mode[1])
    if sm > s0 + 0.02:
        return float(mode[0]), float(mode[1]), int(best_votes)
    return 0.0, 0.0, int(best_votes)


def aperture_flux(img, x, y, r, r_in, r_out):
    h, w = img.shape
    x0 = max(0, int(math.floor(x - r_out)))
    x1 = min(w, int(math.ceil(x + r_out)) + 1)
    y0 = max(0, int(math.floor(y - r_out)))
    y1 = min(h, int(math.ceil(y + r_out)) + 1)
    if x1 - x0 < 5 or y1 - y0 < 5:
        return None
    yy, xx = np.mgrid[y0:y1, x0:x1]
    d2 = (xx - x) ** 2 + (yy - y) ** 2
    ap = d2 <= r * r
    ann = (d2 >= r_in * r_in) & (d2 <= r_out * r_out)
    if ap.sum() < 4 or ann.sum() < 8:
        return None
    sub = img[y0:y1, x0:x1]
    bg = float(np.median(sub[ann]))
    return float(float(np.nansum(sub[ap] - bg)))


def estimate_flux_ratio(sci, ref, sigma_s, sigma_r):
    peaks = detect_peaks(sci, max_peaks=80, thresh_sigma=6.0)
    if len(peaks) == 0:
        peaks = detect_peaks(sci, max_peaks=80, thresh_sigma=4.5)
    r_ap = max(4.0, 2.6 * (sigma_s + sigma_r) + 1.0)
    r_in = r_ap + 2.0
    r_out = r_ap + 7.0
    sci_sig = robust_std(sci)
    ref_sig = robust_std(ref)
    ratios = []
    for x, y in peaks:
        x = float(x)
        y = float(y)
        fs = aperture_flux(sci, x, y, r_ap, r_in, r_out)
        fr = aperture_flux(ref, x, y, r_ap, r_in, r_out)
        if fs is None or fr is None:
            continue
        ap_area = math.pi * r_ap * r_ap
        if fs < 8.0 * sci_sig * math.sqrt(ap_area):
            continue
        if fr < 4.0 * ref_sig * math.sqrt(ap_area):
            continue
        ratio = fs / fr
        if np.isfinite(ratio) and ratio > 0:
            ratios.append(ratio)
    if not ratios:
        return 1.0
    arr = np.asarray(ratios, dtype=float)
    med = float(np.median(arr))
    mad = 1.4826 * float(np.median(np.abs(arr - med)))
    if len(arr) > 4 and mad > 0:
        arr2 = arr[np.abs(arr - med) <= 3.0 * max(mad, med * 0.05)]
        if arr2.size >= 3:
            med = float(np.median(arr2))
    if not np.isfinite(med) or med <= 0:
        return 1.0
    return float(min(max(med, 1e-8), 1e8))


def zogy_difference(new_img, ref_img, sigma_new_px, sigma_ref_px, flux_ratio):
    """Zackay/Ofek/Gal-Yam (2016) proper image subtraction (Gaussian PSF OTF).

    new_img: background-subtracted new image
    ref_img: background-subtracted reference template, already aligned
    flux_ratio b = new_flux / ref_flux, so b * ref matches new flux scale.
    Returns (D, S_sigma) where S_sigma is the PSF-matched detection significance.
    """
    h, w = new_img.shape
    fy = np.fft.fftfreq(h)[:, None]
    fx = np.fft.rfftfreq(w)[None, :]
    f2 = fx * fx + fy * fy
    f_new = np.exp(-2.0 * math.pi ** 2 * sigma_new_px ** 2 * f2)
    f_ref = np.exp(-2.0 * math.pi ** 2 * sigma_ref_px ** 2 * f2)
    new_hat = np.fft.rfft2(new_img)
    ref_hat = np.fft.rfft2(ref_img)
    s_new = robust_std(new_img)
    s_ref = robust_std(ref_img)
    b = float(flux_ratio)
    denom = np.sqrt(
        (s_new ** 2) * (np.abs(f_ref) ** 2) + (b * s_ref) ** 2 * (np.abs(f_new) ** 2)
    )
    denom = np.maximum(denom, 1e-12)
    d_hat = (f_ref * new_hat - b * f_new * ref_hat) / denom
    D = np.fft.irfft2(d_hat, s=(h, w))
    const = math.sqrt((b * s_ref) ** 2 + s_new ** 2)
    p_hat = f_ref * f_new * const / denom
    s_hat = np.conj(p_hat) * d_hat
    S = np.fft.irfft2(s_hat, s=(h, w))
    s_std = robust_std(S)
    S_sigma = S / max(s_std, 1e-12)
    return D, S_sigma


def template_candidates(band):
    """历史模板级联：SDSS DR9 → Pan-STARRS1 DR1 → DSS2（红/蓝）。"""
    b = str(band or "").strip().lower()
    sdss = {"g": "g", "r": "r", "i": "i"}.get(b, "r")
    ps1 = {"g": "g", "r": "r", "i": "i", "z": "z", "y": "y", "u": "g"}.get(b, "r")
    dss_band = "blue" if b in ("g", "u", "b") else "red"
    return [
        {
            "hips": f"CDS/P/SDSS9/{sdss}",
            "survey": "SDSS DR9",
            "band": sdss,
            "label": f"SDSS DR9 {sdss}",
            "source_band": b,
        },
        {
            "hips": f"CDS/P/PanSTARRS/DR1/{ps1}",
            "survey": "Pan-STARRS1 DR1",
            "band": ps1,
            "label": f"Pan-STARRS1 DR1 {ps1}",
            "source_band": b,
        },
        {
            "hips": f"CDS/P/DSS2/{dss_band}",
            "survey": "DSS2",
            "band": dss_band,
            "label": f"DSS2 {dss_band}",
            "source_band": b,
        },
    ]


def _validate_template_data(data, width, height, label):
    arr = np.asarray(data, dtype=float)
    if arr.ndim == 3:
        arr = arr[0]
    if arr.shape != (height, width):
        if arr.shape == (width, height):
            arr = arr.T
        else:
            raise ValueError(f"{label} 模板尺寸异常：{arr.shape}")
    finite = arr[np.isfinite(arr)]
    min_finite = max(64, int(0.02 * arr.size))
    if finite.size < min_finite:
        raise ValueError(f"{label} 模板无有效覆盖（finite={finite.size}/{arr.size}）")
    vals = finite[np.abs(finite) < 1e30]
    if vals.size < min_finite:
        raise ValueError(f"{label} 模板无有效像素")
    spread = float(np.nanstd(vals))
    if not np.isfinite(spread) or spread <= 1e-12:
        raise ValueError(f"{label} 模板为常量图像（无结构）")
    return arr, int(finite.size)


def _hips_get_limited(session, params, deadline_s=95.0):
    """下载 HiPS2FITS 响应；按总耗时设硬上限，避免服务器慢速滴流拖垮整个工作流。"""
    t0 = time.time()
    with session.get(HIPS_URL, params=params, headers=UA, timeout=(15, 45), stream=True) as r:
        if r.status_code != 200:
            snippet = b""
            try:
                for chunk in r.iter_content(chunk_size=4096):
                    snippet += chunk
                    if len(snippet) >= 600:
                        break
            except Exception:
                pass
            raise RuntimeError(f"HTTP {r.status_code}: {snippet.decode('utf-8', 'ignore')[:120]}")
        chunks = []
        total = 0
        for chunk in r.iter_content(chunk_size=256 * 1024):
            if not chunk:
                continue
            chunks.append(chunk)
            total += len(chunk)
            if time.time() - t0 > deadline_s:
                raise TimeoutError(f"HiPS2FITS 总耗时超过 {deadline_s:.0f}s")
            if total > 80 * 1024 * 1024:
                raise RuntimeError("HiPS2FITS 响应超过 80 MB")
        return b"".join(chunks)


def _fetch_hips_template(session, hips, params, width, height, label, attempts=2, deadline_s=95.0):
    last = ""
    for attempt in range(attempts):
        try:
            content = _hips_get_limited(session, params, deadline_s=deadline_s)
            if content[:6] != b"SIMPLE":
                raise RuntimeError("响应不是 FITS 文件")
            with fits.open(io.BytesIO(content), memmap=False) as hdul:
                data = np.asarray(hdul[0].data, dtype=float)
            return _validate_template_data(data, width, height, label)
        except Exception as e:
            last = f"{type(e).__name__}: {e}"
            log(f"template {label} attempt {attempt + 1}/{attempts} failed after {time.time() - _T0:.1f}s: {last[:160]}")
        if attempt + 1 < attempts:
            time.sleep(1.5 + attempt * 2.0)
    raise RuntimeError(last or "未知错误")

def fetch_template(wcs, width, height, band, session):
    """按 SDSS DR9 → Pan-STARRS1 → DSS2 依次尝试，校验覆盖与有效像素后返回。"""
    candidates = template_candidates(band)
    wcs_dict = wcs_to_hips_dict(wcs, width, height)
    attempts_log = []
    for cand in candidates:
        label = cand["label"]
        params = {
            "hips": cand["hips"],
            "wcs": json.dumps(wcs_dict),
            "width": int(width),
            "height": int(height),
            "format": "fits",
            "projection": "TAN",
        }
        try:
            log(f"template: trying {label} ({cand['hips']}) exact WCS")
            data, n_finite = _fetch_hips_template(
                session, cand["hips"], params, width, height, label, attempts=2, deadline_s=95.0
            )
            info = dict(cand)
            info["fallback_center"] = False
            info["finite_pixels"] = n_finite
            info["attempts"] = attempts_log
            log(f"template: selected {label} (finite={n_finite})")
            return data, info
        except Exception as e:
            reason = f"{label}: {e}"
            attempts_log.append(reason)
            log(f"template: {reason}; trying next survey")

    # 所有精确 WCS 请求都失败时，才用中心/视场后备（不保证与科学帧同旋转）
    log("template: all exact-WCS candidates unavailable; trying center/fov fallback")
    cd = np.asarray(wcs.pixel_scale_matrix, dtype=float)
    scale_deg = math.sqrt(abs(float(np.linalg.det(cd))))
    fov = max(width, height) * scale_deg * 1.02
    for cand in candidates[1:]:
        label = cand["label"]
        params2 = {
            "hips": cand["hips"],
            "ra": float(wcs.wcs.crval[0]),
            "dec": float(wcs.wcs.crval[1]),
            "fov": float(fov),
            "width": int(width),
            "height": int(height),
            "format": "fits",
            "projection": "TAN",
        }
        try:
            log(f"template: trying {label} center/fov fallback")
            data, n_finite = _fetch_hips_template(
                session, cand["hips"], params2, width, height, label, attempts=1, deadline_s=75.0
            )
            info = dict(cand)
            info["fallback_center"] = True
            info["finite_pixels"] = n_finite
            info["attempts"] = attempts_log
            log(f"template: selected {label} center/fov fallback (finite={n_finite})")
            return data, info
        except Exception as e:
            reason = f"{label} center/fov: {e}"
            attempts_log.append(reason)
            log(f"template: {reason}")
    raise RuntimeError("无法获取可用历史模板（SDSS9/Pan-STARRS1/DSS2）：" + "；".join(attempts_log[-4:]))

def wcs_center(wcs, width, height):
    try:
        ra, dec = wcs.all_pix2world((width - 1) / 2.0, (height - 1) / 2.0, 0)
        return float(ra) % 360.0, float(dec)
    except Exception:
        return float(wcs.wcs.crval[0]) % 360.0, float(wcs.wcs.crval[1])


def cone_radius_deg(wcs, width, height, center_ra, center_dec):
    xs = np.array([0, width - 1, width - 1, 0, (width - 1) / 2.0], dtype=float)
    ys = np.array([0, 0, height - 1, height - 1, (height - 1) / 2.0], dtype=float)
    try:
        ra, dec = wcs.all_pix2world(xs, ys, 0)
        ra = np.radians(np.asarray(ra, dtype=float))
        dec = np.radians(np.asarray(dec, dtype=float))
        r0 = math.radians(center_ra)
        d0 = math.radians(center_dec)
        x0 = math.cos(d0) * math.cos(r0)
        y0 = math.cos(d0) * math.sin(r0)
        z0 = math.sin(d0)
        x = np.cos(dec) * np.cos(ra)
        y = np.cos(dec) * np.sin(ra)
        z = np.sin(dec)
        dot = np.clip(x0 * x + y0 * y + z0 * z, -1.0, 1.0)
        sep = np.degrees(np.arccos(dot))
        radius = float(np.nanmax(sep)) * 1.04 + 0.02
        return max(0.02, min(radius, 15.0))
    except Exception:
        cd = np.asarray(wcs.pixel_scale_matrix, dtype=float)
        scale = math.sqrt(abs(float(np.linalg.det(cd))))
        return max(0.02, min(15.0, max(width, height) * scale * 0.8))


def _short_http_error(resp):
    txt = re.sub(r"<style.*?</style>", " ", resp.text or "", flags=re.S)
    txt = re.sub(r"<[^>]+>", " ", txt)
    txt = re.sub(r"\s+", " ", txt).strip()
    return f"HTTP {resp.status_code}: {txt[:180]}"


def _is_variable_flag(v):
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        return v == 1
    return str(v or "").strip().upper() in ("VARIABLE", "TRUE", "1", "V")


def gaia_cache_get(cache, ra, dec, radius):
    if not cache or not cache.get("worker_url") or not cache.get("secret"):
        return None
    try:
        r = requests.get(
            f"{cache['worker_url'].rstrip('/')}/api/verify/internal/gaia-cache",
            params={"ra": f"{ra:.6f}", "dec": f"{dec:.6f}", "radius": f"{radius:.5f}"},
            headers={"X-Verify-Secret": cache["secret"], **UA},
            timeout=(5, 20),
        )
        if r.status_code == 200:
            data = r.json()
            if data.get("hit") and isinstance(data.get("stars"), list):
                stars = []
                for s in data["stars"]:
                    try:
                        stars.append(
                            {
                                "source_id": str(s.get("source_id")),
                                "ra": float(s.get("ra")),
                                "dec": float(s.get("dec")),
                                "mag": float(s.get("mag")),
                                "variable": bool(s.get("variable")),
                            }
                        )
                    except (TypeError, ValueError):
                        continue
                if stars:
                    log(f"Gaia cache hit: {len(stars)} stars ({data.get('release') or 'cached'})")
                    return {"stars": stars, "release": str(data.get("release") or "DR4")}
    except Exception as e:
        log(f"Gaia cache lookup skipped: {type(e).__name__}: {e}")
    return None


def gaia_cache_put(cache, release, ra, dec, radius, stars):
    if not cache or not cache.get("worker_url") or not cache.get("secret") or not stars:
        return
    try:
        payload = {
            "release": release,
            "ra": f"{ra:.6f}",
            "dec": f"{dec:.6f}",
            "radius": f"{radius:.5f}",
            "stars": [
                {
                    "source_id": str(s["source_id"]),
                    "ra": float(s["ra"]),
                    "dec": float(s["dec"]),
                    "mag": float(s["mag"]),
                    "variable": bool(s.get("variable")),
                }
                for s in stars[:GAIA_TOP]
            ],
        }
        r = requests.post(
            f"{cache['worker_url'].rstrip('/')}/api/verify/internal/gaia-cache",
            headers={"X-Verify-Secret": cache["secret"], **UA},
            json=payload,
            timeout=(5, 25),
        )
        if not r.ok:
            log(f"Gaia cache save failed HTTP {r.status_code}")
    except Exception as e:
        log(f"Gaia cache save skipped: {type(e).__name__}: {e}")


def fetch_gaia_stars(center_ra, center_dec, radius_deg, session, cache=None):
    """Gaia 锥形搜索：优先读 Worker KV 缓存；未命中时在 DR4 / DR3 间轮换并退避重试。

    ESA Gaia TAP 的 503 多为匿名用户共享的同步查询队列（150 条）满，并非固定
    IP 频率限制；因此并发任务尽量复用缓存，失败时交错尝试 DR4/DR3 并退避。
    """
    cached = gaia_cache_get(cache, center_ra, center_dec, radius_deg)
    if cached:
        return cached["stars"], cached["release"]

    last = ""
    max_attempts = 6
    for attempt in range(max_attempts):
        release, table = GAIA_RELEASES[attempt % len(GAIA_RELEASES)]
        adql = f"""SELECT TOP {GAIA_TOP} source_id, ra, dec, phot_g_mean_mag, phot_variable_flag
FROM {table}
WHERE 1=CONTAINS(POINT('ICRS', ra, dec), CIRCLE('ICRS', {center_ra:.6f}, {center_dec:.6f}, {radius_deg:.5f}))
AND phot_g_mean_mag IS NOT NULL
ORDER BY phot_g_mean_mag ASC"""
        params = {"REQUEST": "doQuery", "LANG": "ADQL", "FORMAT": "json", "QUERY": adql}
        try:
            r = session.get(GAIA_TAP, params=params, headers=UA, timeout=(15, 50))
            if r.status_code == 200:
                try:
                    payload = r.json()
                except Exception:
                    payload = {}
                if payload.get("error") or payload.get("exception"):
                    raise RuntimeError(str(payload.get("error") or payload.get("exception"))[:180])
                rows = payload.get("data") or []
                meta = payload.get("metadata") or []
                names = [m.get("name") for m in meta]
                if not names:
                    names = ["source_id", "ra", "dec", "phot_g_mean_mag", "phot_variable_flag"]
                out = []
                for row in rows:
                    d = dict(zip(names, row))
                    try:
                        out.append(
                            {
                                "source_id": str(d.get("source_id")),
                                "ra": float(d.get("ra")),
                                "dec": float(d.get("dec")),
                                "mag": float(d.get("phot_g_mean_mag")),
                                "variable": _is_variable_flag(d.get("phot_variable_flag")),
                            }
                        )
                    except (TypeError, ValueError):
                        continue
                log(f"Gaia {release} returned {len(out)} stars (attempt {attempt + 1}/{max_attempts})")
                gaia_cache_put(cache, release, center_ra, center_dec, radius_deg, out)
                return out, release
            last = f"{release} {_short_http_error(r)}"
        except Exception as e:
            last = f"{release} {type(e).__name__}: {e}"
        if attempt + 1 < max_attempts:
            sleep_s = min(28.0, 5.0 + 4.0 * attempt) + random.uniform(0, 2.5)
            log(f"Gaia attempt {attempt + 1} failed ({last[:200]}); switching release and retrying in {sleep_s:.1f}s")
            time.sleep(sleep_s)
    raise RuntimeError(f"Gaia DR4/DR3 锥形搜索失败：{last}")

def nearest_gaia(ra, dec, stars):
    if not stars or ra is None or dec is None or not np.isfinite(ra) or not np.isfinite(dec):
        return None
    r = math.radians(ra)
    d = math.radians(dec)
    x0 = math.cos(d) * math.cos(r)
    y0 = math.cos(d) * math.sin(r)
    z0 = math.sin(d)
    ra_s = np.radians([s["ra"] for s in stars])
    dec_s = np.radians([s["dec"] for s in stars])
    x = np.cos(dec_s) * np.cos(ra_s)
    y = np.cos(dec_s) * np.sin(ra_s)
    z = np.sin(dec_s)
    dot = np.clip(x0 * x + y0 * y + z0 * z, -1.0, 1.0)
    sep = np.degrees(np.arccos(dot)) * 3600.0
    idx = int(np.argmin(sep))
    return float(sep[idx]), stars[idx]


def find_candidates(S_sigma, wcs, stars, max_out=10):
    h, w = S_sigma.shape
    border = max(8, min(h, w) // 45)
    work = np.array(S_sigma, dtype=float)
    work[~np.isfinite(work)] = 0.0
    work[:border, :] = 0.0
    work[-border:, :] = 0.0
    work[:, :border] = 0.0
    work[:, -border:] = 0.0
    sm = ndimage.gaussian_filter(work, 1.0, mode="nearest")
    mx = ndimage.maximum_filter(sm, size=7, mode="nearest")
    ys, xs = np.where((sm == mx) & (sm > 5.0))
    if len(xs) == 0:
        return []
    order = np.argsort(sm[ys, xs])[::-1]
    chosen = []
    out = []
    for idx in order:
        y = int(ys[idx])
        x = int(xs[idx])
        snr = float(sm[y, x])
        if any((x - cx) ** 2 + (y - cy) ** 2 < 7 * 7 for cx, cy, _ in chosen):
            continue
        y0 = max(0, y - 3)
        y1 = min(h, y + 4)
        x0 = max(0, x - 3)
        x1 = min(w, x + 4)
        patch = np.clip(work[y0:y1, x0:x1], 0.0, None)
        yy, xx = np.mgrid[y0:y1, x0:x1]
        total = float(patch.sum())
        if total > 0:
            cx = float((patch * xx).sum() / total)
            cy = float((patch * yy).sum() / total)
        else:
            cx, cy = float(x), float(y)
        try:
            ra, dec = wcs.all_pix2world(cx, cy, 0)
            ra = float(ra) % 360.0
            dec = float(dec)
        except Exception:
            ra = dec = float("nan")
        chosen.append((cx, cy, snr))
        cand = {
            "x": round(cx, 2),
            "y": round(cy, 2),
            "ra": round(ra, 6) if np.isfinite(ra) else None,
            "dec": round(dec, 6) if np.isfinite(dec) else None,
            "snr": round(snr, 2),
        }
        near = nearest_gaia(ra, dec, stars)
        if near:
            cand["nearest_gaia_arcsec"] = round(near[0], 2)
            cand["nearest_gaia_g"] = round(near[1]["mag"], 2)
            cand["nearest_gaia_id"] = near[1]["source_id"]
        out.append(cand)
        if len(out) >= max_out:
            break
    return out


def gaia_pixel_coords(wcs, stars, h, w):
    if not stars:
        return []
    ras = np.array([s["ra"] for s in stars], dtype=float)
    decs = np.array([s["dec"] for s in stars], dtype=float)
    try:
        xs, ys = wcs.all_world2pix(ras, decs, 0)
    except Exception:
        return []
    pts = []
    for s, x, y in zip(stars, xs, ys):
        if np.isfinite(x) and np.isfinite(y) and 0 <= x < w and 0 <= y < h:
            pts.append((float(x), float(y), s))
    return pts


def stretch_img(img):
    arr = np.asarray(img, dtype=float)
    finite = arr[np.isfinite(arr)]
    if finite.size == 0:
        return np.zeros_like(arr), 0.0, 1.0
    lo, hi = np.percentile(finite, [1.0, 99.5])
    if not np.isfinite(hi - lo) or hi <= lo:
        hi = lo + max(abs(lo) * 1e-3, 1.0)
    scale = max(hi - lo, 1e-12) * 0.12
    out = np.arcsinh((arr - lo) / scale)
    out[~np.isfinite(out)] = 0.0
    vmin = float(np.percentile(out, 1.0))
    vmax = float(np.percentile(out, 99.8))
    if vmax <= vmin:
        vmax = vmin + 1.0
    return out, vmin, vmax


def make_triplet(sci_bg, ref_bg, S_sigma, wcs, gaia_draw, candidates, filename, band, meta):
    h, w = sci_bg.shape
    sci_disp, svmin, svmax = stretch_img(sci_bg)
    ref_disp, rvmin, rvmax = stretch_img(ref_bg)
    fig, axes = plt.subplots(1, 3, figsize=(22, 7.7), dpi=130)
    fig.patch.set_facecolor("#08101f")
    for ax in axes:
        ax.set_facecolor("#020611")
        ax.set_xticks([])
        ax.set_yticks([])
        for spine in ax.spines.values():
            spine.set_color("#263858")
    extent = [0, w, 0, h]
    axes[0].imshow(
        sci_disp, origin="lower", extent=extent, cmap="gray", vmin=svmin, vmax=svmax,
        interpolation="nearest", aspect="equal",
    )
    axes[1].imshow(
        ref_disp, origin="lower", extent=extent, cmap="gray", vmin=rvmin, vmax=rvmax,
        interpolation="nearest", aspect="equal",
    )
    # 差分图使用黑白灰度：白 = 正流量（新增亮源），黑 = 负残差，中灰 = 0
    axes[2].imshow(
        S_sigma, origin="lower", extent=extent, cmap="gray", vmin=-8.0, vmax=8.0,
        interpolation="nearest", aspect="equal",
    )
    template_label = (meta.get("template") or {}).get("label") or "Survey"
    axes[0].set_title("Science (new observation)", color="#e8eefc", fontsize=12, pad=10)
    axes[1].set_title(f"{template_label} template ({band} band, CDS HiPS)", color="#e8eefc", fontsize=12, pad=10)
    axes[2].set_title("ZOGY difference S (sigma, grayscale)", color="#e8eefc", fontsize=12, pad=10)

    # Gaia 已知星：非变星青色圈，变星（phot_variable_flag=VARIABLE）紫色圈，三幅图均标注
    star_pts = gaia_pixel_coords(wcs, gaia_draw, h, w)
    circle_r = max(5.0, min(h, w) / 90.0)
    for ax in axes:
        for x, y, star in star_pts:
            is_var = bool(star.get("variable"))
            ax.add_patch(
                Circle(
                    (x, y),
                    radius=circle_r * (1.18 if is_var else 1.0),
                    fill=False,
                    edgecolor="#c77dff" if is_var else "#39e7ff",
                    linewidth=1.35 if is_var else 0.85,
                    alpha=0.92 if is_var else 0.82,
                    zorder=5.2 if is_var else 5,
                )
            )
    # ZOGY 差分候选：黄色圈 + 标注
    for c in candidates[:10]:
        x, y = c["x"], c["y"]
        axes[2].add_patch(
            Circle(
                (x, y), radius=circle_r * 1.45, fill=False, edgecolor="#ffd84d",
                linewidth=1.35, zorder=6,
            )
        )
        axes[2].annotate(
            f"S={c['snr']:.1f}",
            xy=(x, y),
            xytext=(x + circle_r * 1.7, y + circle_r * 1.7),
            color="#ffe98a",
            fontsize=8,
            zorder=7,
        )
    gaia_release = meta.get("gaia_source") or "DR4"
    var_count = meta.get("gaia_variable_count", 0)
    fig.suptitle(
        f"{filename}  |  {meta['center']['ra']:.5f}, {meta['center']['dec']:+.5f}  |  "
        f"Gaia {gaia_release} stars: {meta['gaia_count']} (cyan)  |  "
        f"variable: {var_count} (purple)  |  ZOGY >5σ: {len(candidates)} (yellow)",
        color="#ffffff", fontsize=12.5, y=0.975,
    )
    fig.text(
        0.5, 0.025,
        f"Science: uploaded frame  |  Template: {template_label} via CDS HiPS2FITS (resampled to image WCS)  |  "
        "ZOGY S: grayscale, white = positive flux, black = negative residual; scale -8 to +8 sigma",
        ha="center", color="#a9badb", fontsize=9.5,
    )
    fig.subplots_adjust(left=0.01, right=0.99, top=0.90, bottom=0.075, wspace=0.025)
    buf = io.BytesIO()
    fig.savefig(
        buf, format="png", dpi=130, facecolor=fig.get_facecolor(), bbox_inches="tight",
        pad_inches=0.15,
    )
    plt.close(fig)
    return buf.getvalue()

def fits_with_wcs_bytes(data, wcs, extra=None):
    """把工作网格上的图像写成带 WCS 的 32-bit float FITS（PrimaryHDU）。"""
    arr = np.asarray(data, dtype=np.float32)
    hdr = wcs.to_header(relax=True) if wcs is not None else fits.Header()
    if "CTYPE1" not in hdr or "CTYPE2" not in hdr:
        cd = np.asarray(wcs.pixel_scale_matrix, dtype=float)
        hdr["WCSAXES"] = 2
        hdr["CTYPE1"] = "RA---TAN"
        hdr["CTYPE2"] = "DEC--TAN"
        hdr["CUNIT1"] = "deg"
        hdr["CUNIT2"] = "deg"
        hdr["CRVAL1"] = float(wcs.wcs.crval[0])
        hdr["CRVAL2"] = float(wcs.wcs.crval[1])
        hdr["CRPIX1"] = float(wcs.wcs.crpix[0])
        hdr["CRPIX2"] = float(wcs.wcs.crpix[1])
        hdr["CD1_1"] = float(cd[0, 0])
        hdr["CD1_2"] = float(cd[0, 1])
        hdr["CD2_1"] = float(cd[1, 0])
        hdr["CD2_2"] = float(cd[1, 1])
    if "RADESYS" not in hdr and "RADECSYS" not in hdr:
        hdr["RADESYS"] = "ICRS"
    hdr["EQUINOX"] = 2000.0
    for k, v in (extra or {}).items():
        if v is None or v == "":
            continue
        if isinstance(v, str):
            v = re.sub(r"[^\x20-\x7e]", "_", v)[:68]
            if not v.strip():
                continue
        hdr[k] = v
    hdu = fits.PrimaryHDU(data=arr, header=hdr)
    buf = io.BytesIO()
    hdu.writeto(buf, output_verify="silentfix", checksum=False)
    return buf.getvalue()


def process_file(path, job, session=None, cache=None):
    session = session or requests.Session()
    notes = []
    data, wcs, header, load_notes = load_science_frame(path, job)
    notes.extend(load_notes)
    h0, w0 = data.shape
    factor = max(1, int(math.ceil(max(h0, w0) / MAX_DIM)))
    if factor > 1:
        data = downsample_image(data, factor)
        wcs = scale_wcs_for_factor(wcs, factor)
        notes.append(f"原图 {w0}x{h0}，按 {factor}x{factor} 块平均降采样到 {data.shape[1]}x{data.shape[0]}")
    else:
        data = np.asarray(data, dtype=float)
    h, w = data.shape
    band = pick_band(job.get("band"), header)
    log(f"image {w}x{h}, band={band}, factor={factor}")

    sci_bg, sci_sigma, sci_med = subtract_background(data)
    sigma_s = estimate_psf_sigma(sci_bg)
    center_ra, center_dec = wcs_center(wcs, w, h)
    log(f"science center RA={center_ra:.5f} Dec={center_dec:+.5f}, PSF sigma={sigma_s:.2f}px")

    ref_raw, tpl_info = fetch_template(wcs, w, h, band, session)
    tpl_label = tpl_info["label"]
    notes.append(f"历史模板：{tpl_label}")
    if tpl_info.get("attempts"):
        notes.append("模板级联跳过：" + "；".join(a.split(":")[0] for a in tpl_info["attempts"][-3:]))
    if tpl_info.get("fallback_center"):
        notes.append(f"{tpl_label} 模板使用中心/视场后备接口（可能与科学帧存在旋转差异）")
    ref_bg, ref_sigma, ref_med = subtract_background(ref_raw)
    sigma_r = estimate_psf_sigma(ref_bg)
    log(f"{tpl_label} template fetched, PSF sigma={sigma_r:.2f}px")

    dx, dy, votes = refine_shift(sci_bg, ref_bg)
    if dx or dy:
        ref_bg = ndimage.shift(ref_bg, (dy, dx), order=1, mode="nearest", prefilter=False)
    log(f"alignment shift dx={dx:.2f} dy={dy:.2f} (votes={votes})")

    flux_ratio = estimate_flux_ratio(sci_bg, ref_bg, sigma_s, sigma_r)
    log(f"flux ratio science/{tpl_label} = {flux_ratio:.4g}")
    D, S_sigma = zogy_difference(sci_bg, ref_bg, sigma_s, sigma_r, flux_ratio)

    radius_deg = cone_radius_deg(wcs, w, h, center_ra, center_dec)
    log(f"Gaia cone search radius={radius_deg:.4f} deg (DR4/DR3 with cache)")
    gaia_all, gaia_release = fetch_gaia_stars(center_ra, center_dec, radius_deg, session, cache=cache)
    log(f"Gaia {gaia_release} stars returned: {len(gaia_all)}")
    gaia_draw = sorted(gaia_all, key=lambda s: (0 if s.get("variable") else 1, s["mag"]))[:280]
    gaia_var_count = sum(1 for s in gaia_all if s.get("variable"))
    gaia_var_drawn = sum(1 for s in gaia_draw if s.get("variable"))
    candidates = find_candidates(S_sigma, wcs, gaia_all, max_out=10)
    log(f"ZOGY candidates >5 sigma: {len(candidates)}, variables: {gaia_var_count}")

    scale_arcsec = math.sqrt(abs(float(np.linalg.det(wcs.pixel_scale_matrix)))) * 3600.0
    filename = job.get("filename") or Path(path).name
    meta = {
        "pipeline": "cascn-online-verify/1.2",
        "processed_at": datetime.now(timezone.utc).isoformat(),
        "filename": filename,
        "band": band,
        "shape": [int(h), int(w)],
        "downsample_factor": int(factor),
        "pixel_scale_arcsec": round(scale_arcsec, 4),
        "center": {"ra": round(center_ra, 6), "dec": round(center_dec, 6)},
        "fwhm": {
            "science_px": round(sigma_s, 3),
            "template_px": round(sigma_r, 3),
            "sdss_px": round(sigma_r, 3),
            "science_arcsec": round(sigma_s * 2.3548 * scale_arcsec, 3),
        },
        "shift": {"dx": round(dx, 2), "dy": round(dy, 2), "votes": int(votes)},
        "flux_ratio": float(flux_ratio),
        "template": {
            "survey": tpl_info.get("survey") or "",
            "label": tpl_label,
            "band": tpl_info.get("band") or "",
            "hips": tpl_info.get("hips") or "",
            "fallback_center": bool(tpl_info.get("fallback_center")),
        },
        "gaia_source": gaia_release,
        "gaia_count": len(gaia_all),
        "gaia_drawn": len(gaia_draw),
        "gaia_variable_count": gaia_var_count,
        "gaia_variable_drawn": gaia_var_drawn,
        "gaia_radius_deg": round(radius_deg, 5),
        "gaia_stars": gaia_draw[:80],
        "candidates": candidates,
        "notes": notes,
        "hips_source": tpl_info.get("hips") or "",
        "hips_fallback_center": bool(tpl_info.get("fallback_center")),
    }
    png_bytes = make_triplet(
        sci_bg, ref_bg, S_sigma, wcs, gaia_draw, candidates,
        filename, band, meta,
    )

    base_extra = {
        "FILTER": band,
        "TEMPLATE": tpl_label,
        "SURVEY": tpl_info.get("survey") or "",
        "HIPS": tpl_info.get("hips") or "",
        "FLUXRAT": float(flux_ratio),
        "PSFSIGS": round(float(sigma_s), 4),
        "PSFSIGR": round(float(sigma_r), 4),
        "ALIGNDX": round(float(dx), 4),
        "ALIGNDY": round(float(dy), 4),
        "ORIGFILE": os.path.basename(str(filename)),
    }
    products = {
        "science": fits_with_wcs_bytes(
            sci_bg, wcs, {**base_extra, "PROCTYPE": "SCIENCE", "BUNIT": "ADU"}
        ),
        "template": fits_with_wcs_bytes(
            ref_bg, wcs, {**base_extra, "PROCTYPE": "TEMPLATE", "BUNIT": "ADU"}
        ),
        "difference": fits_with_wcs_bytes(
            S_sigma, wcs,
            {
                **base_extra,
                "PROCTYPE": "DIFFERENCE",
                "BUNIT": "sigma",
                "ZOGY": True,
                "COMMENT": "ZOGY S_sigma difference: white/positive = new flux; dark/negative = residual",
            },
        ),
    }
    log(
        "FITS products: " + ", ".join(f"{k}={len(v)} bytes" for k, v in products.items())
    )
    return png_bytes, meta, products

def trim_meta(meta):
    out = json.loads(json.dumps(meta, ensure_ascii=False))
    while len(json.dumps(out, ensure_ascii=False)) > 55000 and out.get("gaia_stars"):
        out["gaia_stars"] = out["gaia_stars"][:-10]
    if len(json.dumps(out, ensure_ascii=False)) > 55000:
        out["candidates"] = out.get("candidates", [])[:5]
        out["notes"] = out.get("notes", [])[:10]
    return out


def download_job_file(job, dest):
    url = job["download_url"]
    log(f"downloading original data from B2 ({job.get('filename')})")
    with requests.get(url, stream=True, timeout=(30, 300), headers=UA) as r:
        r.raise_for_status()
        total = 0
        with open(dest, "wb") as f:
            for chunk in r.iter_content(chunk_size=1024 * 1024):
                if not chunk:
                    continue
                total += len(chunk)
                if total > 2 * 1024 * 1024 * 1024:
                    raise RuntimeError("原始数据超过 2 GB，超出在线查验处理上限")
                f.write(chunk)
    if total == 0:
        raise RuntimeError("下载到的原始数据为空")
    return dest


def report_fail(worker_url, check_id, secret, message):
    try:
        r = requests.post(
            f"{worker_url}/api/verify/internal/fail/{check_id}",
            headers={"X-Verify-Secret": secret, **UA},
            json={"error": message[:600]},
            timeout=(15, 45),
        )
        log(f"reported failure: HTTP {r.status_code}")
    except Exception as e:
        log(f"failed to report failure: {e}")


def report_result(worker_url, check_id, secret, png_bytes, meta, products):
    last = ""
    for attempt in range(3):
        try:
            files = {
                "image": ("triplet.png", png_bytes, "image/png"),
                "science_fits": ("science.fits", products["science"], "application/fits"),
                "template_fits": ("template.fits", products["template"], "application/fits"),
                "difference_fits": ("difference.fits", products["difference"], "application/fits"),
            }
            r = requests.post(
                f"{worker_url}/api/verify/internal/result/{check_id}",
                headers={"X-Verify-Secret": secret, **UA},
                files=files,
                data={"meta": json.dumps(meta, ensure_ascii=False)},
                timeout=(30, 240),
            )
            if r.ok:
                log(f"result uploaded: HTTP {r.status_code} ({len(png_bytes)} PNG + 3 FITS)")
                return
            if r.status_code in (400, 403, 404, 409):
                raise RuntimeError(f"HTTP {r.status_code}: {r.text[:200]}")
            last = f"HTTP {r.status_code}: {r.text[:200]}"
        except Exception as e:
            last = f"{type(e).__name__}: {e}"
        time.sleep(3 + 3 * attempt)
    raise RuntimeError(f"回传查验结果失败：{last}")

def main():
    parser = argparse.ArgumentParser(description="CASCN online verification pipeline")
    parser.add_argument("--check-id", help="Worker data_checks.id (cloud mode)")
    parser.add_argument(
        "--worker-url",
        default=os.environ.get("VERIFY_WORKER_URL", "https://member.cascn.us.ci"),
    )
    parser.add_argument(
        "--secret", default=os.environ.get("VERIFY_SHARED_SECRET", "")
    )
    parser.add_argument("--input", help="local FITS/ZIP path (local test mode)")
    parser.add_argument("--output-dir", help="directory for triplet.png + meta.json")
    parser.add_argument("--filename", default="")
    parser.add_argument("--band", default="")
    parser.add_argument("--ra", default="")
    parser.add_argument("--dec", default="")
    parser.add_argument("--note", default="")
    args = parser.parse_args()

    if args.check_id:
        if not args.secret:
            print("VERIFY_SHARED_SECRET is required", file=sys.stderr)
            return 2
        worker = args.worker_url.rstrip("/")
        check_id = args.check_id
        try:
            r = requests.get(
                f"{worker}/api/verify/internal/job/{check_id}",
                headers={"X-Verify-Secret": args.secret, **UA},
                timeout=(20, 60),
            )
            if not r.ok:
                raise RuntimeError(f"获取查验任务失败 HTTP {r.status_code}: {r.text[:200]}")
            job = r.json()["job"]
            workdir = Path("/tmp/cascn_verify")
            workdir.mkdir(parents=True, exist_ok=True)
            safe_name = re.sub(r"[^A-Za-z0-9._-]+", "_", job.get("filename") or "upload.fits")[:100]
            local_path = workdir / f"check_{check_id}_{safe_name}"
            download_job_file(job, str(local_path))
            session = requests.Session()
            cache = {"worker_url": worker, "secret": args.secret}
            png_bytes, meta, products = process_file(
                str(local_path), job, session=session, cache=cache
            )
            meta = trim_meta(meta)
            report_result(worker, check_id, args.secret, png_bytes, meta, products)
            log("done")
            return 0
        except Exception as e:
            msg = f"{type(e).__name__}: {e}"
            log(f"ERROR: {msg}")
            try:
                import traceback

                traceback.print_exc()
            except Exception:
                pass
            report_fail(worker, check_id, args.secret, msg)
            return 1

    if not args.input:
        parser.error("--input is required in local mode")
    session = requests.Session()
    job = {
        "filename": args.filename or Path(args.input).name,
        "band": args.band,
        "ra": args.ra,
        "dec": args.dec,
        "note": args.note,
    }
    png_bytes, meta, products = process_file(args.input, job, session=session)
    out_dir = Path(args.output_dir or ".")
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "triplet.png").write_bytes(png_bytes)
    (out_dir / "meta.json").write_text(
        json.dumps(trim_meta(meta), ensure_ascii=False, indent=2), encoding="utf-8"
    )
    for kind, blob in products.items():
        (out_dir / f"{kind}.fits").write_bytes(blob)
    log(
        f"saved {out_dir / 'triplet.png'} ({len(png_bytes)} bytes), meta.json, "
        + ", ".join(f"{k}.fits ({len(v)} bytes)" for k, v in products.items())
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())