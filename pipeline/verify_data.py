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
from scipy.optimize import nnls

MAX_DIM = 3200
SOLVE_MAX_DIM = 1100
SAT_DILATE_WORK = 3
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


def _raw_saturation_mask(raw, header):
    """在降采样前从原始像素识别饱和/溢出像素。

    常见科研相机输出 uint16（或 BITPIX=16 + BZERO=32768，astropy 读作 uint16），
    全井值 65535 及其邻近非线性区不能用于 PSF/差分，必须先建立 mask。
    """
    arr = np.asarray(raw)
    try:
        if np.issubdtype(arr.dtype, np.integer):
            maxv = float(np.iinfo(arr.dtype).max)
            if maxv >= 1000:
                thr = maxv - min(512.0, max(16.0, 0.01 * maxv))
                return np.asarray(arr, dtype=float) >= thr
        farr = np.asarray(arr, dtype=float)
        sat = header.get("SATURATE") if header is not None else None
        if sat is not None:
            try:
                return np.isfinite(farr) & (farr >= float(sat))
            except (TypeError, ValueError):
                pass
        finite = farr[np.isfinite(farr)]
        if finite.size:
            mx = float(finite.max())
            med = float(np.median(finite))
            sig = robust_std(finite)
            if mx > med + 20.0 * sig and int(np.sum(finite >= mx * (1.0 - 1e-5))) >= 20:
                return np.isfinite(farr) & (farr >= mx * (1.0 - 0.002))
    except Exception:
        pass
    return np.zeros(arr.shape, dtype=bool)


def load_science_frame(path, job):
    fits_path = extract_first_fits(path)
    notes = []
    sat_raw = None
    with fits.open(fits_path, memmap=False) as hdul:
        picked = None
        for idx, hdu in enumerate(hdul):
            data = getattr(hdu, "data", None)
            if data is None or getattr(data, "ndim", 0) < 2:
                continue
            if max(data.shape[-2:]) < 32:
                continue
            picked = (idx, hdu, np.asarray(data), hdu.header.copy())
            break
        if picked is None:
            raise RuntimeError("FITS 文件中没有可用的二维图像数据")
        idx, hdu, raw_data, header = picked
        if raw_data.ndim == 3:
            notes.append(f"三维数据取第 1 层（原始形状 {list(raw_data.shape)}）")
            raw_data = raw_data[0]
        elif raw_data.ndim > 3:
            raw_data = np.squeeze(raw_data)
            while raw_data.ndim > 2:
                raw_data = raw_data[0]
        sat_raw = _raw_saturation_mask(raw_data, header)
        data = np.asarray(raw_data, dtype=float)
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
    return data, wcs, header, notes, sat_raw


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
    factor = max(1, int(math.ceil(max(h0, w0) / SOLVE_MAX_DIM)))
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
            if "无有效覆盖" in last or "无有效像素" in last:
                break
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


def gaia_point_sources(wcs, stars, h, w, mag_lo=12.8, mag_hi=16.8, max_n=260):
    """选出适合测光/PSF 的 Gaia 点源（避开最亮饱和端），返回 (x, y, mag) 列表。"""
    pts = gaia_pixel_coords(wcs, stars, h, w)
    picked = []
    for x, y, s in pts:
        mag = s.get("mag")
        if mag is None:
            continue
        try:
            mag = float(mag)
        except (TypeError, ValueError):
            continue
        if mag_lo <= mag <= mag_hi:
            picked.append((float(x), float(y), mag))
    picked.sort(key=lambda t: t[2])
    if len(picked) <= max_n:
        return picked
    # 均匀抽样，保证视场各区域都有星点用于空间拟合
    idx = np.linspace(0, len(picked) - 1, max_n).astype(int)
    return [picked[i] for i in idx]


def refine_gaia_point_sources(image, wcs, stars, h, w, mag_lo=13.0, mag_hi=16.8, max_n=220, search=4):
    """用科学帧局部峰把 Gaia 预测位置校正到图像坐标（WCS 残差/自行会偏 1–3 px）。"""
    pts = gaia_point_sources(wcs, stars, h, w, mag_lo=mag_lo, mag_hi=mag_hi, max_n=max(360, max_n * 2))
    arr = np.asarray(image, dtype=float)
    noise = float(_robust_std_mask(arr))
    if not np.isfinite(noise) or noise <= 0:
        return [(x, y, m) for x, y, m in pts][:max_n], []
    out = []
    offsets = []
    for x, y, mag in pts:
        xi, yi = int(round(x)), int(round(y))
        if xi < search + 2 or yi < search + 2 or xi >= w - search - 2 or yi >= h - search - 2:
            continue
        box = arr[yi - search: yi + search + 1, xi - search: xi + search + 1]
        if not np.all(np.isfinite(box)):
            continue
        bg = float(np.median(box))
        sub = box - bg
        iy, ix = np.unravel_index(int(np.argmax(sub)), sub.shape)
        if float(sub[iy, ix]) < 6.0 * noise:
            continue
        px = xi - search + int(ix)
        py = yi - search + int(iy)
        patch = arr[py - 1: py + 2, px - 1: px + 2]
        if patch.shape != (3, 3) or not np.all(np.isfinite(patch)):
            continue
        wgt = np.clip(patch - float(np.percentile(patch, 20.0)), 0.0, None)
        total = float(wgt.sum())
        if total <= 0:
            continue
        yy, xx = np.mgrid[-1:2, -1:2]
        cx = px + float((wgt * xx).sum() / total)
        cy = py + float((wgt * yy).sum() / total)
        off = math.hypot(cx - x, cy - y)
        if off > search + 1.0:
            continue
        out.append((cx, cy, mag))
        offsets.append(off)
        if len(out) >= max_n:
            break
    if len(out) < 12:
        return [(x, y, m) for x, y, m in pts][:max_n], offsets
    return out, offsets


def _poly_design(x, y, order, h, w):
    u = (np.asarray(x, dtype=float) - w / 2.0) / max(w / 2.0, 1.0)
    v = (np.asarray(y, dtype=float) - h / 2.0) / max(h / 2.0, 1.0)
    cols = []
    for total in range(order + 1):
        for a in range(total + 1):
            b = total - a
            cols.append((u ** a) * (v ** b))
    return np.stack(cols, axis=1)


def correct_reference_distortion(sci, ref, mask_ref, star_list, max_search=3.5):
    """用 Gaia 星在科学帧/模板的局部峰拟合平滑畸变场并重采样模板。

    此前 pipeline 只做了整幅平移+亚像素修正，但实测去掉平移后仍有约 0.9 px
    的三次多项式畸变残差（视场边缘尤甚），会产生亮星偶极/环状残差。
    这里拟合 dx(x,y), dy(x,y)（1/2/3 阶多项式）并用三次插值重采样模板。
    """
    h, w = ref.shape
    if not star_list:
        return ref, mask_ref, {"applied": False, "reason": "无可用 Gaia 星"}
    arr = np.asarray(ref, dtype=float)
    noise = float(_robust_std_mask(arr, mask_ref))
    if not np.isfinite(noise) or noise <= 0:
        return ref, mask_ref, {"applied": False, "reason": "模板噪声无效"}
    rad = int(math.ceil(max_search))
    pairs = []
    for sx, sy, _mag in star_list:
        xi, yi = int(round(float(sx))), int(round(float(sy)))
        if xi < rad + 3 or yi < rad + 3 or xi >= w - rad - 3 or yi >= h - rad - 3:
            continue
        if mask_ref is not None and np.asarray(mask_ref)[yi - rad - 1: yi + rad + 2,
                                                       xi - rad - 1: xi + rad + 2].any():
            continue
        box = arr[yi - rad: yi + rad + 1, xi - rad: xi + rad + 1]
        if not np.all(np.isfinite(box)):
            continue
        sub = box - float(np.median(box))
        iy, ix = np.unravel_index(int(np.argmax(sub)), sub.shape)
        if float(sub[iy, ix]) < 6.0 * noise:
            continue
        px = xi - rad + int(ix)
        py = yi - rad + int(iy)
        patch = arr[py - 1: py + 2, px - 1: px + 2]
        if patch.shape != (3, 3) or not np.all(np.isfinite(patch)):
            continue
        wgt = np.clip(patch - float(np.percentile(patch, 20.0)), 0.0, None)
        tot = float(wgt.sum())
        if tot <= 0:
            continue
        yy3, xx3 = np.mgrid[-1:2, -1:2]
        xr = px + float((wgt * xx3).sum() / tot)
        yr = py + float((wgt * yy3).sum() / tot)
        if math.hypot(xr - float(sx), yr - float(sy)) > max_search + 1.0:
            continue
        pairs.append((float(sx), float(sy), xr, yr))
    n = len(pairs)
    if n < 12:
        return ref, mask_ref, {"applied": False, "reason": f"模板匹配星仅 {n} 颗"}
    P = np.asarray(pairs, dtype=float)
    xs, ys, xr, yr = P[:, 0], P[:, 1], P[:, 2], P[:, 3]
    dx = xs - xr
    dy = ys - yr
    order = 3 if n >= 60 else (2 if n >= 30 else 1)
    keep = np.ones(n, dtype=bool)
    cx = cy = None
    rx = dx.copy()
    ry = dy.copy()
    for _ in range(5):
        if int(keep.sum()) < max(10, order + 4):
            break
        A = _poly_design(xs[keep], ys[keep], order, h, w)
        cx = np.linalg.lstsq(A, dx[keep], rcond=None)[0]
        cy = np.linalg.lstsq(A, dy[keep], rcond=None)[0]
        A_all = _poly_design(xs, ys, order, h, w)
        rx = dx - A_all @ cx
        ry = dy - A_all @ cy
        rr = np.hypot(rx, ry)
        med = float(np.median(rr[keep]))
        mad = 1.4826 * float(np.median(np.abs(rr[keep] - med)))
        nk = rr <= max(0.18, med + 3.0 * max(mad, 0.08))
        if int(nk.sum()) < max(10, order + 4):
            break
        if np.array_equal(nk, keep):
            keep = nk
            break
        keep = nk
    if cx is None:
        return ref, mask_ref, {"applied": False, "reason": "畸变拟合失败"}
    rx = dx - _poly_design(xs, ys, order, h, w) @ cx
    ry = dy - _poly_design(xs, ys, order, h, w) @ cy
    before = float(np.sqrt(np.mean((dx[keep] ** 2 + dy[keep] ** 2))))
    after = float(np.sqrt(np.mean((rx[keep] ** 2 + ry[keep] ** 2))))
    info = {
        "applied": False,
        "order": int(order),
        "pairs_total": int(n),
        "pairs_used": int(keep.sum()),
        "before_rms_px": round(before, 4),
        "after_rms_px": round(after, 4),
        "before_median_px": round(float(np.median(np.hypot(dx[keep], dy[keep]))), 4),
        "after_median_px": round(float(np.median(np.hypot(rx[keep], ry[keep]))), 4),
    }
    if after >= before * 0.75:
        info["reason"] = "多项式校正改善不足，保持原对齐"
        return ref, mask_ref, info
    out = np.empty_like(arr, dtype=np.float64)
    out_mask = np.zeros((h, w), dtype=bool) if mask_ref is not None else None
    mask_f = np.asarray(mask_ref, dtype=float) if mask_ref is not None else None
    chunk = 256
    for y0 in range(0, h, chunk):
        y1 = min(h, y0 + chunk)
        yy, xx = np.mgrid[y0:y1, 0:w]
        A = _poly_design(xx.ravel(), yy.ravel(), order, h, w)
        ddx = (A @ cx).reshape(yy.shape)
        ddy = (A @ cy).reshape(yy.shape)
        sx = (xx - ddx).astype(np.float32)
        sy = (yy - ddy).astype(np.float32)
        samp = ndimage.map_coordinates(
            arr, [sy, sx], order=3, mode="nearest", prefilter=True
        )
        samp[~np.isfinite(samp)] = 0.0
        out[y0:y1] = samp
        if mask_f is not None:
            ms = ndimage.map_coordinates(
                mask_f, [sy, sx], order=0, mode="nearest", prefilter=False
            )
            out_mask[y0:y1] = ms > 0.5
    info["applied"] = True
    return out, out_mask if out_mask is not None else mask_ref, info


def build_gaia_bright_mask(wcs, stars, h, w, mag_limit=14.5, radius_px=14.0,
                           variable_radius=False):
    """亮星掩膜：HiPS 模板亮星核心/翼部存在饱和与非线性，必须从差分中遮掉。

    variable_radius=True 时按星等给变半径：越亮半径越大（文献里 WISE/Pan-STARRS
    的饱和星动态 mask 做法），避免用统一大圆遮掉过多有效天区。
    """
    mask = np.zeros((h, w), dtype=bool)
    sel = [(s, float(s.get("mag") or 99)) for s in (stars or [])
           if float(s.get("mag") or 99) <= mag_limit]
    pts = gaia_pixel_coords(wcs, [s for s, _m in sel], h, w)
    for (x, y, _s), (_st, mag) in zip(pts, sel):
        if variable_radius:
            # 按星等变半径：G17 约 6px（≈4.6σ PSF），G14.5 约 10.5px，
            # G10 约 19px；覆盖 PS1 HiPS 非线性翼部与 L 帧亮星晕。
            rad = min(26.0, max(6.0, 6.0 + 1.8 * (mag_limit - mag)))
        else:
            rad = float(radius_px)
        r2 = rad * rad
        x0 = max(0, int(math.floor(x - rad)))
        x1 = min(w, int(math.ceil(x + rad)) + 1)
        y0 = max(0, int(math.floor(y - rad)))
        y1 = min(h, int(math.ceil(y + rad)) + 1)
        if x1 <= x0 or y1 <= y0:
            continue
        yy, xx = np.mgrid[y0:y1, x0:x1]
        mask[y0:y1, x0:x1] |= ((xx - x) ** 2 + (yy - y) ** 2) <= r2
    return mask


