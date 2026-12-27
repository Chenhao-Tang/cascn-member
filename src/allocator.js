/* ============================================================
 * CASCN 巡天目标分配器算法内核（v2.7.3 移植，纯 JS，无 Android 依赖）
 * 移植自《巡天目标分配器》源码 v2.7.3：
 *   - Astro：太阳/月亮低精度位置、恒星时、赤道→地平、角距
 *   - Device：焦距/视场/像素尺度/极限星等/核区面亮度/推荐曝光
 *   - Scorer：可见性筛选、基础评分、设备感知评分、视场内聚类
 * 目标库：208,050 个近邻星系（targets.db 紧凑二进制，按列存储）
 * ============================================================ */

export const CATALOG_VERSION = "v2.7.3";
export const CATALOG_URL = "/data/catalog-v273.bin.gz";

const DEG = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function norm360(d) {
  d %= 360;
  return d < 0 ? d + 360 : d;
}
function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/* ---------- 天文计算（Astro.java 对应） ---------- */

export function julianDay(y, mo, d, utcHours = 0) {
  if (mo <= 2) {
    y -= 1;
    mo += 12;
  }
  const A = Math.floor(y / 100);
  const B = 2 - A + Math.floor(A / 4);
  return (
    Math.floor(365.25 * (y + 4716)) +
    Math.floor(30.6001 * (mo + 1)) +
    d +
    B -
    1524.5 +
    utcHours / 24
  );
}

/** 从 JS Date（UTC 时刻）求儒略日 */
export function julianDayFromDate(date) {
  return julianDay(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate(),
    date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600
  );
}

export function gmstDeg(jd) {
  const T = (jd - 2451545.0) / 36525.0;
  const gmst =
    280.46061837 +
    360.98564736629 * (jd - 2451545.0) +
    0.000387933 * T * T -
    (T * T * T) / 38710000.0;
  return norm360(gmst);
}

export function localSiderealDeg(jd, lonDeg) {
  return norm360(gmstDeg(jd) + lonDeg);
}

/** 太阳低精度位置（Astronomical Almanac 简化）→ [raDeg, decDeg] */
export function sunPosition(jd) {
  const n = jd - 2451545.0;
  const L = norm360(280.46 + 0.9856474 * n);
  const g = norm360(357.528 + 0.9856003 * n);
  const lam = L + 1.915 * Math.sin(g * DEG) + 0.02 * Math.sin(2 * g * DEG);
  const eps = 23.439 - 0.0000004 * n;
  const e = eps * DEG;
  const l = lam * DEG;
  const ra = Math.atan2(Math.cos(e) * Math.sin(l), Math.cos(l));
  const dec = Math.asin(Math.sin(e) * Math.sin(l));
  return [norm360(ra * RAD2DEG), dec * RAD2DEG];
}

/** 月亮低精度位置（Meeus 简化，精度约 0.3°）→ [raDeg, decDeg] */
export function moonPosition(jd) {
  const n = jd - 2451545.0;
  const T = n / 36525.0;
  const Lp = norm360(218.316 + 13.176396 * n);
  const M = norm360(134.963 + 13.064993 * n);
  const F = norm360(93.272 + 13.22935 * n);
  const D = norm360(297.85 + 12.190749 * n);
  const lam =
    Lp +
    6.289 * Math.sin(M * DEG) +
    1.274 * Math.sin((2 * D - M) * DEG) +
    0.658 * Math.sin(2 * D * DEG) +
    0.214 * Math.sin(2 * M * DEG) -
    0.186 * Math.sin(M * DEG) * Math.cos(2 * F * DEG);
  const beta =
    5.128 * Math.sin(F * DEG) +
    0.28 * Math.sin((M + F) * DEG) +
    0.277 * Math.sin((M - F) * DEG) +
    0.173 * Math.sin((2 * D - F) * DEG);
  const eps = 23.4393;
  const l = lam * DEG;
  const b = beta * DEG;
  const e = eps * DEG;
  const ra = Math.atan2(
    Math.sin(l) * Math.cos(e) - Math.tan(b) * Math.sin(e),
    Math.cos(l)
  );
  const dec = Math.asin(
    Math.sin(b) * Math.cos(e) + Math.cos(b) * Math.sin(e) * Math.sin(l)
  );
  return [norm360(ra * RAD2DEG), dec * RAD2DEG];
}