def build_galaxy_core_mask(img, star_mask=None, sigma_px=16.0, peak_frac=0.30,
                            noise_k=6.0, feather_frac=0.55):
    """掩膜星系核/内盘强延展面亮度区域，并返回羽化权重。

    先去掉亮星掩膜内像素，再对 science 做 sigma=16px 高斯平滑；
    核心阈值 max(6*平滑噪声, peak_frac*峰值)。为避免生硬圆盘边界，
    在阈值外按 feather_frac 宽度做 smoothstep 羽化：核心内 alpha=1，
    阈值外 alpha 平滑降到 0；ZOGY 前把 science 按 alpha 与缩放模板混合，
    使残差在过渡带平滑衰减而不是突然截断。
    返回 (binary_mask, alpha_mask, info)。
    """
    a = np.asarray(img, dtype=float)
    work = np.where(np.isfinite(a), a, 0.0).copy()
    smask = np.asarray(star_mask, dtype=bool) if star_mask is not None else None
    if smask is not None and smask.any():
        work[smask] = 0.0
    med = float(np.median(work))
    work = np.clip(work - med, 0.0, None)
    work[work > np.percentile(work, 99.95)] = 0.0
    smooth = ndimage.gaussian_filter(work, float(sigma_px), mode="nearest")
    valid = ~smask if smask is not None else np.ones_like(smooth, dtype=bool)
    vals = smooth[valid]
    zero_mask = np.zeros_like(a, dtype=bool)
    zero_alpha = np.zeros_like(a, dtype=float)
    if vals.size < 100:
        return zero_mask, zero_alpha, {"applied": False, "reason": "too few valid"}
    peak = float(np.percentile(vals, 99.99))
    med_s = float(np.median(vals))
    mad_s = 1.4826 * float(np.median(np.abs(vals - med_s)))
    if not np.isfinite(peak) or peak <= med_s + 5.0 * max(mad_s, 1e-9):
        return zero_mask, zero_alpha, {"applied": False, "reason": "no extended bright source"}
    thresh = max(med_s + noise_k * max(mad_s, 1e-9), med_s + float(peak_frac) * (peak - med_s))
    mask = smooth > thresh
    frac = float(mask.mean())
    # 羽化：从 thresh 向外降到 thresh - feather_width，smoothstep 0->1
    low_thresh = med_s + (1.0 - float(feather_frac)) * float(peak_frac) * (peak - med_s)
    low_thresh = min(low_thresh, thresh * 0.98)
    feather_width = max(thresh - low_thresh, 1e-9)
    u = np.clip((smooth - low_thresh) / feather_width, 0.0, 1.0)
    alpha = u * u * (3.0 - 2.0 * u)
    if smask is not None:
        alpha[smask] = 0.0
    feather_region = alpha > 0.02
    ffrac = float(feather_region.mean())
    info = {
        "applied": bool(frac >= 0.001 and frac <= 0.35),
        "sigma_px": float(sigma_px),
        "peak_frac": float(peak_frac),
        "feather_frac": float(feather_frac),
        "threshold": float(thresh),
        "low_threshold": float(low_thresh),
        "smooth_peak": float(peak),
        "smooth_mad": float(mad_s),
        "fraction": round(frac, 5),
        "feather_fraction": round(ffrac, 5),
    }
    if frac < 0.001:
        return zero_mask, zero_alpha, {**info, "applied": False, "reason": "mask too small"}
    if frac > 0.35:
        return zero_mask, zero_alpha, {**info, "applied": False, "reason": "mask too large"}
    return mask, alpha, info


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
        S_sigma, origin="lower", extent=extent, cmap="gray", vmin=-5.0, vmax=5.0,
        interpolation="nearest", aspect="equal",
    )
    tpl_meta = meta.get("template") or {}
    template_label = tpl_meta.get("label") or "Survey"
    tpl_band_label = tpl_meta.get("band") or band
    axes[0].set_title("Science (new observation)", color="#e8eefc", fontsize=12, pad=10)
    axes[1].set_title(f"{template_label} template ({tpl_band_label}, CDS HiPS)", color="#e8eefc", fontsize=12, pad=10)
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
        "ZOGY S: grayscale, white = positive flux, black = negative residual; scale -5 to +5 sigma",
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


def pick_band_v13(job_band, header):
    """以 FITS 头中的 FILTER 为主识别波段，显式保留 L/clear/open 无滤镜状态。"""

    def parse_token(raw):
        s = str(raw or "").strip().lower()
        if not s:
            return None
        if re.search(r"(?:^|[^a-z])(l|clear|open|unfiltered|none)(?:$|[^a-z])", s):
            return "L"
        m = re.search(r"(?:^|[^a-z])([ugriz])(?:$|[^a-z])", s)
        if m:
            return m.group(1)
        for ch in s:
            if ch in "ugriz":
                return ch
        return None

    header_band = None
    for key in ("FILTER", "FILT1", "FILTER1", "BAND", "INSFILT", "FILTER2"):
        if key in header:
            header_band = parse_token(header.get(key))
            if header_band:
                break
    job_band_norm = parse_token(job_band)
    if header_band == "L":
        return "L"
    if header_band in ("u", "g", "r", "i", "z"):
        return header_band
    if job_band_norm in ("u", "g", "r", "i", "z", "L"):
        return job_band_norm
    return "r"


def build_work_sat_mask(sat_raw, factor, shape):
    if sat_raw is None:
        return np.zeros(shape, dtype=bool)
    sat = np.asarray(sat_raw, dtype=bool)
    if sat.shape != shape and factor > 1:
        h, w = sat.shape
        nh, nw = shape
        hs, ws = nh * factor, nw * factor
        if h >= hs and w >= ws:
            sat = sat[:hs, :ws].reshape(nh, factor, nw, factor).any(axis=(1, 3))
        else:
            sat = np.zeros(shape, dtype=bool)
    elif sat.shape != shape:
        sat = np.zeros(shape, dtype=bool)
    if sat.any():
        # 目标是在原始像素尺度上膨胀约 6 px：factor=2 时 3 个工作像素，factor=6 时 1 个
        it = max(1, min(6, int(round(6.0 / max(1, int(factor))))))
        sat = ndimage.binary_dilation(sat, iterations=it)
    return sat


def poly2_design(xn, yn):
    return np.stack(
        [np.ones_like(xn), xn, yn, xn * xn, xn * yn, yn * yn], axis=-1
    )


def eval_poly2(coeff, h, w):
    xs = np.linspace(-1.0, 1.0, w, dtype=float)[None, :]
    ys = np.linspace(-1.0, 1.0, h, dtype=float)[:, None]
    xn = np.broadcast_to(xs, (h, w))
    yn = np.broadcast_to(ys, (h, w))
    c = np.asarray(coeff, dtype=float)
    return (
        c[0]
        + c[1] * xn
        + c[2] * yn
        + c[3] * xn * xn
        + c[4] * xn * yn
        + c[5] * yn * yn
    )


def _fit_background_surface(arr, good_mask=None, degree=2):
    """用粗块低分位数 + sigma-clip 低阶多项式拟合平滑背景/平坦场。

    块低分位数（默认 35%）减少恒星和星系亮结影响；正残差块（星系）被迭代
    剔除。与旧版 12x12 网格直接相减不同，这里只拟合一个全视场低阶曲面，
    不会把星系延展光当本底吃掉。
    """
    a = np.asarray(arr, dtype=float)
    h, w = a.shape
    good = np.isfinite(a)
    if good_mask is not None:
        good &= ~np.asarray(good_mask, dtype=bool)
    if int(good.sum()) < 100:
        med = float(np.nanmedian(a)) if np.isfinite(a).any() else 0.0
        return np.full((h, w), med, dtype=float), {
            "blocks_total": 0, "blocks_used": 0, "rms": 0.0,
            "min": med, "max": med, "ok": False,
        }
    target = max(70.0, min(170.0, min(h, w) / 8.0))
    ny = max(5, min(14, int(round(h / target))))
    nx = max(5, min(20, int(round(w / target))))
    yedges = np.linspace(0, h, ny + 1).astype(int)
    xedges = np.linspace(0, w, nx + 1).astype(int)
    xc, yc, vals = [], [], []
    for j in range(ny):
        y0, y1 = int(yedges[j]), int(yedges[j + 1])
        for i in range(nx):
            x0, x1 = int(xedges[i]), int(xedges[i + 1])
            block = a[y0:y1, x0:x1]
            gm = good[y0:y1, x0:x1]
            sel = block[gm & np.isfinite(block)]
            if sel.size < max(24, int(0.12 * max(1, gm.size))):
                continue
            # 用块中位数：对零均值噪声模板无偏，对正天空背景也稳健；星系亮块靠后续 clip 剔除
            q = float(np.median(sel))
            if not np.isfinite(q):
                continue
            xc.append((x0 + x1 - 1) / 2.0)
            yc.append((y0 + y1 - 1) / 2.0)
            vals.append(q)
    vals = np.asarray(vals, dtype=float)
    xc = np.asarray(xc, dtype=float)
    yc = np.asarray(yc, dtype=float)
    info = {"blocks_total": int(ny * nx), "blocks_used": 0, "rms": 0.0, "ok": False}
    if vals.size < 6:
        med = float(np.median(vals)) if vals.size else float(np.nanmedian(a))
        surf = np.full((h, w), med, dtype=float)
        info.update({"min": med, "max": med})
        return surf, info
    xn = (xc / max(1.0, w - 1.0)) * 2.0 - 1.0
    yn = (yc / max(1.0, h - 1.0)) * 2.0 - 1.0
    A = poly2_design(xn, yn)
    keep = np.ones(vals.size, dtype=bool)
    coeff = np.zeros(6, dtype=float)
    for _ in range(6):
        if int(keep.sum()) < 6:
            break
        try:
            coeff = np.linalg.lstsq(A[keep], vals[keep], rcond=None)[0]
        except Exception:
            break
        pred = A @ coeff
        resid = vals - pred
        med_r = float(np.median(resid[keep]))
        mad_r = 1.4826 * float(np.median(np.abs(resid[keep] - med_r)))
        scale = max(mad_r, 1e-6 * max(abs(float(np.median(vals))), 1.0))
        new_keep = np.abs(resid - med_r) <= 2.5 * scale
        # 星系块通常显著高于背景：正向离群值使用更严格阈值
        new_keep &= (resid - med_r) <= 2.0 * scale
        if new_keep.sum() < 6:
            break
        if np.array_equal(new_keep, keep):
            keep = new_keep
            break
        keep = new_keep
    pred = A @ coeff
    resid = vals[keep] - pred[keep]
    rms = float(np.sqrt(np.mean(resid ** 2))) if resid.size else 0.0
    surf = eval_poly2(coeff, h, w)
    ok = bool(np.all(np.isfinite(surf)))
    vmin = float(np.nanmin(surf)) if ok else 0.0
    vmax = float(np.nanmax(surf)) if ok else 0.0
    info.update({
        "blocks_used": int(keep.sum()),
        "rms": rms,
        "min": vmin,
        "max": vmax,
        "ok": ok,
    })
    return surf, info


def subtract_background_v13(arr, invalid=None):
    a = np.asarray(arr, dtype=float)
    surf, info = _fit_background_surface(a, invalid)
    out = a - surf
    return out, surf, info


def repair_template_holes(raw):
    """修复 HiPS 模板的零值/NaN 孔洞，避免后续 FFT 出现 Gibbs 振铃。"""
    arr = np.asarray(raw, dtype=float).copy()
    finite = np.isfinite(arr)
    # HiPS 模板通常已经做过天空扣除，背景噪声在 0 附近对称分布，约一半像素为负值；
    # 绝不能把 <=0 当作孔洞。HiPS 的无数据孔洞表现为 NaN 或精确的 0。
    invalid = (~finite) | (arr == 0.0)
    if not invalid.any():
        return arr, invalid
    if (~invalid).sum() < 16:
        med = float(np.median(pos)) if pos.size else 0.0
        arr[:] = med
        return arr, invalid
    idx = ndimage.distance_transform_edt(invalid, return_distances=False, return_indices=True)
    filled = arr[tuple(idx)]
    smooth = ndimage.gaussian_filter(filled, 1.0, mode="nearest")
    arr[invalid] = smooth[invalid]
    return arr, invalid


def _robust_std_mask(arr, mask=None):
    a = np.asarray(arr, dtype=float)
    good = np.isfinite(a)
    if mask is not None:
        good &= ~np.asarray(mask, dtype=bool)
    if int(good.sum()) < 16:
        return robust_std(a)
    return robust_std(a[good])


def detect_peaks_v13(img, max_peaks=250, thresh_sigma=5.5, mask=None):
    h, w = img.shape
    margin = 6
    if h < 2 * margin + 4 or w < 2 * margin + 4:
        return np.zeros((0, 2), dtype=int)
    a = np.asarray(img, dtype=float)
    good = np.isfinite(a)
    if mask is not None:
        good &= ~np.asarray(mask, dtype=bool)
    if int(good.sum()) < 32:
        return np.zeros((0, 2), dtype=int)
    med = float(np.median(a[good]))
    work = np.where(good, a - med, 0.0)
    sm = ndimage.gaussian_filter(work, 1.2, mode="nearest")
    sig = _robust_std_mask(sm, ~good)
    if not np.isfinite(sig) or sig <= 0:
        return np.zeros((0, 2), dtype=int)
    mx = ndimage.maximum_filter(sm, size=7, mode="nearest")
    ys, xs = np.where((sm == mx) & (sm > thresh_sigma * sig))
    keep = (ys >= margin) & (ys < h - margin) & (xs >= margin) & (xs < w - margin)
    if mask is not None and mask.any():
        dist = ndimage.distance_transform_edt(~mask)
        keep &= dist[ys, xs] > 4.0
    ys, xs = ys[keep], xs[keep]
    if len(xs) == 0:
        return np.zeros((0, 2), dtype=int)
    vals = sm[ys, xs]
    order = np.argsort(vals)[::-1]
    return np.stack([xs[order], ys[order]], axis=1)[:max_peaks]