/** 赤道→地平，输入 ra/dec/lat/lst（度），返回 {alt, az} */
export function raDecToAltAz(raDeg, decDeg, latDeg, lstDeg) {
  const ha = norm360(lstDeg - raDeg) * DEG;
  const lat = latDeg * DEG;
  const dec = decDeg * DEG;
  const sinAlt =
    Math.sin(lat) * Math.sin(dec) +
    Math.cos(lat) * Math.cos(dec) * Math.cos(ha);
  const alt = Math.asin(clamp(sinAlt, -1, 1)) * RAD2DEG;
  const az =
    Math.atan2(
      -Math.sin(ha),
      Math.cos(ha) * Math.sin(lat) - Math.tan(dec) * Math.cos(lat)
    ) * RAD2DEG;
  return { alt, az: norm360(az) };
}

export function angularSeparationDeg(ra1, dec1, ra2, dec2) {
  const p1 = dec1 * DEG;
  const p2 = dec2 * DEG;
  const dl = (ra1 - ra2) * DEG;
  const s = Math.sin(p1) * Math.sin(p2) + Math.cos(p1) * Math.cos(p2) * Math.cos(dl);
  return Math.acos(clamp(s, -1, 1)) * RAD2DEG;
}

export function moonPhase(jd) {
  const D = norm360(297.85 + 12.190749 * (jd - 2451545.0));
  return (1 - Math.cos(D * DEG)) / 2.0;
}

export function raHms(raDeg) {
  let h = norm360(raDeg) / 15.0;
  const hh = Math.floor(h);
  let m = (h - hh) * 60;
  const mm = Math.floor(m);
  const ss = (m - mm) * 60;
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${pad(hh)}h ${pad(mm)}m ${pad(ss.toFixed(1), 4)}s`;
}

export function decDms(decDeg) {
  const sgn = decDeg >= 0 ? "+" : "-";
  const a = Math.abs(decDeg);
  const dd = Math.floor(a);
  let m = (a - dd) * 60;
  const mm = Math.floor(m);
  const ss = (m - mm) * 60;
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${sgn}${pad(dd)}° ${pad(mm)}′ ${pad(ss.toFixed(1), 4)}″`;
}

export function dirName(az) {
  if (az < 45 || az >= 315) return "北";
  if (az < 135) return "东";
  if (az < 225) return "南";
  return "西";
}

/* ---------- 设备模型（Device.java 对应） ---------- */

const F0 = 3950.0;
const SNRLIM = 5.0;
const REF_EXPOSURE_MIN = 10.0;
const MAX_EXPOSURE_SEC = 1800.0;
const MIN_EXPOSURE_SEC = 15.0;
const SKY_MAG = [21.7, 21.4, 21.0, 20.5, 19.9, 19.1, 18.0, 16.5, 15.0];