def _local_centroid(img, x, y, mask=None):
    h, w = img.shape
    xi, yi = int(round(float(x))), int(round(float(y)))
    r = 3
    if xi < r or yi < r or xi >= w - r or yi >= h - r:
        return float(xi), float(yi)
    sub = np.asarray(img[yi - r: yi + r + 1, xi - r: xi + r + 1], dtype=float)
    if not np.all(np.isfinite(sub)):
        return float(xi), float(yi)
    bg = float(np.percentile(sub, 20.0))
    wgt = np.clip(sub - bg, 0.0, None)
    if mask is not None:
        wgt = np.where(mask[yi - r: yi + r + 1, xi - r: xi + r + 1], 0.0, wgt)
    total = float(wgt.sum())
    if total <= 0:
        return float(xi), float(yi)
    yy, xx = np.mgrid[-r: r + 1, -r: r + 1]
    cx = float((wgt * xx).sum() / total)
    cy = float((wgt * yy).sum() / total)
    if abs(cx) > 2.0 or abs(cy) > 2.0:
        return float(xi), float(yi)
    return xi + cx, yi + cy


def refine_shift_subpixel(sci, ref, mask_sci=None, mask_ref=None):
    ps = detect_peaks_v13(sci, max_peaks=90, thresh_sigma=5.5, mask=mask_sci)
    pr = detect_peaks_v13(ref, max_peaks=360, thresh_sigma=5.0, mask=mask_ref)
    if len(ps) < 2 or len(pr) < 2:
        return 0.0, 0.0, 0, 0
    max_shift = 25
    votes = {}
    for sx, sy in ps:
        for rx, ry in pr:
            dx = int(round(float(sx - rx)))
            dy = int(round(float(sy - ry)))
            if abs(dx) <= max_shift and abs(dy) <= max_shift:
                votes[(dx, dy)] = votes.get((dx, dy), 0) + 1
    if not votes:
        return 0.0, 0.0, 0, 0
    best_votes = max(votes.values())
    if best_votes < 3:
        return 0.0, 0.0, int(best_votes), 0
    best = [k for k, v in votes.items() if v == best_votes]
    mode = min(best, key=lambda k: k[0] * k[0] + k[1] * k[1])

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

    dx, dy = float(mode[0]), float(mode[1])
    if mode != (0, 0):
        if score(dx, dy) <= score(0.0, 0.0) + 0.015:
            dx, dy = 0.0, 0.0

    # 亚像素修正：在整数平移附近匹配星点，用局部质心差的中位数修正
    pr_f = pr.astype(float)
    diffs = []
    for sx, sy in ps[:60]:
        if len(pr_f) == 0:
            break
        tx = float(sx) - dx
        ty = float(sy) - dy
        dist = np.hypot(pr_f[:, 0] - tx, pr_f[:, 1] - ty)
        k = int(np.argmin(dist))
        if dist[k] > 3.5:
            continue
        cxs, cys = _local_centroid(sci, sx, sy, mask_sci)
        cxr, cyr = _local_centroid(ref, pr[k, 0], pr[k, 1], mask_ref)
        ox, oy = cxs - cxr, cys - cyr
        if abs(ox - dx) <= 1.8 and abs(oy - dy) <= 1.8:
            diffs.append((ox, oy))
    sub_n = 0
    if len(diffs) >= 5:
        d = np.asarray(diffs, dtype=float)
        mx = float(np.median(d[:, 0]))
        my = float(np.median(d[:, 1]))
        mdx = 1.4826 * float(np.median(np.abs(d[:, 0] - mx)))
        mdy = 1.4826 * float(np.median(np.abs(d[:, 1] - my)))
        ok = (np.abs(d[:, 0] - mx) <= max(0.35, 2.5 * mdx)) & (
            np.abs(d[:, 1] - my) <= max(0.35, 2.5 * mdy)
        )
        if int(ok.sum()) >= 4:
            dx = float(np.median(d[ok, 0]))
            dy = float(np.median(d[ok, 1]))
            sub_n = int(ok.sum())
    return dx, dy, int(best_votes), sub_n


def shift_ref_and_mask(ref, mask, dx, dy):
    if abs(dx) < 1e-3 and abs(dy) < 1e-3:
        return ref, mask
    shifted = ndimage.shift(ref, (dy, dx), order=3, mode="nearest", prefilter=True)
    shifted = np.where(np.isfinite(shifted), shifted, float(np.median(ref)))
    if mask is not None and np.asarray(mask).any():
        sm = ndimage.shift(np.asarray(mask, dtype=float), (dy, dx), order=0, mode="nearest")
        sm = ndimage.binary_dilation(sm > 0.5, iterations=1)
    else:
        sm = np.zeros(ref.shape, dtype=bool)
    return shifted, sm


def aperture_flux_v13(img, x, y, r, r_in, r_out, mask=None):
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
    valid = np.isfinite(sub)
    if mask is not None:
        msub = mask[y0:y1, x0:x1]
        valid &= ~msub
        if float(msub[ap].sum()) > 0.08 * float(ap.sum()):
            return None
        if float(msub[ann].sum()) > 0.35 * float(ann.sum()):
            return None
    apv = ap & valid
    annv = ann & valid
    if apv.sum() < 4 or annv.sum() < 8:
        return None
    bg = float(np.median(sub[annv]))
    return float(np.nansum(sub[apv] - bg))


def _measure_unsaturated_psf(
    img, mask=None, star_list=None, max_peaks=20000, thresh_sigma=3.8, max_fits=180,
    amp_lo_sigma=8.0, amp_hi_sigma=24.0, sigma_lo=0.25, sigma_hi=2.5,
):
    """在未饱和的暗/中等亮度星点上测高斯 PSF。

    不能直接用最亮的一批峰：HiPS 模板常有亮星核心饱和/展宽（PS1 亮星拟合
    会得到 2–3 px 的假 PSF），会把 ZOGY 的 PSF 匹配带偏。这里先用较深阈值
    取峰，再只保留峰高 8–24 倍背景稳健噪声的星点，并用 MAD 剔除延展源。
    """
    a = np.asarray(img, dtype=float)
    h, w = a.shape
    noise = float(_robust_std_mask(a, mask))
    if not np.isfinite(noise) or noise <= 0:
        return 1.5, 0, 0.0, 0.0
    vals = []
    used = 0
    if star_list:
        for xx, yy, _mag in star_list[:max_fits]:
            xi, yi = int(round(float(xx))), int(round(float(yy)))
            if xi < 9 or yi < 9 or xi >= w - 9 or yi >= h - 9:
                continue
            if mask is not None and mask[yi - 8: yi + 9, xi - 8: xi + 9].any():
                continue
            fit = _fit_gauss_stamp(a, xx, yy, r=8, mask=mask)
            if fit is None:
                continue
            sig = float(fit["sigma"])
            if sigma_lo <= sig <= sigma_hi:
                vals.append(sig)
            used += 1
        if len(vals) < 6:
            vals = []
            used = 0
        else:
            arr = np.asarray(vals, dtype=float)
            med = float(np.median(arr))
            mad = 1.4826 * float(np.median(np.abs(arr - med)))
            if arr.size > 5 and mad > 0:
                keep = np.abs(arr - med) <= 2.8 * max(mad, 0.05)
                if int(keep.sum()) >= 4:
                    arr = arr[keep]
                    med = float(np.median(arr))
                    mad = 1.4826 * float(np.median(np.abs(arr - med)))
            return float(min(max(med, 0.25), 6.0)), int(arr.size), float(mad), noise
    peaks = detect_peaks_v13(
        a, max_peaks=max_peaks, thresh_sigma=thresh_sigma, mask=mask
    )
    for x, y in peaks:
        xi, yi = int(x), int(y)
        if xi < 9 or yi < 9 or xi >= w - 9 or yi >= h - 9:
            continue
        if mask is not None and mask[yi - 8: yi + 9, xi - 8: xi + 9].any():
            continue
        st = a[yi - 8: yi + 9, xi - 8: xi + 9]
        if not np.all(np.isfinite(st)):
            continue
        ring = np.concatenate([st[0, :], st[-1, :], st[:, 0], st[:, -1]])
        pv = float(np.max(st) - np.median(ring))
        if not (amp_lo_sigma * noise <= pv <= amp_hi_sigma * noise):
            continue
        fit = _fit_gauss_stamp(a, x, y, r=8, mask=mask)
        if fit is None:
            continue
        sig = float(fit["sigma"])
        if sigma_lo <= sig <= sigma_hi:
            vals.append(sig)
            if len(vals) >= max_fits:
                break
        used += 1
    if len(vals) < 6:
        # 视场较浅/噪声较大时退回更宽亮度范围，仍排除最亮饱和端
        vals = []
        used = 0
        for x, y in peaks:
            xi, yi = int(x), int(y)
            if xi < 9 or yi < 9 or xi >= w - 9 or yi >= h - 9:
                continue
            if mask is not None and mask[yi - 8: yi + 9, xi - 8: xi + 9].any():
                continue
            st = a[yi - 8: yi + 9, xi - 8: xi + 9]
            if not np.all(np.isfinite(st)):
                continue
            ring = np.concatenate([st[0, :], st[-1, :], st[:, 0], st[:, -1]])
            pv = float(np.max(st) - np.median(ring))
            if not (6.0 * noise <= pv <= 80.0 * noise):
                continue
            fit = _fit_gauss_stamp(a, x, y, r=8, mask=mask)
            if fit is None:
                continue
            sig = float(fit["sigma"])
            if 0.25 <= sig <= 6.0:
                vals.append(sig)
                if len(vals) >= 120:
                    break
            used += 1
    if not vals:
        return 1.5, 0, 0.0, noise
    arr = np.asarray(vals, dtype=float)
    med = float(np.median(arr))
    mad = 1.4826 * float(np.median(np.abs(arr - med)))
    if arr.size > 5 and mad > 0:
        keep = np.abs(arr - med) <= 2.8 * max(mad, 0.05)
        if int(keep.sum()) >= 4:
            arr = arr[keep]
            med = float(np.median(arr))
            mad = 1.4826 * float(np.median(np.abs(arr - med)))
    return float(min(max(med, 0.25), 6.0)), int(arr.size), float(mad), noise


def estimate_psf_sigma_single(img, mask=None, star_list=None):
    sigma, n, _mad, _noise = _measure_unsaturated_psf(img, mask=mask, star_list=star_list)
    return float(sigma), int(n)


def fit_photometric_flat_v13(sci, ref, mask_sci, mask_ref, sigma_s=None, sigma_r=None, star_list=None):
    """用科学帧/模板匹配星点的孔径流量比拟合乘性响应曲面（仪器平场/渐晕）。

    对每颗亮星测 fs/fr，在 log 空间拟合二次多项式并 sigma-clip；归一化到中位数。
    若该梯度只是加性天空亮度，星点比值应近似常数，拟合得到的 flat≈1，随后由
    加性背景曲面扣除天空梯度。这样不会把加性天空梯度误当平场乘进去。
    """
    if sigma_s is None:
        sigma_s, _ = estimate_psf_sigma_single(sci, mask_sci)
    if sigma_r is None:
        sigma_r, _ = estimate_psf_sigma_single(ref, mask_ref)
    r_ap = max(4.5, 3.8 * max(sigma_s, sigma_r) + 1.0)
    r_in = r_ap + 2.0
    r_out = r_in + max(5.0, r_ap * 0.9)
    std_s = _robust_std_mask(sci, mask_sci)
    std_r = _robust_std_mask(ref, mask_ref)
    area = math.pi * r_ap * r_ap
    xs, ys, ratios, fluxes = [], [], [], []
    if star_list:
        try:
            from scipy.spatial import cKDTree
            _st_arr = np.asarray([[float(s[0]), float(s[1])] for s in star_list], dtype=float)
            _st_tree = cKDTree(_st_arr)
            _st_sep = np.full(len(star_list), 1e9)
            if len(_st_arr) >= 2:
                _dd, _ = _st_tree.query(_st_arr, k=2)
                _st_sep = _dd[:, 1]
        except Exception:
            _st_sep = np.full(len(star_list), 1e9)
        for _si, (sx, sy, _mag) in enumerate(star_list):
            if _st_sep[_si] < 16.0:
                continue
            x, y = float(sx), float(sy)
            fs = aperture_flux_v13(sci, x, y, r_ap, r_in, r_out, mask_sci)
            fr = aperture_flux_v13(ref, x, y, r_ap, r_in, r_out, mask_ref)
            if fs is None or fr is None:
                continue
            if fs < 12.0 * std_s * math.sqrt(area) or fr < 7.0 * std_r * math.sqrt(area):
                continue
            if fs <= 0 or fr <= 0:
                continue
            xs.append(x); ys.append(y)
            ratios.append(float(fs / fr)); fluxes.append(float(fs))
    else:
        ps = detect_peaks_v13(sci, max_peaks=180, thresh_sigma=5.5, mask=mask_sci)
        pr = detect_peaks_v13(ref, max_peaks=450, thresh_sigma=5.0, mask=mask_ref)
        if len(ps) < 4 or len(pr) < 4:
            return np.ones(sci.shape, dtype=float), {
                "applied": False, "reason": "可用星点不足", "n_stars": 0
            }
        prf = pr.astype(float)
        used_ref = set()
        for sx, sy in ps:
            dist = np.hypot(prf[:, 0] - float(sx), prf[:, 1] - float(sy))
            k = int(np.argmin(dist))
            if dist[k] > 2.8 or k in used_ref:
                continue
            x, y = float(sx), float(sy)
            fs = aperture_flux_v13(sci, x, y, r_ap, r_in, r_out, mask_sci)
            fr = aperture_flux_v13(ref, x, y, r_ap, r_in, r_out, mask_ref)
            if fs is None or fr is None:
                continue
            if fs < 12.0 * std_s * math.sqrt(area) or fr < 7.0 * std_r * math.sqrt(area):
                continue
            if fs <= 0 or fr <= 0:
                continue
            used_ref.add(k)
            xs.append(x); ys.append(y)
            ratios.append(float(fs / fr)); fluxes.append(float(fs))
    if len(ratios) < 10:
        return np.ones(sci.shape, dtype=float), {
            "applied": False, "reason": f"匹配星点仅 {len(ratios)} 颗", "n_stars": int(len(ratios))
        }
    xs = np.asarray(xs, dtype=float)
    ys = np.asarray(ys, dtype=float)
    ratios = np.asarray(ratios, dtype=float)
    fluxes = np.asarray(fluxes, dtype=float)
    order = np.argsort(fluxes)
    lo = int(0.12 * len(order))
    hi = max(lo + 1, int(0.94 * len(order)))
    if hi - lo < 10:
        lo, hi = 0, len(order)
    sel = order[lo:hi]
    xs, ys, ratios = xs[sel], ys[sel], ratios[sel]
    h, w = sci.shape
    xn = (xs / max(1.0, w - 1.0)) * 2.0 - 1.0
    yn = (ys / max(1.0, h - 1.0)) * 2.0 - 1.0
    # 若星点空间覆盖不足，不冒险外推 flat
    if np.ptp(xn) < 0.55 or np.ptp(yn) < 0.55:
        return np.ones(sci.shape, dtype=float), {
            "applied": False, "reason": "星点空间覆盖不足", "n_stars": int(len(ratios))
        }
    logr = np.log(np.clip(ratios, 1e-12, 1e12))
    A = poly2_design(xn, yn)
    keep = np.ones(logr.size, dtype=bool)
    coeff = np.zeros(6, dtype=float)
    for _ in range(5):
        if int(keep.sum()) < 8:
            break
        try:
            coeff = np.linalg.lstsq(A[keep], logr[keep], rcond=None)[0]
        except Exception:
            break
        resid = logr - (A @ coeff)
        med = float(np.median(resid[keep]))
        mad = 1.4826 * float(np.median(np.abs(resid[keep] - med)))
        scale = max(mad, 0.01)
        nk = np.abs(resid - med) <= 2.5 * scale
        if int(nk.sum()) < 8:
            break
        if np.array_equal(nk, keep):
            keep = nk
            break
        keep = nk
    if int(keep.sum()) < 8:
        return np.ones(sci.shape, dtype=float), {
            "applied": False, "reason": "星点拟合残差过大", "n_stars": int(len(ratios))
        }
    log_surf = eval_poly2(coeff, h, w)
    center = float(np.median(log_surf))
    log_surf -= center
    # 限制异常外推（视场角落无星时二次项可能爆炸）
    if float(np.max(np.abs(log_surf))) > math.log(4.0):
        return np.ones(sci.shape, dtype=float), {
            "applied": False, "reason": "平场外推范围异常", "n_stars": int(keep.sum())
        }
    flat = np.exp(log_surf)
    medf = float(np.median(flat))
    if not np.isfinite(medf) or medf <= 0:
        return np.ones(sci.shape, dtype=float), {"applied": False, "reason": "平场无效", "n_stars": 0}
    flat /= medf
    resid = logr[keep] - (A[keep] @ coeff)
    info = {
        "applied": True,
        "method": "star_flux_ratio_poly2",
        "n_stars": int(keep.sum()),
        "n_stars_total": int(len(ratios)),
        "log_scatter": float(1.4826 * np.median(np.abs(resid - np.median(resid)))),
        "range_min": float(np.min(flat)),
        "range_max": float(np.max(flat)),
        "norm_median": 1.0,
    }
    return flat, info