export function makeDevice(input) {
  const apertureMm = Number(input.aperture_mm);
  const fRatio = Number(input.f_ratio);
  const sensorWmm = Number(input.sensor_w_mm);
  const sensorHmm = Number(input.sensor_h_mm);
  const pixelUm = Number(input.pixel_um);
  const readNoise = Number(input.read_noise);
  const qe = Number(input.qe);
  const bortle = Number(input.bortle);
  const darkCurrent =
    input.dark_current === null || input.dark_current === undefined || input.dark_current === ""
      ? 0.01
      : Number(input.dark_current);
  const totalMin = 10.0;

  const focalLen = apertureMm * fRatio;
  const fovW = 2 * Math.atan(sensorWmm / (2 * focalLen)) * RAD2DEG;
  const fovH = 2 * Math.atan(sensorHmm / (2 * focalLen)) * RAD2DEG;
  const pxScale = (pixelUm / 1000.0) * 206265.0 / focalLen;
  const b = clamp(Math.round(Number.isFinite(bortle) ? bortle : 4), 1, 9);
  const skyMag = SKY_MAG[b - 1];

  const refT = totalMin * 60.0;
  const area = Math.PI * Math.pow(apertureMm / 20.0, 2);
  const S0ref = F0 * area * refT * qe;
  const Bref = S0ref * pxScale * pxScale * Math.pow(10, -0.4 * skyMag);
  const rn2 = readNoise * readNoise;

  function limitingMag(totalMinutes = totalMin) {
    const t = totalMinutes * 60.0;
    const S0 = F0 * area * t * qe;
    const B = S0 * pxScale * pxScale * Math.pow(10, -0.4 * skyMag);
    let lo = 5.0;
    let hi = 26.0;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      const s = S0 * Math.pow(10, -0.4 * mid);
      const snr = s / Math.sqrt(s + B + rn2 + darkCurrent * t);
      if (snr > SNRLIM) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  }

  const limitingMagRef = limitingMag(totalMin);

  function surfaceBrightnessCore(mag, sizeArcmin) {
    const aSec = Math.max(sizeArcmin, 0.5) * 30.0;
    const bSec = aSec * 0.6;
    return Math.min(
      mag + 2.5 * Math.log10(Math.PI * aSec * bSec) - 1.5,
      mag + 6.0
    );
  }

  function exposureForMag(mag, sizeArcmin) {
    const m = Number.isNaN(mag) ? limitingMagRef - 0.5 : mag;
    const muCore = surfaceBrightnessCore(m, sizeArcmin);
    const pxArea = pxScale * pxScale;
    const k = F0 * area * qe;
    const sPix = k * Math.pow(10, -0.4 * muCore) * pxArea;
    const bPix = k * Math.pow(10, -0.4 * skyMag) * pxArea;
    const nEff = (2.266 * 4.0) / pxArea;
    const sRate = sPix * nEff;
    const nRate = nEff * (bPix + darkCurrent);
    const rnVar = nEff * rn2;
    const target = 5.0;
    if (!(sRate > 0)) return MAX_EXPOSURE_SEC;
    const qa = sRate * sRate;
    const qb = -target * target * (sRate + nRate);
    const qc = -target * target * rnVar;
    const disc = qb * qb - 4 * qa * qc;
    const t = (-qb + Math.sqrt(Math.max(0, disc))) / (2 * qa);
    return clamp(t, MIN_EXPOSURE_SEC, MAX_EXPOSURE_SEC);
  }

  return {
    name: input.name || "",
    apertureMm,
    fRatio,
    sensorWmm,
    sensorHmm,
    pixelUm,
    readNoise,
    qe,
    bortle: b,
    darkCurrent,
    totalMin,
    focalLen: () => focalLen,
    fovW: () => fovW,
    fovH: () => fovH,
    pxScale: () => pxScale,
    skyMag: () => skyMag,
    limitingMag,
    limitingMagRef,
    surfaceBrightnessCore,
    exposureForMag,
    _area: area,
    _S0ref: S0ref,
    _Bref: Bref,
    _rn2: rn2,
  };
}

/* ---------- 紧凑目标库 ---------- */

let _catalogPromise = null;

export function loadCatalog(env) {
  if (!_catalogPromise) {
    _catalogPromise = (async () => {
      const res = await env.ASSETS.fetch(
        new Request("https://member.cascn.us.ci/data/catalog-v273.bin.gz")
      );
      if (!res.ok) throw new Error(`catalog asset ${res.status}`);
      const compressed = await res.arrayBuffer();
      const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
      const raw = await new Response(stream).arrayBuffer();
      return parseCatalog(raw);
    })().catch((err) => {
      _catalogPromise = null;
      throw err;
    });
  }
  return _catalogPromise;
}