def _fit_gauss_stamp(img, x, y, r=8, mask=None):
    h, w = img.shape
    xi, yi = int(x), int(y)
    if xi < r or yi < r or xi >= w - r or yi >= h - r:
        return None
    if mask is not None and mask[yi - r: yi + r + 1, xi - r: xi + r + 1].any():
        return None
    raw = img[yi - r: yi + r + 1, xi - r: xi + r + 1]
    if not np.all(np.isfinite(raw)):
        return None
    ring = np.concatenate([raw[0, :], raw[-1, :], raw[:, 0], raw[:, -1]])
    bg = float(np.median(ring))
    stamp = raw - bg
    peak = float(np.max(stamp))
    if not np.isfinite(peak) or peak <= 0:
        return None
    yy, xx = np.mgrid[-r: r + 1, -r: r + 1]
    fitter = fitting.LevMarLSQFitter()
    try:
        g0 = models.Gaussian2D(
            amplitude=peak, x_mean=0.0, y_mean=0.0, x_stddev=1.2, y_stddev=1.2,
            bounds={
                "amplitude": (peak * 0.2, peak * 3.0),
                "x_mean": (-2.0, 2.0), "y_mean": (-2.0, 2.0),
                "x_stddev": (0.3, 7.0), "y_stddev": (0.3, 7.0),
            },
        )
        fit = fitter(g0, xx, yy, stamp)
        sx = float(fit.x_stddev.value)
        sy = float(fit.y_stddev.value)
        cx = float(fit.x_mean.value)
        cy = float(fit.y_mean.value)
        amp = float(fit.amplitude.value)
        if not (0.3 <= sx <= 7.5 and 0.3 <= sy <= 7.5):
            return None
        if max(sx, sy) / max(min(sx, sy), 1e-6) > 1.95:
            return None
        if abs(cx) > 1.8 or abs(cy) > 1.8 or amp <= 0:
            return None
        return {"sigma": math.sqrt(sx * sy), "amp": amp, "x": xi + cx, "y": yi + cy}
    except Exception:
        return None


def estimate_matched_psf_v13(sci, ref, mask_sci, mask_ref, star_list=None, max_pairs=70):
    """分别用两幅图中未饱和的紧凑星点测 PSF，避免亮星饱和核/星系把模板 PSF 带偏。"""
    sig_s, n_s, mad_s, noise_s = _measure_unsaturated_psf(
        sci, mask=mask_sci, star_list=star_list, max_fits=140
    )
    sig_r, n_r, mad_r, noise_r = _measure_unsaturated_psf(
        ref, mask=mask_ref, star_list=star_list, max_fits=180
    )
    paired = bool(n_s >= 6 and n_r >= 6)
    return {
        "sigma_s": float(sig_s),
        "sigma_r": float(sig_r),
        "paired": paired,
        "method": "unsaturated_stars",
        "pairs_used": int(min(n_s, n_r)),
        "pairs_fitted": int(n_s + n_r),
        "mad_s": float(mad_s),
        "mad_r": float(mad_r),
        "n_s": int(n_s),
        "n_r": int(n_r),
        "noise_s": round(float(noise_s), 4),
        "noise_r": round(float(noise_r), 5),
    }


def estimate_flux_ratio_v13(sci, ref, mask_sci, mask_ref, sigma_s, sigma_r, star_list=None):
    r_ap = max(4.5, 3.8 * max(sigma_s, sigma_r) + 1.0)
    r_in = r_ap + 2.0
    r_out = r_in + max(5.0, r_ap * 0.9)
    std_s = _robust_std_mask(sci, mask_sci)
    std_r = _robust_std_mask(ref, mask_ref)
    area = math.pi * r_ap * r_ap
    rows = []
    method = "gaia_unsaturated_stars"
    if star_list:
        for sx, sy, _mag in star_list:
            x, y = float(sx), float(sy)
            fs = aperture_flux_v13(sci, x, y, r_ap, r_in, r_out, mask_sci)
            fr = aperture_flux_v13(ref, x, y, r_ap, r_in, r_out, mask_ref)
            if fs is None or fr is None:
                continue
            if fs < 12.0 * std_s * math.sqrt(area) or fr < 6.0 * std_r * math.sqrt(area):
                continue
            if fs <= 0 or fr <= 0:
                continue
            rows.append((x, y, float(fs), float(fr), float(fs / fr)))
    else:
        ps = detect_peaks_v13(sci, max_peaks=260, thresh_sigma=5.5, mask=mask_sci)
        pr = detect_peaks_v13(ref, max_peaks=520, thresh_sigma=5.0, mask=mask_ref)
        if len(ps) < 2 or len(pr) < 2:
            return 1.0, {"n_pairs": 0, "n_used": 0, "method": "none"}
        prf = pr.astype(float)
        used = set()
        method = "bright_matched_stars"
        for sx, sy in ps:
            dist = np.hypot(prf[:, 0] - float(sx), prf[:, 1] - float(sy))
            k = int(np.argmin(dist))
            if dist[k] > 2.5 or k in used:
                continue
            x, y = float(sx), float(sy)
            fs = aperture_flux_v13(sci, x, y, r_ap, r_in, r_out, mask_sci)
            fr = aperture_flux_v13(ref, x, y, r_ap, r_in, r_out, mask_ref)
            if fs is None or fr is None:
                continue
            if fs < 12.0 * std_s * math.sqrt(area) or fr < 6.0 * std_r * math.sqrt(area):
                continue
            if fs <= 0 or fr <= 0:
                continue
            used.add(k)
            rows.append((x, y, float(fs), float(fr), float(fs / fr)))
    if not rows:
        return 1.0, {"n_pairs": 0, "n_used": 0, "method": "none"}
    rows.sort(key=lambda r: r[2], reverse=True)
    if len(rows) >= 16:
        lo = int(0.18 * len(rows))
        hi = max(lo + 8, int(0.96 * len(rows)))
        sample = rows[lo:hi]
    else:
        sample = rows
    arr = np.asarray([r[4] for r in sample], dtype=float)
    med = float(np.median(arr))
    mad = 1.4826 * float(np.median(np.abs(arr - med)))
    if len(arr) > 5 and mad > 0:
        ok = np.abs(arr - med) <= 2.5 * max(mad, med * 0.03)
        if int(ok.sum()) >= 4:
            arr = arr[ok]
            med = float(np.median(arr))
            mad = 1.4826 * float(np.median(np.abs(arr - med)))
    if not np.isfinite(med) or med <= 0:
        return 1.0, {"n_pairs": int(len(rows)), "n_used": 0, "method": "failed"}
    quad = {}
    xs = np.asarray([r[0] for r in sample], dtype=float)
    ys = np.asarray([r[1] for r in sample], dtype=float)
    rr = np.asarray([r[4] for r in sample], dtype=float)
    h, w = sci.shape
    for qname, m in (
        ("q1", (xs < w / 2) & (ys < h / 2)),
        ("q2", (xs >= w / 2) & (ys < h / 2)),
        ("q3", (xs < w / 2) & (ys >= h / 2)),
        ("q4", (xs >= w / 2) & (ys >= h / 2)),
    ):
        if m.sum() >= 2:
            quad[qname] = round(float(np.median(rr[m])), 2)
    info = {
        "method": method,
        "n_pairs": int(len(rows)),
        "n_used": int(len(arr)),
        "ratio_mad_frac": float(mad / med) if med > 0 else 0.0,
        "p25": float(np.percentile(arr, 25.0)),
        "p75": float(np.percentile(arr, 75.0)),
        "quadrants": quad,
    }
    return float(min(max(med, 1e-8), 1e8)), info


def _band_survey_pairs():
    return [
        {
            "survey": "SDSS DR9",
            "bands": [("g", "CDS/P/SDSS9/g"), ("r", "CDS/P/SDSS9/r")],
        },
        {
            "survey": "Pan-STARRS1 DR1",
            "bands": [("g", "CDS/P/PanSTARRS/DR1/g"), ("r", "CDS/P/PanSTARRS/DR1/r")],
        },
        {
            "survey": "DSS2",
            "bands": [("blue", "CDS/P/DSS2/blue"), ("red", "CDS/P/DSS2/red")],
        },
    ]


def fetch_l_survey_pairs(wcs, width, height, session):
    """为无滤镜 L 科学帧抓取同巡天 g+r 两带模板（在 Actions 上并行/依次下载）。"""
    wcs_dict = wcs_to_hips_dict(wcs, width, height)
    attempts = []
    for cand in _band_survey_pairs():
        survey = cand["survey"]
        try:
            bands = []
            for bname, hips in cand["bands"]:
                label = f"{survey} {bname}"
                params = {
                    "hips": hips, "wcs": json.dumps(wcs_dict),
                    "width": int(width), "height": int(height),
                    "format": "fits", "projection": "TAN",
                }
                log(f"template L: fetching {label} ({hips}) exact WCS {width}x{height}")
                data, n_finite = _fetch_hips_template(
                    session, hips, params, width, height, label, attempts=2, deadline_s=110.0
                )
                bands.append({"band": bname, "hips": hips, "data": data,
                              "finite": n_finite, "label": label})
            return {
                "survey": survey, "bands": bands, "fallback_center": False,
                "attempts": attempts, "exact": True,
            }
        except Exception as e:
            reason = f"{survey} g+r: {type(e).__name__}: {e}"
            attempts.append(reason)
            log(f"template L: {reason[:200]}; trying next survey")
    # 精确 WCS 不可用时才用中心/视场后备抓取
    cd = np.asarray(wcs.pixel_scale_matrix, dtype=float)
    scale_deg = math.sqrt(abs(float(np.linalg.det(cd))))
    fov = max(width, height) * scale_deg * 1.02
    for cand in _band_survey_pairs():
        survey = cand["survey"]
        try:
            bands = []
            for bname, hips in cand["bands"]:
                label = f"{survey} {bname}"
                params = {
                    "hips": hips,
                    "ra": float(wcs.wcs.crval[0]),
                    "dec": float(wcs.wcs.crval[1]),
                    "fov": float(fov),
                    "width": int(width), "height": int(height),
                    "format": "fits", "projection": "TAN",
                }
                data, n_finite = _fetch_hips_template(
                    session, hips, params, width, height, label, attempts=1, deadline_s=90.0
                )
                bands.append({"band": bname, "hips": hips, "data": data,
                              "finite": n_finite, "label": label})
            return {
                "survey": survey, "bands": bands, "fallback_center": True,
                "attempts": attempts, "exact": False,
            }
        except Exception as e:
            reason = f"{survey} g+r center/fov: {type(e).__name__}: {e}"
            attempts.append(reason)
            log(f"template L: {reason[:200]}")
    raise RuntimeError("L 波段 g+r 双带模板均不可用：" + "；".join(a.split(":")[0] for a in attempts[-4:]))