export function parseCatalog(rawBuf) {
  const dv = new DataView(rawBuf);
  const magic = new TextDecoder().decode(new Uint8Array(rawBuf, 0, 8));
  if (magic !== "CASCNCAT") throw new Error("invalid catalog magic");
  let off = 8;
  const version = dv.getUint32(off, true);
  off += 4;
  const count = dv.getUint32(off, true);
  off += 4;
  const nameLen = dv.getUint32(off, true);
  off += 4;

  const pgcRaw = new Int32Array(rawBuf, off, count);
  off += count * 4;
  const raRaw = new Uint32Array(rawBuf, off, count);
  off += count * 4;
  const decRaw = new Int32Array(rawBuf, off, count);
  off += count * 4;
  const magRaw = new Int16Array(rawBuf, off, count);
  off += count * 2;
  const sizeRaw = new Uint16Array(rawBuf, off, count);
  off += count * 2;
  const distRaw = new Uint16Array(rawBuf, off, count);
  off += count * 2;
  const sfrRaw = new Int16Array(rawBuf, off, count);
  off += count * 2;
  const sbRaw = new Uint8Array(rawBuf, off, count);
  off += count;
  const blankRaw = new Uint8Array(rawBuf, off, count);
  off += count;
  const glatRaw = new Int16Array(rawBuf, off, count);
  off += count * 2;
  const namesBuf = new Uint8Array(rawBuf, off, count * nameLen);

  const pgc = new Int32Array(count);
  const ra = new Float64Array(count);
  const dec = new Float64Array(count);
  const raRad = new Float64Array(count);
  const sinDec = new Float64Array(count);
  const cosDec = new Float64Array(count);
  const mag = new Float64Array(count);
  const size = new Float64Array(count);
  const dist = new Float64Array(count);
  const sfr = new Float64Array(count);
  const starburst = new Uint8Array(count);
  const blank = new Float64Array(count);
  const glat = new Float64Array(count);
  const isNgc = new Uint8Array(count);

  for (let i = 0; i < count; i++) {
    pgc[i] = pgcRaw[i];
    const raDeg = raRaw[i] / 1e5;
    const decDeg = decRaw[i] / 1e5;
    ra[i] = raDeg;
    dec[i] = decDeg;
    raRad[i] = raDeg * DEG;
    const dRad = decDeg * DEG;
    sinDec[i] = Math.sin(dRad);
    cosDec[i] = Math.cos(dRad);
    mag[i] = magRaw[i] === 32767 ? NaN : magRaw[i] / 100;
    size[i] = sizeRaw[i] / 100;
    dist[i] = distRaw[i] === 65535 ? NaN : distRaw[i] / 10;
    sfr[i] = sfrRaw[i] === -32768 ? -9 : sfrRaw[i] / 100;
    starburst[i] = sbRaw[i];
    blank[i] = blankRaw[i] / 100;
    glat[i] = glatRaw[i] / 100;
    const no = i * nameLen;
    isNgc[i] =
      namesBuf[no] === 0x4e && namesBuf[no + 1] === 0x47 && namesBuf[no + 2] === 0x43 ? 1 : 0;
  }

  const decoder = new TextDecoder();
  function nameAt(i) {
    const start = i * nameLen;
    let end = start;
    while (end < start + nameLen && namesBuf[end] !== 0) end++;
    return decoder.decode(namesBuf.subarray(start, end));
  }

  return {
    version,
    count,
    pgc,
    ra,
    dec,
    raRad,
    sinDec,
    cosDec,
    mag,
    size,
    dist,
    sfr,
    starburst,
    blank,
    glat,
    isNgc,
    namesBuf,
    nameLen,
    nameAt,
  };
}

/* ---------- 评分与推荐（Scorer.java 对应） ---------- */

/**
 * @returns {{rows: Array, stats: number[], deviceMeta: object, sunAlt: number, moonPhase: number}}
 */