def _fit_composite_weights(sci, band_arrays, mask_sci, band_masks):
    """用匹配亮星的孔径流量做非负线性拟合：science ≈ a_g T_g + a_r T_r。"""
    h, w = sci.shape
    # 用第一带（若有 r 则优先 r）做星点匹配
    nbands = len(band_arrays)
    p_refs = [
        detect_peaks_v13(band_arrays[i], max_peaks=300, thresh_sigma=5.0, mask=band_masks[i])
        for i in range(nbands)
    ]
    ps = detect_peaks_v13(sci, max_peaks=180, thresh_sigma=5.5, mask=mask_sci)
    if len(ps) < 4:
        return None, {"reason": "科学帧星点不足"}
    # 以科学帧 L 峰为选星基准（避免只选 r 亮红星的颜色选择偏差）：
    # 在科学峰位置直接量各模板带的孔径流量，做非负线性合成拟合。
    r_idx = 1 if nbands > 1 else 0
    base_mask = band_masks[r_idx]
    base_img = band_arrays[r_idx]
    std_s = _robust_std_mask(sci, mask_sci)
    # 粗估 PSF，决定孔径
    sig_s, _ = estimate_psf_sigma_single(sci, mask_sci)
    sig_r, _ = estimate_psf_sigma_single(base_img, base_mask)
    r_ap = max(5.0, 3.8 * max(sig_s, sig_r) + 1.0)
    r_in = r_ap + 2.0
    r_out = r_in + max(5.0, r_ap * 0.9)
    area = math.pi * r_ap * r_ap
    psf = ps.astype(float)
    rows = []
    for sx, sy in psf:
        x, y = float(sx), float(sy)
        fs = aperture_flux_v13(sci, x, y, r_ap, r_in, r_out, mask_sci)
        if fs is None or fs < 12.0 * std_s * math.sqrt(area) or fs <= 0:
            continue
        fbs = []
        ok = True
        for i in range(nbands):
            fb = aperture_flux_v13(band_arrays[i], x, y, r_ap, r_in, r_out, band_masks[i])
            if fb is None or not np.isfinite(fb):
                ok = False
                break
            fbs.append(max(float(fb), 0.0))
        if not ok or max(fbs) <= 0:
            continue
        rows.append((float(fs), fbs))
        if len(rows) >= 110:
            break
    if len(rows) < 8:
        return None, {"reason": f"多带匹配星点仅 {len(rows)} 颗", "n_stars": int(len(rows))}
    rows.sort(key=lambda x: x[0], reverse=True)
    if len(rows) >= 16:
        rows = rows[int(0.15 * len(rows)): max(8, int(0.95 * len(rows)))]
    fs = np.asarray([r[0] for r in rows], dtype=float)
    F = np.asarray([r[1] for r in rows], dtype=float)  # (n, nbands)
    # 归一化列尺度后用 NNLS，避免大动态范围导致数值问题
    col = np.linalg.norm(F, axis=0)
    col = np.where(col > 0, col, 1.0)
    Fn = F / col
    keep = np.ones(fs.size, dtype=bool)
    coef = None
    for _ in range(5):
        if int(keep.sum()) < 6:
            break
        try:
            c, _ = nnls(Fn[keep], fs[keep])
        except Exception:
            break
        coef = c
        pred = Fn @ c
        rel = (pred - fs) / np.maximum(fs, 1e-9)
        med = float(np.median(rel[keep]))
        mad = 1.4826 * float(np.median(np.abs(rel[keep] - med)))
        scale = max(mad, 0.02)
        nk = np.abs(rel - med) <= 2.5 * scale
        if int(nk.sum()) < 6:
            break
        if np.array_equal(nk, keep):
            keep = nk
            break
        keep = nk
    if coef is None or int(keep.sum()) < 6:
        return None, {"reason": "多带线性拟合失败", "n_stars": int(len(rows))}
    c = coef / col
    if not np.isfinite(c).all() or c.sum() <= 0:
        return None, {"reason": "多带权重全为 0", "n_stars": int(len(rows))}
    c = c / c.sum()

    # 与单带最佳相比检查复合模板是否真的降低残差。注意 c 已归一化为
    # 相对权重（和为 1），不能直接拿 F @ c 与科学帧流量比较，必须先乘
    # 一个整体流量缩放因子，否则 rel_scatter 恒为 ~1 并把合成模板误杀。
    def rel_med(pred):
        r = np.abs(pred - fs) / np.maximum(fs, 1e-9)
        return float(np.median(r[keep]))

    shape_pred = F @ c
    comp_scale = float(
        np.dot(shape_pred, fs) / max(np.dot(shape_pred, shape_pred), 1e-20)
    )
    pred_comp = shape_pred * comp_scale
    singles = []
    for i in range(nbands):
        s_i = float(np.dot(F[:, i], fs) / max(np.dot(F[:, i], F[:, i]), 1e-20))
        singles.append((rel_med(F[:, i] * s_i), i))
    best_single, ibest = min(singles, key=lambda t: t[0])
    comp_scatter = rel_med(pred_comp)
    if comp_scatter > best_single * 1.04:
        c = np.zeros(nbands, dtype=float)
        c[ibest] = 1.0
        comp_scatter = best_single
    return c, {
        "n_stars": int(keep.sum()),
        "n_stars_total": int(len(rows)),
        "rel_scatter": float(comp_scatter),
        "best_single_scatter": float(best_single),
        "comp_scale": float(comp_scale),
        "raw_weights": [round(float(v), 5) for v in c.tolist()],
    }


def build_empirical_psf(img, mask=None, star_list=None, max_stars=80, rad=10):
    """从未饱和孤立星点中值叠加经验 PSF（支持非高斯翼/像素响应差异）。

    优先使用已对齐/精化的 Gaia 星位；检查峰值与饱和平台后构堆叠。若没有
    star_list，则退化为从图中检测峰。
    """
    a = np.asarray(img, dtype=float)
    h, w = a.shape
    noise = float(_robust_std_mask(a, mask))
    if not np.isfinite(noise) or noise <= 0:
        return None, {"reason": "noise invalid"}
    if star_list:
        src = [(float(s[0]), float(s[1])) for s in star_list]
        source_mode = "gaia"
    else:
        peaks = detect_peaks_v13(a, max_peaks=20000, thresh_sigma=5.0, mask=mask)
        if len(peaks) < 12:
            return None, {"reason": f"peaks too few ({len(peaks)})"}
        src = [(float(p[0]), float(p[1])) for p in peaks]
        source_mode = "peaks"
    # 隔离性：星表内 16px 内有别的星则跳过（峰模式跳过邻居密集）
    suppress = set()
    if len(src) > 1:
        arr_src = np.asarray(src, dtype=float)
        try:
            from scipy.spatial import cKDTree
            tree = cKDTree(arr_src)
            for i0 in range(len(src)):
                nb = tree.query_ball_point(arr_src[i0], r=16.0)
                if len(nb) > 1:
                    suppress.add(i0)
        except Exception:
            pass
    stacks = []
    yy_st, xx_st = np.mgrid[0:2 * rad + 1, 0:2 * rad + 1]
    dist_c = np.hypot(yy_st - rad, xx_st - rad)
    for idx, (sx, sy) in enumerate(src):
        if idx in suppress:
            continue
        xi, yi = int(round(sx)), int(round(sy))
        if xi < rad + 2 or yi < rad + 2 or xi >= w - rad - 2 or yi >= h - rad - 2:
            continue
        if mask is not None and np.asarray(mask)[yi - rad - 1: yi + rad + 2,
                                              xi - rad - 1: xi + rad + 2].any():
            continue
        st = a[yi - rad: yi + rad + 1, xi - rad: xi + rad + 1]
        if st.shape != (2 * rad + 1, 2 * rad + 1) or not np.all(np.isfinite(st)):
            continue
        border = np.concatenate([st[0, :], st[-1, :], st[:, 0], st[:, -1]])
        bkg = float(np.median(border))
        sub = st - bkg
        peak = float(np.max(sub))
        if peak < 8.0 * noise:
            continue
        # 饱和/平台检查：真实未饱和星点高像素很少；饱和核心呈平台
        n_flat = int(np.sum(sub > 0.90 * peak))
        if n_flat > 4:
            continue
        iy, ix = np.unravel_index(int(np.argmax(sub)), sub.shape)
        if iy < 1 or ix < 1 or iy >= st.shape[0] - 1 or ix >= st.shape[1] - 1:
            continue
        # 与 Gaia 预测位置偏差过大则跳过（防止错配到邻居）
        if source_mode == "gaia" and math.hypot((xi - rad + ix) - sx, (yi - rad + iy) - sy) > 3.0:
            continue
        other = sub[dist_c > 5.0]
        if other.size and float(np.max(other)) > 0.25 * peak:
            continue
        patch = sub[iy - 1: iy + 2, ix - 1: ix + 2]
        wgt = np.clip(patch, 0.0, None)
        tot = float(wgt.sum())
        if tot <= 0:
            continue
        yy3, xx3 = np.mgrid[-1:2, -1:2]
        cy = iy + float((wgt * yy3).sum() / tot)
        cx = ix + float((wgt * xx3).sum() / tot)
        if abs(cy - rad) > rad - 1 or abs(cx - rad) > rad - 1:
            continue
        shifted = ndimage.shift(sub, (rad - cy, rad - cx), order=3, mode="constant", cval=0.0)
        shifted = np.clip(shifted, 0.0, None)
        tt = float(shifted.sum())
        if tt <= 0 or not np.isfinite(tt):
            continue
        stacks.append(shifted / tt)
        if len(stacks) >= max_stars:
            break
    if len(stacks) < 10:
        return None, {"reason": f"stars too few ({len(stacks)})", "mode": source_mode}
    psf = np.median(np.asarray(stacks, dtype=float), axis=0)
    psf = np.clip(psf, 0.0, None)
    inc = 0.25 * rad
    yy, xx = np.mgrid[0:2 * rad + 1, 0:2 * rad + 1]
    rr = np.hypot(yy - rad, xx - rad)
    win = np.ones_like(psf)
    edge = rr > (rad - inc)
    win[edge] = 0.5 * (1.0 + np.cos(math.pi * (rr[edge] - (rad - inc)) / inc))
    psf *= win
    psf /= max(float(psf.sum()), 1e-20)
    return psf, {"n_stars": int(len(stacks)), "rad": int(rad),
                 "stamp": int(2 * rad + 1), "mode": source_mode}


def _psf_otf(psf, h, w):
    ph, pw = psf.shape
    cy, cx = ph // 2, pw // 2
    pad = np.zeros((h, w), dtype=float)
    rows = (np.arange(ph) - cy) % h
    cols = (np.arange(pw) - cx) % w
    pad[np.ix_(rows, cols)] = np.asarray(psf, dtype=float)
    return np.fft.rfft2(pad)


def zogy_difference_v13(new_img, ref_img, sigma_new_px, sigma_ref_px, flux_ratio, mask=None,
                        psf_new=None, psf_ref=None, alpha_new=0.0, alpha_ref=0.0,
                        astrometric_sigma_px=0.0, use_s_corr=True):
    """ZOGY 差分；默认解析高斯 OTF，也可传入经验 PSF 数组。

    use_s_corr=True 时按 Zackay et al. (2016) 公式 (25)-(33) 计算 S_corr：
    在显著性图中加入源泊松噪声方差（new/ref 各自空间变化的 variance map）
    与配准误差引起的一阶梯度方差，抑制亮星/星系结构周围的假高显著性。
    """
    h, w = new_img.shape
    new_a = np.asarray(new_img, dtype=float).copy()
    ref_a = np.asarray(ref_img, dtype=float).copy()
    good_new = np.isfinite(new_a)
    good_ref = np.isfinite(ref_a)
    good = good_new & good_ref
    if mask is not None:
        good &= ~np.asarray(mask, dtype=bool)
    if int(good.sum()) < 16:
        raise RuntimeError("ZOGY 有效像素不足")
    med_new = float(np.median(new_a[good]))
    med_ref = float(np.median(ref_a[good]))
    new_a = np.where(good_new, new_a, med_new)
    ref_a = np.where(good_ref, ref_a, med_ref)
    if mask is not None:
        new_a[mask] = med_new
        ref_a[mask] = med_ref
    fy = np.fft.fftfreq(h)[:, None]
    fx = np.fft.rfftfreq(w)[None, :]
    f2 = fx * fx + fy * fy
    if psf_new is not None and psf_ref is not None:
        f_new = _psf_otf(psf_new, h, w)
        f_ref = _psf_otf(psf_ref, h, w)
    else:
        f_new = np.exp(-2.0 * math.pi ** 2 * sigma_new_px ** 2 * f2)
        f_ref = np.exp(-2.0 * math.pi ** 2 * sigma_ref_px ** 2 * f2)
    new_hat = np.fft.rfft2(new_a)
    ref_hat = np.fft.rfft2(ref_a)
    s_new = _robust_std_mask(new_a, mask)
    s_ref = _robust_std_mask(ref_a, mask)
    b = float(flux_ratio)
    denom = np.sqrt(
        (s_new ** 2) * (np.abs(f_ref) ** 2) + (b * s_ref) ** 2 * (np.abs(f_new) ** 2)
    )
    floor = max(float(np.max(denom)) * 1e-12, 1e-30)
    denom = np.maximum(denom, floor)
    d_hat = (f_ref * new_hat - b * f_new * ref_hat) / denom
    D = np.fft.irfft2(d_hat, s=(h, w))
    const = math.sqrt((b * s_ref) ** 2 + s_new ** 2)
    p_hat = f_ref * f_new * const / denom
    s_hat = np.conj(p_hat) * d_hat
    S = np.fft.irfft2(s_hat, s=(h, w))
    if mask is not None:
        D = np.where(mask, 0.0, D)
        S = np.where(mask, 0.0, S)
    s_std = _robust_std_mask(S.ravel(), mask.ravel() if mask is not None else None)
    S_raw_sigma = S / max(s_std, 1e-12)
    if mask is not None:
        S_raw_sigma = np.where(mask, 0.0, S_raw_sigma)
    valid_mask = ~mask if mask is not None else np.ones_like(S_raw_sigma, dtype=bool)

    # ---- S_corr: 源噪声 + 配准噪声校正（Zackay et al. 2016, Eq. 25-33） ----
    use_corr = bool(use_s_corr) and (
        (alpha_new > 0.0) or (alpha_ref > 0.0) or (astrometric_sigma_px > 0.0)
    )
    if use_corr:
        denom_sq = denom * denom
        # 拆分 S = S_N - S_R（与 p_hat*d_hat 分解一致）
        k_n_hat = const * np.conj(f_new) * (np.abs(f_ref) ** 2) / denom_sq
        k_r_hat = b * const * np.conj(f_ref) * (np.abs(f_new) ** 2) / denom_sq
        # k_n/k_r 的实空间核（FFT 卷积约定下即 irfft2）
        k_n = np.fft.irfft2(k_n_hat, s=(h, w))
        k_r = np.fft.irfft2(k_r_hat, s=(h, w))
        # 每个像素的方差图（ADU^2）：背景方差 + 源泊松方差 alpha*max(flux,0)
        # 注意 new_a/ref_a 已减背景且已置 finite；mask 内为 median 附近。
        var_n = s_new ** 2 + alpha_new * np.clip(new_a, 0.0, None)
        var_r = s_ref ** 2 + alpha_ref * np.clip(ref_a, 0.0, None)
        if mask is not None:
            var_n = np.where(mask, s_new ** 2, var_n)
            var_r = np.where(mask, s_ref ** 2, var_r)
        # V(S_N) = Var_N *_circular (k_n^2)；FFT 域相乘
        kern_n2_hat = np.fft.rfft2(k_n * k_n)
        kern_r2_hat = np.fft.rfft2(k_r * k_r)
        v_sn = np.fft.irfft2(np.fft.rfft2(var_n) * kern_n2_hat, s=(h, w))
        v_sr = np.fft.irfft2(np.fft.rfft2(var_r) * kern_r2_hat, s=(h, w))
        v_extra = v_sn + v_sr
        if astrometric_sigma_px > 0.0:
            # 配准误差导致的一阶梯度方差 V_ast(S_N), V_ast(S_R)
            s_n_img = np.fft.irfft2(k_n_hat * new_hat, s=(h, w))
            s_r_img = np.fft.irfft2(k_r_hat * ref_hat, s=(h, w))
            gy_n, gx_n = np.gradient(s_n_img)
            gy_r, gx_r = np.gradient(s_r_img)
            v_extra = v_extra + (astrometric_sigma_px ** 2) * (
                gx_n * gx_n + gy_n * gy_n + gx_r * gx_r + gy_r * gy_r
            )
        # 避免除零：相对有效中位数极小 floor（不是用最大值，避免整幅过平滑）
        v_med = float(np.median(np.clip(v_extra[valid_mask], 0.0, None))) if valid_mask.any() else 1.0
        v_floor = max(v_med * 1e-10, 1e-20)
        S_corr = S / np.sqrt(np.maximum(v_extra, v_floor))
        if mask is not None:
            S_corr = np.where(mask, 0.0, S_corr)
        s_corr_std = _robust_std_mask(S_corr.ravel(), mask.ravel() if mask is not None else None)
        S_sigma = S_corr / max(s_corr_std, 1e-12)
        if mask is not None:
            S_sigma = np.where(mask, 0.0, S_sigma)
        s_corr_std_after = float(_robust_std_mask(S_sigma.ravel(), mask.ravel() if mask is not None else None))
        diag_extra = {
            "s_corr": True,
            "s_corr_raw_std": float(s_corr_std),
            "s_corr_std_after_norm": float(s_corr_std_after),
            "alpha_new": float(alpha_new),
            "alpha_ref": float(alpha_ref),
            "astrometric_sigma_px": float(astrometric_sigma_px),
            "v_extra_median": float(v_med),
            "k_n_peak": float(np.max(np.abs(k_n))),
            "k_r_peak": float(np.max(np.abs(k_r))),
        }
    else:
        S_sigma = S_raw_sigma
        diag_extra = {"s_corr": False}

    # 诊断量：用于比较不同版本/不同图像的残差水平
    s_valid = S_sigma[valid_mask & np.isfinite(S_sigma)]
    s_raw_valid = S_raw_sigma[valid_mask & np.isfinite(S_raw_sigma)]
    diag = {
        "s_std_raw": float(s_std),
        "s_p001": float(np.percentile(s_valid, 0.1)) if s_valid.size else 0.0,
        "s_p50": float(np.percentile(s_valid, 50.0)) if s_valid.size else 0.0,
        "s_p999": float(np.percentile(s_valid, 99.9)) if s_valid.size else 0.0,
        "s_abs_gt5_frac": float(np.mean(np.abs(s_valid) > 5.0)) if s_valid.size else 0.0,
        "s_raw_p001": float(np.percentile(s_raw_valid, 0.1)) if s_raw_valid.size else 0.0,
        "s_raw_p999": float(np.percentile(s_raw_valid, 99.9)) if s_raw_valid.size else 0.0,
        "s_raw_abs_gt5_frac": float(np.mean(np.abs(s_raw_valid) > 5.0)) if s_raw_valid.size else 0.0,
        "d_std": float(robust_std(D[valid_mask])) if valid_mask.any() else 0.0,
        "sigma_new_px": float(sigma_new_px),
        "sigma_ref_px": float(sigma_ref_px),
        "flux_ratio_b": float(b),
    }
    diag.update(diag_extra)
    return D, S_sigma, diag


def fill_science_mask_with_template(sci, ref, mask, flux_ratio):
    out = np.asarray(sci, dtype=float).copy()
    if mask is None or not np.asarray(mask).any():
        return out
    fill = float(flux_ratio) * np.asarray(ref, dtype=float)
    out[mask] = fill[mask]
    return out