export function recommend(catalog, opts) {
  const {
    lat,
    lon,
    jdStart,
    jdEnd,
    minAlt = 30,
    n = 20,
    nearWeight = 1,
    dev = null,
  } = opts;
  const N = catalog.count;
  const stats = [0, 0, 0];
  const jd = (jdStart + jdEnd) / 2.0;
  const sun = sunPosition(jd);
  const moon = moonPosition(jd);
  const lstS = localSiderealDeg(jdStart, lon);
  const lstE = localSiderealDeg(jdEnd, lon);
  const lstM = localSiderealDeg(jd, lon);

  const latRad = lat * DEG;
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const lstSRad = lstS * DEG;
  const lstERad = lstE * DEG;
  const lstMRad = lstM * DEG;
  const sunRaRad = sun[0] * DEG;
  const sunDecRad = sun[1] * DEG;
  const sinSunDec = Math.sin(sunDecRad);
  const cosSunDec = Math.cos(sunDecRad);
  const moonRaRad = moon[0] * DEG;
  const moonDecRad = moon[1] * DEG;
  const sinMoonDec = Math.sin(moonDecRad);
  const cosMoonDec = Math.cos(moonDecRad);
  const sinMinAlt = Math.sin(minAlt * DEG);
  const cos35 = Math.cos(35 * DEG);

  const mlim = dev ? dev.limitingMagRef : 99;
  const hasDev = !!dev;
  const minFov = hasDev ? Math.min(dev.fovW(), dev.fovH()) : 0;
  const skyMag = hasDev ? dev.skyMag() : 0;
  const aperture = hasDev ? dev.apertureMm : 0;
  const area = hasDev ? Math.PI * Math.pow(aperture / 20.0, 2) : 0;
  const pxScale = hasDev ? dev.pxScale() : 0;
  const pxArea = pxScale * pxScale;
  const kDevice = hasDev ? F0 * area * dev.qe : 0;
  const bPix = hasDev ? kDevice * Math.pow(10, -0.4 * skyMag) * pxArea : 0;
  const nEff = hasDev ? (2.266 * 4.0) / pxArea : 0;
  const rn2 = hasDev ? dev.readNoise * dev.readNoise : 0;
  const rnVar = hasDev ? nEff * rn2 : 0;
  const nRate = hasDev ? nEff * (bPix + dev.darkCurrent) : 0;
  const mlimRef = hasDev ? dev.limitingMagRef : 99;

  const visIdx = new Int32Array(N);
  const visAlt = new Float64Array(N);
  const visAz = new Float64Array(N);
  const visSun = new Float64Array(N);
  const visMoon = new Float64Array(N);
  const score = new Float64Array(N);
  const devScore = new Float64Array(N);
  const fovCount = new Int32Array(N);
  let nv = 0;

  const raArr = catalog.ra;
  const decArr = catalog.dec;
  const raRadArr = catalog.raRad;
  const sinDecArr = catalog.sinDec;
  const cosDecArr = catalog.cosDec;
  const isNgcArr = catalog.isNgc;
  const starburstArr = catalog.starburst;
  const blankArr = catalog.blank;
  const sizeArr = catalog.size;
  const distArr = catalog.dist;
  const sfrArr = catalog.sfr;
  const glatArr = catalog.glat;
  const magArr = catalog.mag;
  const tenPow = (x) => Math.pow(10, x);

  for (let i = 0; i < N; i++) {
    const raR = raRadArr[i];
    const sinD = sinDecArr[i];
    const cosD = cosDecArr[i];
    const sinAltS = sinLat * sinD + cosLat * cosD * Math.cos(lstSRad - raR);
    if (sinAltS < sinMinAlt) {
      stats[0]++;
      continue;
    }
    const sinAltE = sinLat * sinD + cosLat * cosD * Math.cos(lstERad - raR);
    if (sinAltE < sinMinAlt) {
      stats[0]++;
      continue;
    }
    const cosSun = sinSunDec * sinD + cosSunDec * cosD * Math.cos(raR - sunRaRad);
    if (cosSun >= cos35) {
      stats[1]++;
      continue;
    }
    const mag = magArr[i];
    if (hasDev && !Number.isNaN(mag) && mag > mlim) {
      stats[2]++;
      continue;
    }

    const sinAltM = clamp(
      sinLat * sinD + cosLat * cosD * Math.cos(lstMRad - raR),
      -1,
      1
    );
    const alt = Math.asin(sinAltM) * RAD2DEG;
    const haM = lstMRad - raR;
    const azRaw =
      Math.atan2(
        -Math.sin(haM),
        Math.cos(haM) * sinLat - (sinD / cosD) * cosLat
      ) * RAD2DEG;
    const az = norm360(azRaw);
    const sunSep = Math.acos(clamp(cosSun, -1, 1)) * RAD2DEG;
    const cosMoon = sinMoonDec * sinD + cosMoonDec * cosD * Math.cos(raR - moonRaRad);
    const moonSep = Math.acos(clamp(cosMoon, -1, 1)) * RAD2DEG;

    // 基础评分（与 Scorer.recommend 第二段逐项对齐）
    let s = 0;
    s += Math.max(0, Math.min(1, (alt - 30) / 30.0)) * 25;
    const mForMag = Number.isNaN(mag) ? 99 : mag;
    s +=
      mForMag <= 11
        ? 25
        : mForMag <= 12.5
        ? 22
        : mForMag <= 14
        ? 17
        : mForMag <= 15.5
        ? 12
        : mForMag <= 18
        ? 6
        : 2;
    s += starburstArr[i] * 20;
    s += blankArr[i] * 25;
    s += isNgcArr[i] ? 0 : 12;
    const size = sizeArr[i];
    s += size >= 5 ? 8 : size >= 2 ? 4 : 0;
    const d = Number.isNaN(distArr[i]) ? 999 : distArr[i];
    s += (d < 25 ? 12 : d < 40 ? 8 : d < 70 ? 4 : 0) * nearWeight;
    const sfr = sfrArr[i];
    s += sfr >= 0.7 ? 10 : sfr >= 0.3 ? 6 : sfr >= 0 ? 3 : 0;
    const b = Math.abs(glatArr[i]);
    if (b < 5) s -= 18;
    else if (b < 10) s -= 10;
    else if (b < 20) s -= 4;
    s -= Math.max(0, Math.min(20, (30 - moonSep) * 1.5));
    if (alt < 45) s -= (45 - alt) * 0.15;

    // 设备感知评分（Device 四子项，0-50，裁剪到 [-5,50]）
    let ds = 0;
    if (hasDev) {
      if (size > 0.05 && minFov > 0.01) {
        const r = size / 60.0 / minFov;
        if (r >= 0.15 && r <= 0.7) ds += 20;
        else if (r < 0.15) ds += 20 * Math.max(0.05, r / 0.15);
        else if (r <= 1.2) ds += 20 - ((r - 0.7) / 0.5) * 10;
        else ds += 5;
      } else {
        ds += 8;
      }

      const extended = size >= 1.0;
      if (extended && !Number.isNaN(mag) && mag < 25) {
        const aSec = Math.max(size, 0.5) * 30.0;
        const bSec = aSec * 0.6;
        const muCore = Math.min(
          mag + 2.5 * Math.log10(Math.PI * aSec * bSec) - 1.5,
          mag + 6.0
        );
        const dm = muCore - skyMag;
        if (dm <= 1.5) ds += 15;
        else if (dm <= 3.0) ds += 10;
        else if (dm <= 4.5) ds += 4;
        else ds -= 5;
      } else {
        ds += 7;
      }

      const mExp = Number.isNaN(mag) ? mlimRef - 0.5 : mag;
      const aSecE = Math.max(size, 0.5) * 30.0;
      const bSecE = aSecE * 0.6;
      const muCoreE = Math.min(
        mExp + 2.5 * Math.log10(Math.PI * aSecE * bSecE) - 1.5,
        mExp + 6.0
      );
      const sPix = kDevice * tenPow(-0.4 * muCoreE) * pxArea;
      const sRate = sPix * nEff;
      let expS = 1800;
      if (sRate > 0) {
        const qa = sRate * sRate;
        const qb = -25.0 * (sRate + nRate);
        const qc = -25.0 * rnVar;
        const disc = qb * qb - 4 * qa * qc;
        expS = (-qb + Math.sqrt(Math.max(0, disc))) / (2 * qa);
        expS = clamp(expS, MIN_EXPOSURE_SEC, MAX_EXPOSURE_SEC);
      }
      if (expS <= 300) ds += 10;
      else if (expS <= 600) ds += 6;
      else if (expS <= 900) ds += 3;
      else if (expS >= 1795) ds -= 10;

      if (size > 0.05 && pxScale > 0.01) {
        const pxAcross = (Math.min(size, 10.0) * 60.0) / pxScale;
        if (pxAcross >= 40) ds += 5;
        else if (pxAcross >= 15) ds += 3;
        else if (pxAcross >= 5) ds += 1;
        else ds -= 2;
      } else {
        ds += 2;
      }
      ds = clamp(ds, -5, 50);
      s += ds;
    }

    visIdx[nv] = i;
    visAlt[nv] = alt;
    visAz[nv] = az;
    visSun[nv] = sunSep;
    visMoon[nv] = moonSep;
    score[nv] = s;
    devScore[nv] = hasDev ? ds : 0;
    nv++;
  }

  // 排序
  let order = new Int32Array(nv);
  for (let k = 0; k < nv; k++) order[k] = k;
  order.sort((a, b) => score[b] - score[a]);

  // 视场内多目标聚类：只对前 500 名统计，再重算总分并排序
  if (hasDev && nv > 0) {
    const fw = dev.fovW() / 2.0;
    const fh = dev.fovH() / 2.0;
    const checkN = Math.min(500, nv);
    const decArrRef = decArr;
    const raArrRef = raArr;
    for (let a = 0; a < checkN; a++) {
      const ai = order[a];
      const ia = visIdx[ai];
      const raA = raArrRef[ia];
      const decA = decArrRef[ia];
      const cosDecA = Math.cos(decA * DEG);
      let cnt = 0;
      for (let b = 0; b < nv; b++) {
        const ib = visIdx[b];
        const dra = Math.abs(raA - raArrRef[ib]) * cosDecA;
        const ddec = Math.abs(decA - decArrRef[ib]);
        if (dra < fw && ddec < fh) cnt++;
      }
      fovCount[ai] = cnt;
      if (cnt >= 3) score[ai] += cnt >= 8 ? 20 : cnt >= 5 ? 16 : 10;
    }
    order.sort((a, b) => score[b] - score[a]);
  }

  const outLimit = Math.max(0, Math.min(n, nv));
  const rows = [];
  for (let k = 0; k < outLimit; k++) {
    const r = order[k];
    const idx = visIdx[r];
    rows.push({
      idx,
      alt: visAlt[r],
      az: visAz[r],
      score: score[r],
      sunSep: visSun[r],
      moonSep: visMoon[r],
      fovCount: hasDev ? fovCount[r] : 0,
      devScore: hasDev ? devScore[r] : 0,
    });
  }

  const sunAlt = raDecToAltAz(sun[0], sun[1], lat, localSiderealDeg(jd, lon)).alt;
  const mp = moonPhase(jd);
  return {
    rows,
    stats,
    sunAlt,
    moonPhase: mp,
    jd,
  };
}