def find_candidates_v13(S_sigma, wcs, stars, exclude_mask=None, max_out=10):
    h, w = S_sigma.shape
    border = max(8, min(h, w) // 45)
    work = np.array(S_sigma, dtype=float)
    work[~np.isfinite(work)] = 0.0
    work[:border, :] = 0.0
    work[-border:, :] = 0.0
    work[:, :border] = 0.0
    work[:, -border:] = 0.0
    bad = None
    if exclude_mask is not None and np.asarray(exclude_mask).any():
        bad = ndimage.binary_dilation(np.asarray(exclude_mask, dtype=bool), iterations=4)
        work[bad] = 0.0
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
        if bad is not None and bad[y, x]:
            continue
        snr = float(sm[y, x])
        if any((x - cx) ** 2 + (y - cy) ** 2 < 7 * 7 for cx, cy, _ in chosen):
            continue
        y0, y1 = max(0, y - 3), min(h, y + 4)
        x0, x1 = max(0, x - 3), min(w, x + 4)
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
            "x": round(cx, 2), "y": round(cy, 2),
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

def psf_match_subtract_v14(sci, ref, sigma_s, filled_mask, stat_mask, valid_mask,
                            star_list, galaxy_alpha=None, max_stars=140, fit_mask=None,
                            sigma_r=0.0, flux_ratio=None):
    """Alard-Lupton / HOTPANTS 风格 PSF 匹配相减（空间常数高斯核基底）。

    用未饱和 Gaia 星戳的最小二乘拟合非负高斯核线性组合 K=sum c_i G_i，
    将模板卷积到科学帧 PSF 后相减：D = science - K⊗template；
    再对 D 做 science PSF 尺度匹配滤波并用背景 MAD 归一化得到显著性。
    """
    from scipy.optimize import nnls
    sci = np.asarray(sci, dtype=np.float32)
    ref = np.asarray(ref, dtype=np.float32)
    h, w = sci.shape
    sigmas = [0.0, 0.6, 1.0, 1.6, 2.6, 4.2, 7.0]  # 0 表示不卷积（delta 分量）
    basis = []
    for sig in sigmas:
        if sig <= 0:
            basis.append(ref.copy())
        else:
            basis.append(ndimage.gaussian_filter(ref, float(sig), mode="nearest").astype(np.float32))
    # 训练像素：未饱和、有效、避开星系核/孔洞的 Gaia 星点。
    # 每颗星做星戳局部背景扣除（science 与每个核基底各自减边界中值），
    # 只用星点显著像素拟合，避免星系/背景大尺度项把核系数压成 delta 分量。
    good_fit = ~np.asarray(fit_mask if fit_mask is not None else filled_mask, dtype=bool)
    noise_sci = float(_robust_std_mask(sci, filled_mask))
    noise_floor = max(noise_sci, 1e-6)
    A_rows = []
    target_rows = []
    r = 10
    used = 0
    # 用科学帧自身的中等亮度未饱和峰（8σ–250σ）作为 PSF 拟合星，
    # 避免只靠 Gaia 星表位置在色差/混合星场里拟合不稳。
    try:
        peaks_sci = detect_peaks_v13(
            np.asarray(sci, dtype=float), max_peaks=6000, thresh_sigma=7.0,
            mask=(fit_mask if fit_mask is None else ~good_fit),
        )
    except Exception:
        peaks_sci = np.zeros((0, 2), dtype=float)
    train_candidates = []
    for px, py in np.asarray(peaks_sci, dtype=float).reshape(-1, 2):
        xi0, yi0 = int(round(float(px))), int(round(float(py)))
        if xi0 < r + 2 or yi0 < r + 2 or xi0 >= w - r - 2 or yi0 >= h - r - 2:
            continue
        pv = float(np.max(sci[yi0 - 2: yi0 + 3, xi0 - 2: xi0 + 3]))
        if pv < 8.0 * noise_floor or pv > 250.0 * noise_floor:
            continue
        if galaxy_alpha is not None and float(np.max(galaxy_alpha[yi0-r:yi0+r+1, xi0-r:xi0+r+1])) > 0.15:
            continue
        train_candidates.append((float(px), float(py)))
    if len(train_candidates) < 12 and star_list:
        train_candidates = [(float(it[0]), float(it[1])) for it in star_list]
    for item in train_candidates:
        sx, sy = float(item[0]), float(item[1])
        xi, yi = int(round(sx)), int(round(sy))
        if xi < r + 2 or yi < r + 2 or xi >= w - r - 2 or yi >= h - r - 2:
            continue
        sub_good = good_fit[yi-r:yi+r+1, xi-r:xi+r+1]
        if int(sub_good.sum()) < 0.7 * (2*r+1)**2:
            continue
        sl = (slice(yi-r, yi+r+1), slice(xi-r, xi+r+1))
        sst = np.asarray(sci[sl], dtype=np.float64)
        if not np.all(np.isfinite(sst)):
            continue
        border = np.concatenate([sst[0, :], sst[-1, :], sst[:, 0], sst[:, -1]])
        med_s = float(np.median(border))
        target = sst - med_s
        cols = []
        ok = True
        for b in basis:
            bst = np.asarray(b[sl], dtype=np.float64)
            if not np.all(np.isfinite(bst)):
                ok = False
                break
            bb = np.concatenate([bst[0, :], bst[-1, :], bst[:, 0], bst[:, -1]])
            cols.append(bst - float(np.median(bb)))
        if not ok:
            continue
        # 只保留星点显著像素（>1.5σ 背景噪声，or 任一基底强响应）
        bright = (np.abs(target) > 1.5 * noise_floor) | sub_good
        # 更严格：目标或模板显著（避免纯背景噪声像素数压过星点）
        bright = np.abs(target) > 1.5 * noise_floor
        if int(bright.sum()) < 20:
            continue
        A_rows.append(np.stack([c[bright] for c in cols], axis=1))
        target_rows.append(target[bright])
        used += 1
        if used >= max_stars:
            break
    if len(A_rows) < 8:
        return None, None, {"applied": False, "reason": f"training stars too few ({len(A_rows)})"}
    A = np.concatenate(A_rows, axis=0)
    target = np.concatenate(target_rows, axis=0)
    try:
        coef, _ = nnls(A, target)
    except Exception as e:
        return None, None, {"applied": False, "reason": f"nnls failed: {type(e).__name__}: {e}"}
    for _ in range(2):
        res = target - A @ coef
        med = float(np.median(res))
        mad = 1.4826 * float(np.median(np.abs(res - med)))
        keep = np.abs(res - med) <= 3.0 * max(mad, 1e-6)
        if int(keep.sum()) < max(50, A.shape[1] * 5):
            break
        try:
            coef, _ = nnls(A[keep], target[keep])
        except Exception:
            break
    if not np.isfinite(coef).all() or float(coef.sum()) <= 0:
        return None, None, {"applied": False, "reason": "invalid kernel coefficients"}
    # 若 NNLS 只选 delta（核卷积退化），回退到按实测 PSF 宽度的解析高斯匹配：
    # sigma_match = sqrt(sigma_s^2 - sigma_r^2)，整体流量缩放用 flux_ratio。
    analytic_fallback = False
    if float(np.sum(coef[1:])) < 0.01 * max(float(np.sum(coef)), 1e-9):
        if sigma_r > 0 and flux_ratio is not None and sigma_s > sigma_r:
            sig_match = math.sqrt(max(sigma_s ** 2 - sigma_r ** 2, 0.05 ** 2))
            matched = (float(flux_ratio) * ndimage.gaussian_filter(
                ref, float(sig_match), mode="nearest")).astype(np.float32)
            analytic_fallback = True
            coef_for_diag = [float(flux_ratio)] + [0.0] * (len(coef) - 1)
            kernel_flux_sum = float(flux_ratio)
    if not analytic_fallback:
        matched = np.zeros((h, w), dtype=np.float32)
        for c, b in zip(coef, basis):
            if c != 0:
                matched += np.float32(c) * b
        coef_for_diag = [float(x) for x in coef]
        kernel_flux_sum = float(coef.sum())
    del basis
    residual = sci - matched
    D = np.where(np.asarray(filled_mask, dtype=bool), 0.0, residual).astype(np.float32)
    if galaxy_alpha is not None:
        D *= (1.0 - np.clip(galaxy_alpha, 0.0, 1.0)).astype(np.float32)
    D[np.asarray(stat_mask, dtype=bool)] = 0.0
    M = ndimage.gaussian_filter(D, float(sigma_s), mode="nearest").astype(np.float32)
    vm = ~np.asarray(valid_mask, dtype=bool)
    if int(vm.sum()) < 1000:
        vm = np.ones((h, w), dtype=bool)
    vals_all = M[vm & np.isfinite(M)]
    med_m = float(np.median(vals_all))
    mad_m = 1.4826 * float(np.median(np.abs(vals_all - med_m)))
    if not np.isfinite(mad_m) or mad_m <= 0:
        return None, None, {"applied": False, "reason": "invalid matched-filter noise"}
    S_match = (M - med_m) / mad_m
    S_match = np.where(np.asarray(stat_mask, dtype=bool), 0.0, S_match).astype(np.float32)
    sv = S_match[vm & np.isfinite(S_match)]
    noise_sci = _robust_std_mask(sci, filled_mask)
    diag = {
        "applied": True,
        "n_training_stars": int(used),
        "n_training_pixels": int(A.shape[0]),
        "training_source": "science_peaks",
        "kernel_sigmas": [float(x) for x in sigmas],
        "kernel_coef": coef_for_diag,
        "kernel_flux_sum": float(kernel_flux_sum),
        "analytic_fallback": bool(analytic_fallback),
        "noise_science": float(noise_sci),
        "matched_filter_mad": float(mad_m),
        "s_p001": float(np.percentile(sv, 0.1)) if sv.size else 0.0,
        "s_p50": float(np.percentile(sv, 50.0)) if sv.size else 0.0,
        "s_p999": float(np.percentile(sv, 99.9)) if sv.size else 0.0,
        "s_abs_gt5_frac": float(np.mean(np.abs(sv) > 5.0)) if sv.size else 0.0,
    }
    return S_match, D, diag


def process_file(path, job, session=None, cache=None):
    session = session or requests.Session()
    notes = []
    data_raw, wcs, header, load_notes, sat_raw = load_science_frame(path, job)
    notes.extend(load_notes)
    h0, w0 = data_raw.shape
    factor = max(1, int(math.ceil(max(h0, w0) / MAX_DIM)))
    if factor > 1:
        data = downsample_image(data_raw, factor)
        wcs = scale_wcs_for_factor(wcs, factor)
        notes.append(f"原图 {w0}x{h0}，按 {factor}x{factor} 块平均降采样到 {data.shape[1]}x{data.shape[0]}")
    else:
        data = np.asarray(data_raw, dtype=float)
    h, w = data.shape
    sat_work = build_work_sat_mask(sat_raw, factor, (h, w))
    sci_invalid = (~np.isfinite(data)) | sat_work
    sat_frac = float(sci_invalid.mean())
    band = pick_band_v13(job.get("band"), header)
    log(
        f"image {w}x{h}, band={band}, factor={factor}, "
        f"saturation/nonfinite mask={sat_frac * 100:.3f}%"
    )

    tpl_info = {}
    hole_frac = 0.0
    ref_bg = None
    ref_mask_src = None
    dx = dy = 0.0
    votes = sub_n = 0
    pair_notes = []

    if band == "L":
        pair = None
        try:
            pair = fetch_l_survey_pairs(wcs, w, h, session)
        except Exception as e:
            pair_notes.append(f"L 双带模板路径失败：{str(e)[:140]}")
            log(f"template L pair failed: {e}; falling back to single-band cascade")
        if pair is not None:
            cleaned = []
            hole_union = np.zeros((h, w), dtype=bool)
            for b in pair["bands"]:
                filled, holes = repair_template_holes(b["data"])
                bgsub, bgsurf, bginfo = subtract_background_v13(filled)
                cleaned.append({
                    "band": b["band"], "hips": b["hips"], "label": b["label"],
                    "bgsub": bgsub, "holes": holes, "bg_info": bginfo,
                })
                hole_union |= holes
            align_idx = next(
                (i for i, bb in enumerate(cleaned) if bb["band"] in ("r", "red")), 0
            )
            ref_align = cleaned[align_idx]["bgsub"]
            mask_align = cleaned[align_idx]["holes"]
            dx, dy, votes, sub_n = refine_shift_subpixel(
                data, ref_align, mask_sci=sci_invalid, mask_ref=mask_align
            )
            for bb in cleaned:
                shifted, smask = shift_ref_and_mask(bb["bgsub"], bb["holes"], dx, dy)
                bb["shifted"] = shifted
                bb["shifted_mask"] = smask
            weights, winfo = _fit_composite_weights(
                data,
                [bb["shifted"] for bb in cleaned],
                sci_invalid,
                [bb["shifted_mask"] for bb in cleaned],
            )
            if weights is None:
                pair_notes.append(f"L g+r 合成失败（{winfo.get('reason', '未知')}），回退单带")
                log(f"L composite fit failed: {winfo}; falling back to single-band")
                pair = None
            else:
                # 注意 PS1 不同带 HiPS 流量标度差异可达数个量级，归一化权重
                # 可能很小（如 g≈8e-5）但乘以原图后贡献有效；不能用 >1e-4 截断。
                active = [
                    i for i, ww in enumerate(weights) if ww > 1e-12
                ]
                if not active:
                    active = [int(np.argmax(weights))]
                wnorm = weights[active] / max(float(weights[active].sum()), 1e-12)
                weights = np.zeros_like(weights)
                weights[active] = wnorm
                ref_bg = np.zeros((h, w), dtype=float)
                ref_mask_src = np.zeros((h, w), dtype=bool)
                for i, ww in enumerate(weights):
                    if ww <= 0:
                        continue
                    ref_bg += ww * cleaned[i]["shifted"]
                    ref_mask_src |= cleaned[i]["shifted_mask"]
                ref_bg, _ref_bgsurf, ref_bginfo = subtract_background_v13(
                    ref_bg, invalid=ref_mask_src
                )
                active_names = [cleaned[i]["band"] for i in active]
                if len(active_names) == 1:
                    tpl_label = f"{pair['survey']} {active_names[0]}"
                else:
                    tpl_label = f"{pair['survey']} {'+'.join(active_names)} synthetic L"
                tpl_band_str = "+".join(active_names)
                tpl_info = {
                    "survey": pair["survey"],
                    "label": tpl_label,
                    "band": tpl_band_str,
                    "hips": ", ".join(cleaned[i]["hips"] for i in active),
                    "source_band": "L",
                    "fallback_center": bool(pair.get("fallback_center")),
                    "exact_wcs": bool(pair.get("exact", False)),
                    "synthetic": True,
                    "bands": active_names,
                    "weights": {cleaned[i]["band"]: round(float(weights[i]), 4) for i in active},
                    "composite_fit": winfo,
                    "bg_info": ref_bginfo,
                    "attempts": pair.get("attempts") or [],
                }
                hole_frac = float(hole_union.mean())
                log(
                    f"template L composite: {tpl_label}, weights="
                    + ", ".join(f"{k}:{v:.3f}" for k, v in tpl_info["weights"].items())
                    + f", fit={winfo}"
                )
                notes.append(
                    f"FILTER=L：使用 {tpl_label} 模板（权重 "
                    + ", ".join(f"{k}={v:.2f}" for k, v in tpl_info["weights"].items())
                    + "），用多带合成近似无滤镜波段以减弱颜色项残差"
                )
        if ref_bg is None:
            # 回退单带 cascade（优先 r）
            raw, info = fetch_template(wcs, w, h, "r", session)
            tpl_label = info["label"]
            filled, holes = repair_template_holes(raw)
            bgsub, _tpl_bgsurf, tpl_bginfo = subtract_background_v13(filled)
            # 注意：info 来自 r 模板；若科学帧为 L，单带仍有颜色项残差
            dx, dy, votes, sub_n = refine_shift_subpixel(
                data, bgsub, mask_sci=sci_invalid, mask_ref=holes
            )
            ref_bg, ref_mask_src = shift_ref_and_mask(bgsub, holes, dx, dy)
            ref_bg, _ref_bgsurf, ref_bginfo = subtract_background_v13(
                ref_bg, invalid=ref_mask_src
            )
            tpl_info = dict(info)
            tpl_info.update({
                "label": tpl_label,
                "band": info.get("band") or "r",
                "source_band": "L",
                "synthetic": False,
                "bands": [info.get("band") or "r"],
                "weights": None,
                "bg_info": ref_bginfo,
            })
            hole_frac = float(holes.mean())
            notes.append(
                f"FILTER=L 但仅取得 {tpl_label} 单带模板：无滤镜宽带与单带滤光片的颜色项残差无法完全消除"
            )
    else:
        raw, info = fetch_template(wcs, w, h, band, session)
        tpl_label = info["label"]
        filled, holes = repair_template_holes(raw)
        bgsub, _tpl_bgsurf, tpl_bginfo = subtract_background_v13(filled)
        dx, dy, votes, sub_n = refine_shift_subpixel(
            data, bgsub, mask_sci=sci_invalid, mask_ref=holes
        )
        ref_bg, ref_mask_src = shift_ref_and_mask(bgsub, holes, dx, dy)
        ref_bg, _ref_bgsurf, ref_bginfo = subtract_background_v13(
            ref_bg, invalid=ref_mask_src
        )
        tpl_info = dict(info)
        tpl_info.update({
            "label": tpl_label,
            "band": info.get("band") or band,
            "source_band": band,
            "synthetic": False,
            "bands": [info.get("band") or band],
            "weights": None,
            "bg_info": ref_bginfo,
        })
        hole_frac = float(holes.mean())

    if tpl_info.get("attempts"):
        notes.append(
            "模板级联跳过：" + "；".join(a.split(":")[0] for a in tpl_info["attempts"][-3:])
        )
    if tpl_info.get("fallback_center"):
        notes.append(f"{tpl_label} 模板使用中心/视场后备接口（可能与科学帧存在旋转差异）")
    if ref_mask_src is None:
        ref_mask_src = np.zeros((h, w), dtype=bool)
    notes.append(f"历史模板：{tpl_label}")
    log(
        f"template selected: {tpl_label}; shift dx={dx:.3f} dy={dy:.3f} "
        f"(votes={votes}, subpixel_centroids={sub_n}); holes={hole_frac * 100:.3f}%"
    )

    center_ra, center_dec = wcs_center(wcs, w, h)
    radius_deg = cone_radius_deg(wcs, w, h, center_ra, center_dec)
    log(f"Gaia cone search radius={radius_deg:.4f} deg (DR4/DR3 with cache)")
    gaia_all, gaia_release = fetch_gaia_stars(center_ra, center_dec, radius_deg, session, cache=cache)
    log(f"Gaia {gaia_release} stars returned: {len(gaia_all)}")
    gaia_pt_sources, gaia_offsets = refine_gaia_point_sources(
        data, wcs, gaia_all, h, w, mag_lo=13.5, mag_hi=16.5, max_n=240
    )
    off_txt = ""
    if gaia_offsets:
        off_txt = f", median refinement={float(np.median(gaia_offsets)):.2f}px"
    log(f"Gaia point sources for PSF/photometry: {len(gaia_pt_sources)}{off_txt}")

    # 局部畸变校正：全局平移+亚像素后，用亮星拟合 2/3 阶平滑位移场并重采样模板
    ref_bg, ref_mask_src, distort_info = correct_reference_distortion(
        data, ref_bg, ref_mask_src, gaia_pt_sources
    )
    if distort_info.get("applied"):
        log(
            f"distortion alignment applied: order={distort_info['order']} "
            f"pairs={distort_info['pairs_used']}/{distort_info['pairs_total']} "
            f"rms {distort_info['before_rms_px']:.3f}->{distort_info['after_rms_px']:.3f} px "
            f"(median {distort_info['before_median_px']:.3f}->{distort_info['after_median_px']:.3f} px)"
        )
        notes.append(
            f"局部对齐：{distort_info['order']} 阶多项式畸变校正，"
            f"{distort_info['pairs_used']} 星，残差 RMS "
            f"{distort_info['before_rms_px']:.2f}→{distort_info['after_rms_px']:.2f} px"
        )
    else:
        log(f"distortion alignment skipped: {distort_info}")

    # 先测粗略 PSF，用于星点孔径
    # 文献做法：PSF 用未饱和、干净星点测，不能拿 Gaia 亮星硬拟合
    # （模板亮星核心常饱和/展宽，会把模板 PSF 拉大）。Gaia 位置仅用于测光/平场。
    sigma_s_rough, _ = estimate_psf_sigma_single(data, sci_invalid)
    sigma_r_rough, _ = estimate_psf_sigma_single(ref_bg, ref_mask_src)
    flat_map, flat_info = fit_photometric_flat_v13(
        data, ref_bg, sci_invalid, ref_mask_src, sigma_s_rough, sigma_r_rough,
        star_list=gaia_pt_sources,
    )
    if flat_info.get("applied"):
        sci_flat = data / flat_map
        notes.append(
            f"乘性平场：用 {flat_info.get('n_stars')} 颗匹配星流量比拟合二次曲面，"
            f"响应范围 {flat_info.get('range_min', 1.0):.3f}–{flat_info.get('range_max', 1.0):.3f}"
        )
        log(
            f"photometric flat applied: stars={flat_info.get('n_stars')} "
            f"range={flat_info.get('range_min'):.3f}-{flat_info.get('range_max'):.3f} "
            f"log_scatter={flat_info.get('log_scatter'):.4f}"
        )
    else:
        sci_flat = data.copy()
        notes.append(f"未应用星点乘性平场：{flat_info.get('reason', '未知')}")
        log(f"photometric flat skipped: {flat_info}")

    sci_bg, _sci_sky_surf, sci_bg_info = subtract_background_v13(sci_flat, sci_invalid)
    sci_bg[~np.isfinite(sci_bg)] = 0.0
    log(
        f"science low-order sky subtracted: blocks_used={sci_bg_info.get('blocks_used')}, "
        f"rms={sci_bg_info.get('rms'):.3g}"
    )

    # 平场/去背景后再做一次亚像素微调（残留位移通常很小）
    dx2, dy2, votes2, sub2 = refine_shift_subpixel(
        sci_bg, ref_bg, mask_sci=sci_invalid, mask_ref=ref_mask_src
    )
    if votes2 >= 3 and (abs(dx2) > 0.05 or abs(dy2) > 0.05):
        ref_bg, ref_mask_src = shift_ref_and_mask(ref_bg, ref_mask_src, dx2, dy2)
        dx += dx2
        dy += dy2
        votes = max(votes, votes2)
        sub_n = max(sub_n, sub2)
        log(f"secondary subpixel shift dx2={dx2:.3f} dy2={dy2:.3f} (votes={votes2}); total dx={dx:.3f} dy={dy:.3f}")
    else:
        dx2 = dy2 = 0.0
    ref_bg, _ref_bgsurf2, _ref_bginfo2 = subtract_background_v13(
        ref_bg, invalid=ref_mask_src
    )

    psf_info = estimate_matched_psf_v13(
        sci_bg, ref_bg, sci_invalid, ref_mask_src, star_list=None
    )
    sigma_s = float(psf_info["sigma_s"])
    sigma_r = float(psf_info["sigma_r"])
    log(
        f"PSF sigma: science={sigma_s:.3f}px template={sigma_r:.3f}px "
        f"(method={psf_info.get('method')}, paired={psf_info.get('paired')}, "
        f"stars={psf_info.get('pairs_used')}/{psf_info.get('pairs_fitted')}, "
        f"mad_s={psf_info.get('mad_s', 0):.3f}, mad_r={psf_info.get('mad_r', 0):.3f})"
    )

    flux_ratio, ratio_info = estimate_flux_ratio_v13(
        sci_bg, ref_bg, sci_invalid, ref_mask_src, sigma_s, sigma_r,
        star_list=gaia_pt_sources,
    )
    log(
        f"flux ratio science/template = {flux_ratio:.5g} "
        f"(used={ratio_info.get('n_used')}/{ratio_info.get('n_pairs')}, "
        f"mad_frac={ratio_info.get('ratio_mad_frac', 0):.3f}, quads={ratio_info.get('quadrants')})"
    )

    bright_mask = build_gaia_bright_mask(
        wcs, gaia_all, h, w, mag_limit=17.0, radius_px=14.0, variable_radius=True
    )
    galaxy_mask, galaxy_alpha, galaxy_mask_info = build_galaxy_core_mask(
        sci_bg, star_mask=bright_mask, sigma_px=16.0, peak_frac=0.30, noise_k=6.0,
        feather_frac=0.55,
    )
    if not galaxy_mask_info.get("applied"):
        galaxy_mask = np.zeros((h, w), dtype=bool)
        galaxy_alpha = np.zeros((h, w), dtype=float)
    fill_mask = (
        np.asarray(sci_invalid, dtype=bool)
        | np.asarray(ref_mask_src, dtype=bool)
        | bright_mask
    )
    # ZOGY 统计/置零的核心掩膜；候选排除用包含羽化过渡带的更宽掩膜
    zogy_mask = fill_mask | galaxy_mask
    comb_mask = zogy_mask | (galaxy_alpha > 0.05)
    log(
        f"bright-star mask: {float(bright_mask.mean()) * 100:.3f}% "
        f"(Gaia G<=17.0, variable r=6-26px); galaxy-core mask: "
        f"{float(galaxy_mask.mean()) * 100:.3f}% core, "
        f"{float((galaxy_alpha > 0.05).mean()) * 100:.3f}% with feather "
        f"(applied={galaxy_mask_info.get('applied')}); "
        f"combined mask={float(comb_mask.mean()) * 100:.3f}%"
    )
    if galaxy_mask_info.get("applied"):
        notes.append(
            f"星系核掩膜：大尺度平滑面亮度阈值 + 55% 宽度羽化，"
            f"核心占视场 {float(galaxy_mask.mean()) * 100:.2f}%"
        )
    # 经验 PSF：若星点足够则用经验 PSF，否则退回解析高斯
    psf_new_emp, emp_s_info = build_empirical_psf(
        sci_bg, sci_invalid, star_list=gaia_pt_sources
    )
    psf_ref_emp, emp_r_info = build_empirical_psf(
        ref_bg, ref_mask_src, star_list=gaia_pt_sources
    )
    use_emp = psf_new_emp is not None and psf_ref_emp is not None
    if use_emp:
        log(
            f"empirical PSF built: science stars={emp_s_info.get('n_stars')} "
            f"template stars={emp_r_info.get('n_stars')} stamp={emp_s_info.get('stamp')}"
        )
    else:
        log(
            f"empirical PSF unavailable (science={emp_s_info}, template={emp_r_info}); "
            "using Gaussian PSF"
        )
    sci_use = fill_science_mask_with_template(sci_bg, ref_bg, fill_mask, flux_ratio)
    # 星系核按羽化权重 alpha 与缩放模板混合：alpha=1 完全置零残差，
    # 过渡带平滑衰减，避免差分图出现生硬圆盘切边。
    if galaxy_alpha is not None and float(np.max(galaxy_alpha)) > 0.0:
        aa = np.clip(np.asarray(galaxy_alpha, dtype=float), 0.0, 1.0)
        blend_tpl = float(flux_ratio) * np.asarray(ref_bg, dtype=float)
        sci_use = (1.0 - aa) * sci_use + aa * blend_tpl
    # S_corr 的源噪声系数：science 用 header gain 估算 ADU 方差系数；
    # template HiPS 更深，按 flux_ratio 缩放等效增益；配准误差取对齐残差 RMS。
    # 先读 EGAIN（e-/ADU，ZWO 头里的 GAIN=100 是增益档位不是 e-/ADU）。
    # 原图若按 factor×factor 块平均降采样，单输出像素方差再除 factor^2。
    egain = header.get("EGAIN", header.get("E-GAIN", None))
    try:
        egain = float(egain) if egain is not None else None
    except Exception:
        egain = None
    if egain is not None and np.isfinite(egain) and egain > 1e-4:
        alpha_new = 1.0 / (egain * (factor ** 2))
        alpha_kind = "EGAIN"
    else:
        try:
            gain_adu = float(header.get("GAIN", 1.0) or 1.0)
        except Exception:
            gain_adu = 1.0
        if not np.isfinite(gain_adu) or gain_adu <= 0.1:
            gain_adu = 1.0
        alpha_new = 1.0 / (gain_adu * (factor ** 2))
        alpha_kind = "GAIN"
    alpha_ref = alpha_new / max(float(flux_ratio), 1.0)
    astrom_sigma = max(
        0.08,
        float(distort_info.get("after_rms_px", 0.10)) if isinstance(distort_info, dict) else 0.10,
    )
    log(
        f"S_corr source noise: alpha_new={alpha_new:.4g} ADU^2/ADU "
        f"({alpha_kind}, factor={factor}), alpha_ref={alpha_ref:.4g}, "
        f"astrom_sigma_px={astrom_sigma:.3f}"
    )
    D, S_sigma, zdiag = zogy_difference_v13(
        sci_use, ref_bg, sigma_s, sigma_r, flux_ratio, mask=zogy_mask,
        psf_new=psf_new_emp if use_emp else None,
        psf_ref=psf_ref_emp if use_emp else None,
        alpha_new=alpha_new, alpha_ref=alpha_ref,
        astrometric_sigma_px=astrom_sigma, use_s_corr=True,
    )
    zdiag["psf_model"] = "empirical" if use_emp else "gaussian"
    zdiag["masked_fraction"] = round(float(comb_mask.mean()), 5)
    log(
        f"ZOGY done: S_corr percentiles p0.1={zdiag['s_p001']:.1f} p99.9={zdiag['s_p999']:.1f} "
        f"|S_corr|>5 frac={zdiag['s_abs_gt5_frac'] * 100:.3f}% "
        f"(raw S |S|>5={zdiag.get('s_raw_abs_gt5_frac', 0) * 100:.3f}%) "
        f"D_std={zdiag['d_std']:.3g} s_corr={zdiag.get('s_corr')}"
    )
    # 对照：PSF 匹配相减（Alard-Lupton/HOTPANTS 风格核卷积）
    try:
        fit_bad = (
            np.asarray(sci_invalid, dtype=bool)
            | np.asarray(ref_mask_src, dtype=bool)
            | np.asarray(galaxy_mask, dtype=bool)
        )
        S_pm, D_pm, pm_diag = psf_match_subtract_v14(
            sci_bg, ref_bg, sigma_s, fill_mask, zogy_mask, comb_mask,
            gaia_pt_sources, galaxy_alpha=galaxy_alpha, fit_mask=fit_bad,
            sigma_r=sigma_r, flux_ratio=flux_ratio,
        )
    except Exception as e:
        S_pm = None
        pm_diag = {"applied": False, "reason": f"{type(e).__name__}: {str(e)[:160]}"}
    if pm_diag.get("applied"):
        log(
            f"PSF-match subtraction: p0.1={pm_diag['s_p001']:.1f} p99.9={pm_diag['s_p999']:.1f} "
            f"|S|>5 frac={pm_diag['s_abs_gt5_frac'] * 100:.3f}% "
            f"kernel_flux_sum={pm_diag['kernel_flux_sum']:.2f} "
            f"stars={pm_diag['n_training_stars']} mode="
            f"{'analytic_gaussian' if pm_diag.get('analytic_fallback') else 'nnls_kernel'} "
            f"coef={[round(x, 3) for x in pm_diag['kernel_coef']]}"
        )
    else:
        log(f"PSF-match subtraction unavailable: {pm_diag}")

    gaia_draw = sorted(gaia_all, key=lambda s: (0 if s.get("variable") else 1, s["mag"]))[:280]
    gaia_var_count = sum(1 for s in gaia_all if s.get("variable"))
    gaia_var_drawn = sum(1 for s in gaia_draw if s.get("variable"))
    candidates = find_candidates_v13(
        S_sigma, wcs, gaia_all, exclude_mask=comb_mask, max_out=10
    )
    log(f"ZOGY candidates >5 sigma: {len(candidates)}, variables: {gaia_var_count}")

    scale_arcsec = math.sqrt(abs(float(np.linalg.det(wcs.pixel_scale_matrix)))) * 3600.0
    filename = job.get("filename") or Path(path).name
    tpl_band_str = tpl_info.get("band") or band
    meta = {
        "pipeline": "cascn-online-verify/1.3",
        "processed_at": datetime.now(timezone.utc).isoformat(),
        "filename": filename,
        "band": band,
        "raw_filter": str(header.get("FILTER", "")).strip(),
        "shape": [int(h), int(w)],
        "downsample_factor": int(factor),
        "pixel_scale_arcsec": round(scale_arcsec, 4),
        "center": {"ra": round(center_ra, 6), "dec": round(center_dec, 6)},
        "fwhm": {
            "science_px": round(sigma_s, 3),
            "template_px": round(sigma_r, 3),
            "science_arcsec": round(sigma_s * 2.3548 * scale_arcsec, 3),
            "template_arcsec": round(sigma_r * 2.3548 * scale_arcsec, 3),
        },
        "shift": {
            "dx": round(dx, 3), "dy": round(dy, 3),
            "votes": int(votes), "subpixel_centroids": int(sub_n),
            "distortion": distort_info,
        },
        "flux_ratio": float(flux_ratio),
        "template": {
            "survey": tpl_info.get("survey") or "",
            "label": tpl_label,
            "band": tpl_band_str,
            "hips": tpl_info.get("hips") or "",
            "source_band": tpl_info.get("source_band") or band,
            "synthetic": bool(tpl_info.get("synthetic")),
            "bands": tpl_info.get("bands") or [],
            "weights": tpl_info.get("weights"),
            "fallback_center": bool(tpl_info.get("fallback_center")),
            "exact_wcs": bool(tpl_info.get("exact_wcs", not tpl_info.get("fallback_center"))),
        },
        "preprocessing": {
            "flat": flat_info,
            "science_sky_background": sci_bg_info,
            "template_hole_fraction": round(hole_frac, 5),
            "saturation_masked_fraction": round(sat_frac, 5),
            "bright_star_masked_fraction": round(float(bright_mask.mean()), 5),
            "galaxy_core_masked_fraction": round(float(galaxy_mask.mean()), 5),
            "galaxy_core_feather_fraction": round(float((galaxy_alpha > 0.05).mean()), 5),
            "galaxy_core_mask": galaxy_mask_info,
            "gaia_photometry_stars": len(gaia_pt_sources),
            "psf": psf_info,
            "empirical_psf": {
                "used": bool(use_emp),
                "science": emp_s_info,
                "template": emp_r_info,
            },
            "flux_ratio": ratio_info,
            "zogy": zdiag,
            "psf_match": pm_diag,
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
        "TMPLBAND": tpl_band_str,
        "SURVEY": tpl_info.get("survey") or "",
        "HIPS": tpl_info.get("hips") or "",
        "SYNTHL": 1 if tpl_info.get("synthetic") else 0,
        "FLUXRAT": float(flux_ratio),
        "PSFSIGS": round(float(sigma_s), 4),
        "PSFSIGR": round(float(sigma_r), 4),
        "ALIGNDX": round(float(dx), 4),
        "ALIGNDY": round(float(dy), 4),
        "FLATMIN": round(float(flat_info.get("range_min", 1.0)), 4),
        "FLATMAX": round(float(flat_info.get("range_max", 1.0)), 4),
        "SATFRAC": round(float(sat_frac), 5),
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
    parser.add_argument(
        "--source-file",
        help="pre-downloaded original file path for cloud mode (skips B2 download)",
    )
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
            if args.source_file:
                import shutil
                shutil.copyfile(args.source_file, local_path)
                log(f"using pre-downloaded source file: {args.source_file}")
            else:
                download_job_file(job, str(local_path))
            session = requests.Session()
            cache = {"worker_url": worker, "secret": args.secret}
            png_bytes, meta, products = process_file(
                str(local_path), job, session=session, cache=cache
            )
            meta = trim_meta(meta)
            out_dir = workdir / "out"
            out_dir.mkdir(parents=True, exist_ok=True)
            (out_dir / "triplet.png").write_bytes(png_bytes)
            (out_dir / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
            for kind, blob in products.items():
                (out_dir / f"{kind}.fits").write_bytes(blob)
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
    cache = (
        {"worker_url": args.worker_url.rstrip("/"), "secret": args.secret}
        if args.secret
        else None
    )
    png_bytes, meta, products = process_file(
        args.input, job, session=session, cache=cache
    )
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