/** 生成推荐结果的可读信息（供成员中心展示/写入目标说明） */
export function describeTarget(catalog, row, dev) {
  const i = row.idx;
  const mag = catalog.mag[i];
  const size = catalog.size[i];
  const dist = catalog.dist[i];
  const sfr = catalog.sfr[i];
  const glat = catalog.glat[i];
  const expSec = dev ? dev.exposureForMag(mag, size) : 0;
  const warnings = [];
  if (dev) {
    if (expSec >= 1799) warnings.push("曝光顶格（目标偏暗或设备口径不足）");
    else if (expSec > 1200) warnings.push(`长曝光（约 ${Math.round(expSec / 60)} 分）`);
  }
  if (row.alt < 45) warnings.push("低空目标");
  if (row.moonSep < 30) warnings.push(`月相干扰（月距 ${Math.round(row.moonSep)}°）`);
  else if (row.moonSep < 60) warnings.push(`月亮近（月距 ${Math.round(row.moonSep)}°）`);
  if (row.sunSep < 50) warnings.push(`近太阳余晖（日距 ${Math.round(row.sunSep)}°）`);
  if (Math.abs(glat) < 10) warnings.push("银道尘埃带（AV 偏高）");
  return {
    idx: i,
    pgc: catalog.pgc[i],
    name: catalog.nameAt(i),
    ra: catalog.ra[i],
    dec: catalog.dec[i],
    ra_text: raHms(catalog.ra[i]),
    dec_text: decDms(catalog.dec[i]),
    mag: Number.isNaN(mag) ? null : mag,
    size: size,
    dist_mpc: Number.isNaN(dist) ? null : dist,
    log_sfrh: sfr,
    starburst: catalog.starburst[i],
    blank: catalog.blank[i],
    glat: glat,
    alt: row.alt,
    az: row.az,
    dir: dirName(row.az),
    score: row.score,
    dev_score: row.devScore,
    sun_sep: row.sunSep,
    moon_sep: row.moonSep,
    fov_count: row.fovCount,
    exposure_sec: expSec,
    warnings,
  };
}

export function deviceMeta(dev) {
  return {
    focal_len_mm: dev.focalLen(),
    fov_w_deg: dev.fovW(),
    fov_h_deg: dev.fovH(),
    px_scale_arcsec: dev.pxScale(),
    sky_mag: dev.skyMag(),
    limiting_mag: dev.limitingMagRef,
  };
}
