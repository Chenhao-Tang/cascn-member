/**
 * CASCN 成员中心 Worker（member.cascn.us.ci）
 *
 * 静态页面：public/（单页应用）
 * 动态接口：/api/*（由本 Worker 处理）
 *
 * 角色：
 *   system     最高级用户（仅 chenhao 一个账号），拥有全部权限
 *   admin      管理员：账号管理、发布低级通知、分配低级/紧急目标、请示高级目标/高级通知
 *   researcher 研究员（头衔类角色，默认无管理权限，可由 system 另行赋权）
 *   member     普通成员
 *
 * 权限（system 始终拥有全部）：
 *   manage_accounts      添加 / 删除账号、重置密码
 *   publish_low_notice   发布低级通知
 *   assign_low_target    分配低级 / 紧急目标
 *   request_high_target  请示最高级用户分配高级紧急目标
 *   request_high_notice  请示发布高级通知
 *   edit_homepage        修改首页描述与项目起止
 *   appoint_roles        任命管理员 / 研究员 / 自定义头衔
 *   grant_perms          赋予成员各种权限
 */

import { AwsClient } from "aws4fetch";
import {
  loadCatalog,
  recommend,
  makeDevice,
  describeTarget,
  deviceMeta,
  julianDay,
} from "./allocator.js";

const ALL_PERMS = [
  "manage_accounts",
  "publish_low_notice",
  "assign_low_target",
  "request_high_target",
  "request_high_notice",
  "edit_homepage",
  "appoint_roles",
  "grant_perms",
  "review_data",
];

const ROLE_PERMS = {
  admin: [
    "manage_accounts",
    "publish_low_notice",
    "assign_low_target",
    "request_high_target",
    "request_high_notice",
    "review_data",
  ],
  researcher: ["review_data"],
  member: [],
};

const SETTING_DEFAULTS = {
  meta_description:
    "CASCN（China Amateur Sky Survey Collaboration Network，中国业余巡天协作网络）——依托公开巡天数据与成员自有设备，开展瞬变源与移动天体的搜寻、核验与联合观测。",
  hero_tagline: "你的望远镜，值得用来做点不一样的事。",
  about_text:
    "CASCN（China Amateur Sky Survey Collaboration Network，中国业余巡天协作网络）致力于整合分散的业余观测资源，依托公开巡天数据与成员自有设备，开展超新星、新星等瞬变源及小行星、彗星等移动天体的搜寻、核验与联合观测。\n\n变星在脉动，超新星在爆发，小行星在掠过。这些现象并不需要顶级望远镜，只需要有人在合适的时间对准合适的天区，拍下合适的图像。",
  work1_title: "运营自动化工具 · 搜寻瞬变源与移动源",
  work1_desc:
    "搭建并运营自动化搜寻工具，从公开巡天数据中筛选并核验候选，搜寻超新星、新星等瞬变源与小行星、彗星等移动天体。",
  work2_title: "组织自己的巡天 · 分配观测任务",
  work2_desc:
    "组织成员利用自有设备开展联合巡天，根据设备、地点与天气匹配目标并分配观测任务；原始数据统一完成校准、叠加、分析与比对。",
  project_start: "",
  project_end: "",
};
const SETTING_KEYS = Object.keys(SETTING_DEFAULTS);
const SETTING_MAX_LEN = {
  meta_description: 300,
  hero_tagline: 120,
  about_text: 3000,
  work1_title: 80,
  work1_desc: 400,
  work2_title: 80,
  work2_desc: 400,
  project_start: 10,
  project_end: 10,
};

const SESSION_COOKIE = "cascn_session";
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const PBKDF2_ITERATIONS = 10000;
const DEVICE_FIELDS = [
  "name",
  "telescope",
  "aperture",
  "camera",
  "mount",
  "filters",
  "location",
  "bortle",
  "availability",
  "notes",
];

// 目标分配器 v2.7.3 所需的结构化设备参数
const DEVICE_NUM_FIELDS = [
  "aperture_mm",
  "f_ratio",
  "sensor_w_mm",
  "sensor_h_mm",
  "pixel_um",
  "read_noise",
  "qe",
  "dark_current",
  "lat",
  "lon",
];
const DEVICE_NUM_LABELS = {
  aperture_mm: "口径（mm）",
  f_ratio: "焦比 f/",
  sensor_w_mm: "传感器宽（mm）",
  sensor_h_mm: "传感器高（mm）",
  pixel_um: "像元尺寸（μm）",
  read_noise: "读出噪声（e-）",
  qe: "量子效率 QE（0–1）",
  dark_current: "暗电流（e-/s/px）",
  lat: "观测纬度（°）",
  lon: "观测经度（°）",
};
const DEVICE_NUM_RULES = {
  aperture_mm: [10, 2000],
  f_ratio: [0.5, 30],
  sensor_w_mm: [1, 200],
  sensor_h_mm: [1, 200],
  pixel_um: [0.5, 50],
  read_noise: [0, 50],
  qe: [0.01, 1],
  dark_current: [0, 10],
  lat: [-90, 90],
  lon: [-180, 180],
};
const AUTO_REQUIRED_NUM_FIELDS = [
  "aperture_mm",
  "f_ratio",
  "sensor_w_mm",
  "sensor_h_mm",
  "pixel_um",
  "read_noise",
  "qe",
  "lat",
  "lon",
];

function json(data, status = 200, headers = {}) {
  const h = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  for (const [k, v] of Object.entries(headers)) {
    if (Array.isArray(v)) v.forEach((item) => h.append(k, item));
    else if (v !== undefined && v !== null) h.set(k, v);
  }
  return new Response(JSON.stringify(data), { status, headers: h });
}

function bad(message, status = 400, error = "bad_request") {
  return json({ ok: false, error, message }, status);
}

// ---------- 基础工具 ----------

function bytesToB64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function b64ToBytes(b64) {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}
function bytesToHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256
  );
  return new Uint8Array(bits);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToB64(salt)}$${bytesToB64(hash)}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = parseInt(parts[1], 10);
  if (!Number.isFinite(iterations) || iterations <= 0 || iterations > 1000000) return false;
  const salt = b64ToBytes(parts[2]);
  const expected = b64ToBytes(parts[3]);
  const actual = await pbkdf2(password, salt, iterations);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

function getCookie(request, name) {
  const cookie = request.headers.get("Cookie") || "";
  for (const part of cookie.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

// 同名 cookie 可能有多个（旧 host-only cookie + 新 Domain=cascn.us.ci cookie 并存），逐个取出
function getCookies(request, name) {
  const cookie = request.headers.get("Cookie") || "";
  const values = [];
  for (const part of cookie.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      let val = part.slice(idx + 1).trim();
      try {
        val = decodeURIComponent(val);
      } catch {
        /* 保持原值 */
      }
      if (val) values.push(val);
    }
  }
  return values;
}

async function createSession(env, userId) {
  const token = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_TTL_MS);
  await env.DB.prepare(
    "INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
  )
    .bind(token, userId, now.toISOString(), expires.toISOString())
    .run();
  return token;
}

function sessionCookieDomain(request) {
  try {
    const host = new URL(request.url).hostname.toLowerCase();
    if (host === "cascn.us.ci" || host.endsWith(".cascn.us.ci")) return "; Domain=cascn.us.ci";
  } catch {
    /* ignore */
  }
  return "";
}
function sessionCookie(token, request) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${
    SESSION_TTL_MS / 1000
  }${sessionCookieDomain(request)}`;
}
function hostOnlyClearCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}
// 登录/注册时下发：先清掉旧版遗留的 host-only 同名 cookie，再设置 Domain=cascn.us.ci 的新 cookie
function authCookies(request, token) {
  const cookies = [];
  if (sessionCookieDomain(request)) cookies.push(hostOnlyClearCookie());
  cookies.push(sessionCookie(token, request));
  return cookies;
}
function clearSessionCookies(request) {
  const cookies = [hostOnlyClearCookie()];
  if (sessionCookieDomain(request)) {
    cookies.push(`${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Domain=cascn.us.ci`);
  }
  return cookies;
}

async function getAuthUser(request, env) {
  const tokens = getCookies(request, SESSION_COOKIE);
  if (!tokens.length) return null;
  for (const token of tokens) {
    const row = await env.DB.prepare(
      `SELECT u.id, u.username, u.display_name, u.role, u.title, u.perms, s.expires_at
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token = ?`
    )
      .bind(token)
      .first();
    if (!row) continue;
    if (new Date(row.expires_at).getTime() < Date.now()) {
      await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run();
      continue;
    }
    return row;
  }
  return null;
}

function parsePerms(raw) {
  try {
    const arr = JSON.parse(raw || "[]");
    return Array.isArray(arr) ? arr.filter((p) => ALL_PERMS.includes(p)) : [];
  } catch {
    return [];
  }
}

function effectivePerms(user) {
  if (user.role === "system") return [...ALL_PERMS];
  const base = ROLE_PERMS[user.role] || [];
  return [...new Set([...base, ...parsePerms(user.perms)])];
}

function can(user, perm) {
  return effectivePerms(user).includes(perm);
}

function meShape(user) {
  return {
    id: user.id,
    username: user.username,
    display_name: user.display_name,
    role: user.role,
    title: user.title,
    is_system: user.role === "system",
    perms: effectivePerms(user),
    extra_perms: user.role === "system" ? [] : parsePerms(user.perms),
  };
}

const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const AGREEMENT_VERSION = "v1.0";
const AGREEMENT_TITLE = "中国业余巡天协作网络（CASCN）参与者共识声明";

function validUsername(v) {
  return typeof v === "string" && USERNAME_RE.test(v);
}
function validPassword(v) {
  return typeof v === "string" && v.length >= 6 && v.length <= 128;
}
function cleanStr(v, max = 200) {
  return String(v ?? "").trim().slice(0, max);
}

async function findUserByUsername(env, username) {
  return env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(username).first();
}
async function findUserById(env, id) {
  return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first();
}

async function getSettings(env) {
  const out = { ...SETTING_DEFAULTS };
  try {
    const { results } = await env.DB.prepare("SELECT key, value FROM settings").all();
    for (const row of results || []) {
      if (SETTING_KEYS.includes(row.key)) out[row.key] = row.value;
    }
  } catch {
    /* 表尚未初始化时回退默认值 */
  }
  return out;
}

// ---------- 业务处理 ----------

async function handleRegister(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return bad("请求格式错误");
  }
  const username = String(body?.username ?? "").trim();
  const password = String(body?.password ?? "");
  const displayName = cleanStr(body?.display_name, 40) || username;

  if (body?.agree !== true) {
    return bad(
      `注册前必须阅读并同意《${AGREEMENT_TITLE}》${AGREEMENT_VERSION}`,
      400,
      "agreement_required"
    );
  }
  if (!validUsername(username)) {
    return bad("用户名需为 3–20 位字母、数字或下划线");
  }
  if (!validPassword(password)) {
    return bad("密码长度需为 6–128 位");
  }
  if (await findUserByUsername(env, username)) {
    return bad("用户名已被使用", 409, "username_taken");
  }
  const hash = await hashPassword(password);
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    "INSERT INTO users (username, password_hash, display_name, role, title, perms, agreed_version, agreed_at, created_at) VALUES (?, ?, ?, 'member', '', '[]', ?, ?, ?)"
  )
    .bind(username, hash, displayName, AGREEMENT_VERSION, now, now)
    .run();
  const userId = result.meta.last_row_id;
  const user = await findUserById(env, userId);
  const token = await createSession(env, userId);
  return json(
    { ok: true, user: meShape(user) },
    201,
    { "Set-Cookie": authCookies(request, token) }
  );
}

async function handleLogin(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return bad("请求格式错误");
  }
  const username = String(body?.username ?? "").trim();
  const password = String(body?.password ?? "");
  const user = await findUserByUsername(env, username);
  if (!user || !(await verifyPassword(password, user.password_hash))) {
    return bad("用户名或密码错误", 401, "invalid_credentials");
  }
  const token = await createSession(env, user.id);
  return json({ ok: true, user: meShape(user) }, 200, {
    "Set-Cookie": authCookies(request, token),
  });
}

async function handleLogout(request, env) {
  const tokens = getCookies(request, SESSION_COOKIE);
  for (const token of tokens) {
    await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run();
  }
  return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookies(request) });
}

function parseDeviceNumbers(body, existing) {
  const out = {};
  for (const field of DEVICE_NUM_FIELDS) {
    const raw =
      body && Object.prototype.hasOwnProperty.call(body, field)
        ? body[field]
        : existing
        ? existing[field]
        : null;
    if (raw === "" || raw === null || raw === undefined) {
      out[field] = null;
      continue;
    }
    const n = Number(raw);
    if (!Number.isFinite(n)) return { error: `${DEVICE_NUM_LABELS[field]} 不是有效数字` };
    const [min, max] = DEVICE_NUM_RULES[field];
    if (n < min || n > max) {
      return { error: `${DEVICE_NUM_LABELS[field]} 超出范围（${min}–${max}）` };
    }
    out[field] = n;
  }
  return { values: out };
}

function parseBortle(raw) {
  const m = String(raw ?? "").match(/\d+/);
  if (!m) return null;
  const n = Number(m[0]);
  return n >= 1 && n <= 9 ? n : null;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatBeijingWindow(y, mo, d, hh, mm, durationHours) {
  const startMin = hh * 60 + mm;
  const endTotal = startMin + Math.round(durationHours * 60);
  const endMin = ((endTotal % 1440) + 1440) % 1440;
  const nextDay = endTotal >= 1440 ? "（次日）" : "";
  return `${y}-${pad2(mo)}-${pad2(d)} ${pad2(hh)}:${pad2(mm)}–${nextDay}${pad2(
    Math.floor(endMin / 60)
  )}:${pad2(endMin % 60)}（北京时间）`;
}

function buildAutoDescription(item, meta, windowLabel, deviceName, dev) {
  const parts = [
    `自动分配（目标分配器 v2.7.3）｜综合评分 ${item.score.toFixed(1)}，设备分 ${
      item.dev_score >= 0 ? "+" : ""
    }${item.dev_score.toFixed(1)}`,
    `PGC ${item.pgc} · 星等 ${item.mag === null ? "未知" : item.mag.toFixed(1)} · 大小 ${item.size.toFixed(
      1
    )}′ · 距离 ${item.dist_mpc === null ? "未知" : item.dist_mpc.toFixed(1) + " Mpc"} · logSFR ${
      item.log_sfrh <= -9 ? "未知" : item.log_sfrh.toFixed(2)
    } · 银纬 ${item.glat.toFixed(1)}°`,
    `观测窗口：${windowLabel}`,
    `高度 ${item.alt.toFixed(1)}°（${item.dir}）· 方位 ${item.az.toFixed(1)}° · 月距 ${Math.round(
      item.moon_sep
    )}° · 日距 ${Math.round(item.sun_sep)}° · 同视场候选 ${item.fov_count} 个`,
    `推荐单帧曝光 ${Math.round(item.exposure_sec)} 秒 · 设备：${deviceName}（焦距 ${meta.focal_len_mm.toFixed(
      0
    )} mm · 视场 ${meta.fov_w_deg.toFixed(2)}°×${meta.fov_h_deg.toFixed(2)}° · 像素 ${meta.px_scale_arcsec.toFixed(
      2
    )}″/px · 极限 ${meta.limiting_mag.toFixed(1)} 等）`,
  ];
  if (item.warnings && item.warnings.length) parts.push(`提示：${item.warnings.join("；")}`);
  return cleanStr(parts.join("\n"), 1000);
}

async function handleDevices(request, env, user, path) {
  // /api/devices
  if (path === "/api/devices") {
    if (request.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT * FROM devices WHERE user_id = ? ORDER BY id DESC"
      )
        .bind(user.id)
        .all();
      return json({ ok: true, devices: results || [] });
    }
    if (request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return bad("请求格式错误");
      }
      const values = DEVICE_FIELDS.map((f) => cleanStr(body?.[f], f === "notes" ? 500 : 120));
      if (!values[0]) return bad("请填写设备名称");
      if (values[7] && parseBortle(values[7]) === null) return bad("光害等级 Bortle 需为 1–9");
      const nums = parseDeviceNumbers(body, null);
      if (nums.error) return bad(nums.error);
      const now = new Date().toISOString();
      const cols = ["user_id", ...DEVICE_FIELDS, ...DEVICE_NUM_FIELDS, "updated_at"];
      const binds = [
        user.id,
        ...values,
        ...DEVICE_NUM_FIELDS.map((f) => nums.values[f]),
        now,
      ];
      const result = await env.DB.prepare(
        `INSERT INTO devices (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`
      )
        .bind(...binds)
        .run();
      const dev = await env.DB.prepare("SELECT * FROM devices WHERE id = ?")
        .bind(result.meta.last_row_id)
        .first();
      return json({ ok: true, device: dev }, 201);
    }
    return bad("方法不允许", 405, "method_not_allowed");
  }

  const m = path.match(/^\/api\/devices\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    const dev = await env.DB.prepare("SELECT * FROM devices WHERE id = ? AND user_id = ?")
      .bind(id, user.id)
      .first();
    if (!dev) return bad("设备不存在", 404, "not_found");
    if (request.method === "PUT") {
      let body;
      try {
        body = await request.json();
      } catch {
        return bad("请求格式错误");
      }
      const values = DEVICE_FIELDS.map((f) =>
        body?.[f] !== undefined ? cleanStr(body[f], f === "notes" ? 500 : 120) : dev[f]
      );
      if (!values[0]) return bad("请填写设备名称");
      if (values[7] && parseBortle(values[7]) === null) return bad("光害等级 Bortle 需为 1–9");
      const nums = parseDeviceNumbers(body, dev);
      if (nums.error) return bad(nums.error);
      const setCols = [...DEVICE_FIELDS, ...DEVICE_NUM_FIELDS, "updated_at"];
      await env.DB.prepare(
        `UPDATE devices SET ${setCols.map((c) => `${c}=?`).join(", ")} WHERE id=? AND user_id=?`
      )
        .bind(
          ...values,
          ...DEVICE_NUM_FIELDS.map((f) => nums.values[f]),
          new Date().toISOString(),
          id,
          user.id
        )
        .run();
      const updated = await env.DB.prepare("SELECT * FROM devices WHERE id = ?").bind(id).first();
      return json({ ok: true, device: updated });
    }
    if (request.method === "DELETE") {
      await env.DB.prepare("DELETE FROM devices WHERE id = ? AND user_id = ?")
        .bind(id, user.id)
        .run();
      return json({ ok: true });
    }
    return bad("方法不允许", 405, "method_not_allowed");
  }
  return bad("接口不存在", 404, "not_found");
}

async function handleTargetsAuto(request, env, user) {
  let body;
  try {
    body = await request.json();
  } catch {
    return bad("请求格式错误");
  }

  // 选择本次分配使用的设备（只能使用自己的设备）
  let device = null;
  if (body?.device_id !== undefined && body?.device_id !== null && body?.device_id !== "") {
    const did = Number(body.device_id);
    if (!Number.isInteger(did) || did <= 0) return bad("设备编号无效");
    device = await env.DB.prepare("SELECT * FROM devices WHERE id = ? AND user_id = ?")
      .bind(did, user.id)
      .first();
    if (!device) return bad("设备不存在或不属于当前账号", 404, "not_found");
  } else {
    device = await env.DB.prepare(
      "SELECT * FROM devices WHERE user_id = ? ORDER BY id DESC LIMIT 1"
    )
      .bind(user.id)
      .first();
  }
  if (!device) {
    return bad("请先在「我的设备」中填写设备参数，再使用自动分配目标", 400, "device_required");
  }

  const missing = AUTO_REQUIRED_NUM_FIELDS.filter(
    (f) => device[f] === null || device[f] === undefined || device[f] === "" || !Number.isFinite(Number(device[f]))
  );
  const bortle = parseBortle(device.bortle);
  if (bortle === null) missing.push("bortle");
  if (missing.length) {
    const labels = missing.map((f) => (f === "bortle" ? "光害等级 Bortle（1–9）" : DEVICE_NUM_LABELS[f]));
    return bad(
      `设备「${device.name || "未命名"}」参数不完整：缺少 ${labels.join("、")}，请到「我的设备」编辑补全。`,
      400,
      "device_incomplete"
    );
  }

  // 观测窗口（北京时间）
  const cstNow = new Date(Date.now() + 8 * 3600 * 1000);
  const defaultDate = `${cstNow.getUTCFullYear()}-${pad2(cstNow.getUTCMonth() + 1)}-${pad2(
    cstNow.getUTCDate()
  )}`;
  const dateStr = cleanStr(body?.date, 10) || defaultDate;
  const dm = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!dm) return bad("观测日期格式应为 YYYY-MM-DD");
  const y = Number(dm[1]);
  const mo = Number(dm[2]);
  const d = Number(dm[3]);
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (
    y < 2000 ||
    y > 2100 ||
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d
  ) {
    return bad("观测日期无效");
  }
  const startTime = cleanStr(body?.start_time, 5) || "20:00";
  const tm = startTime.match(/^(\d{1,2}):(\d{2})$/);
  if (!tm) return bad("开始时间格式应为 HH:MM");
  const hh = Number(tm[1]);
  const mm = Number(tm[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return bad("开始时间无效");

  const durationHours = Number(body?.duration_hours ?? 4);
  if (!Number.isFinite(durationHours) || durationHours < 0.25 || durationHours > 12) {
    return bad("观测时长需在 0.25–12 小时之间");
  }
  const minAlt = Number(body?.min_alt ?? 30);
  if (!Number.isFinite(minAlt) || minAlt < 0 || minAlt > 90) {
    return bad("最低高度需在 0–90° 之间");
  }
  const n = Math.floor(Number(body?.n ?? 20));
  if (!Number.isFinite(n) || n < 1 || n > 50) return bad("分配数量需在 1–50 之间");
  const nearWeight = Number(body?.near_weight ?? 1);
  if (!Number.isFinite(nearWeight) || nearWeight < 0 || nearWeight > 3) {
    return bad("近邻权重需在 0–3 之间");
  }

  const dev = makeDevice({
    name: device.name || "",
    aperture_mm: Number(device.aperture_mm),
    f_ratio: Number(device.f_ratio),
    sensor_w_mm: Number(device.sensor_w_mm),
    sensor_h_mm: Number(device.sensor_h_mm),
    pixel_um: Number(device.pixel_um),
    read_noise: Number(device.read_noise),
    qe: Number(device.qe),
    bortle,
    dark_current:
      device.dark_current === null || device.dark_current === undefined
        ? 0.01
        : Number(device.dark_current),
  });
  const meta = deviceMeta(dev);

  // 北京时间 -> UTC 儒略日（julianDay 的 utcHours 为 UTC 小时）
  const jdStart = julianDay(y, mo, d, hh + mm / 60 - 8);
  const jdEnd = jdStart + durationHours / 24;

  let catalog;
  try {
    catalog = await loadCatalog(env);
  } catch (err) {
    console.error("catalog load error:", err && err.stack ? err.stack : err);
    return bad("星表数据加载失败，请稍后重试", 500, "catalog_unavailable");
  }

  let result;
  try {
    const candidateLimit = Math.min(300, Math.max(n * 3, n + 30));
    result = recommend(catalog, {
      lat: Number(device.lat),
      lon: Number(device.lon),
      jdStart,
      jdEnd,
      minAlt,
      n: candidateLimit,
      nearWeight,
      dev,
    });
  } catch (err) {
    console.error("allocator error:", err && err.stack ? err.stack : err);
    return bad("目标分配计算失败", 500, "allocator_error");
  }

  // 清理当前用户名下尚未点击「已拍摄」的自动目标；已拍摄目标和手动添加的目标保留
  const cleanupRes = await env.DB.prepare(
    "DELETE FROM targets WHERE assigned_to = ? AND priority = 'auto' AND status != 'done'"
  )
    .bind(user.id)
    .run();
  const cleaned = cleanupRes.meta && typeof cleanupRes.meta.changes === "number"
    ? cleanupRes.meta.changes
    : 0;

  // 已拍摄（done）的目标跳过；其他仍存在的目标（手动目标、其他成员的自动目标）也跳过；
  // 同一次推荐内仍按 PGC 去重别名。
  const { results: existingRows } = await env.DB.prepare(
    "SELECT name, status, description FROM targets"
  ).all();
  const doneNames = new Set();
  const donePgc = new Set();
  const blockedNames = new Set();
  const blockedPgc = new Set();
  for (const r of existingRows || []) {
    const pm = String(r.description || "").match(/PGC\s*(\d+)/i);
    const pgcNum = pm ? Number(pm[1]) : null;
    if (r.status === "done") {
      doneNames.add(r.name);
      if (pgcNum !== null) donePgc.add(pgcNum);
    } else {
      blockedNames.add(r.name);
      if (pgcNum !== null) blockedPgc.add(pgcNum);
    }
  }
  const seenPgc = new Set();
  const picked = [];
  let skippedDone = 0;
  let skippedOther = 0;
  for (const row of result.rows) {
    const item = describeTarget(catalog, row, dev);
    if (seenPgc.has(item.pgc)) continue;
    seenPgc.add(item.pgc);
    if (doneNames.has(item.name) || donePgc.has(item.pgc)) {
      skippedDone++;
      continue;
    }
    if (blockedNames.has(item.name) || blockedPgc.has(item.pgc)) {
      skippedOther++;
      continue;
    }
    picked.push(item);
    if (picked.length >= n) break;
  }

  const windowLabel = formatBeijingWindow(y, mo, d, hh, mm, durationHours);
  const now = new Date().toISOString();
  const prepared = picked.map((item) => ({
    item,
    description: buildAutoDescription(item, meta, windowLabel, device.name || "未命名设备", dev),
  }));
  let writeResults = [];
  if (prepared.length) {
    const stmts = prepared.map(({ item, description }) =>
      env.DB.prepare(
        `INSERT INTO targets (name, ra, dec, priority, description, assigned_to, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        cleanStr(item.name, 120),
        cleanStr(item.ra_text, 40),
        cleanStr(item.dec_text, 40),
        "auto",
        description,
        user.id,
        "assigned",
        user.id,
        now
      )
    );
    writeResults = await env.DB.batch(stmts);
  }

  const items = prepared.map(({ item, description }, idx) => ({
    id: writeResults[idx]?.meta?.last_row_id || null,
    name: item.name,
    pgc: item.pgc,
    ra: item.ra_text,
    dec: item.dec_text,
    mag: item.mag,
    size: item.size,
    dist_mpc: item.dist_mpc,
    alt: item.alt,
    az: item.az,
    dir: item.dir,
    score: item.score,
    dev_score: item.dev_score,
    sun_sep: item.sun_sep,
    moon_sep: item.moon_sep,
    fov_count: item.fov_count,
    exposure_sec: item.exposure_sec,
    warnings: item.warnings,
    description,
  }));
  const createdCount = items.length;
  const skipped = skippedDone + skippedOther;
  const messageParts = [];
  if (cleaned) messageParts.push(`已清理 ${cleaned} 个未拍摄的旧自动目标`);
  if (createdCount) {
    messageParts.push(
      `本次分配 ${createdCount} 个待拍摄目标${skipped ? `（跳过 ${skipped} 个已拍摄或已存在目标）` : ""}`
    );
  } else {
    messageParts.push(
      `没有新的可分配目标${skipped ? `（跳过 ${skipped} 个已拍摄或已存在目标）` : ""}`
    );
  }
  const message = messageParts.join("；");

  return json({
    ok: true,
    created: createdCount,
    cleaned,
    skipped,
    skipped_done: skippedDone,
    skipped_other: skippedOther,
    message,
    items,
    device: { id: device.id, name: device.name || "未命名设备", meta },
    window: {
      label: windowLabel,
      date: dateStr,
      start_time: startTime,
      duration_hours: durationHours,
      min_alt: minAlt,
      n,
      near_weight: nearWeight,
    },
    stats: {
      below_min_alt: result.stats[0],
      too_close_to_sun: result.stats[1],
      beyond_device_limit: result.stats[2],
      candidates: catalog.count,
      eligible_scored:
        catalog.count - (result.stats[0] + result.stats[1] + result.stats[2]),
    },
    sun_alt: result.sunAlt,
    moon_phase: result.moonPhase,
    catalog_version: catalog.version,
  });
}

async function handleTargets(request, env, user, path) {
  if (path === "/api/targets/auto") {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    return handleTargetsAuto(request, env, user);
  }

  const shotMatch = path.match(/^\/api\/targets\/(\d+)\/shot$/);
  if (shotMatch) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(shotMatch[1]);
    const target = await env.DB.prepare("SELECT * FROM targets WHERE id = ?").bind(id).first();
    if (!target) return bad("目标不存在", 404, "not_found");
    if (Number(target.assigned_to) !== user.id && user.role !== "system") {
      return bad("只能将自己名下的目标标记为已拍摄", 403, "forbidden");
    }
    if (target.status === "done") {
      return json({ ok: true, target, message: "目标已经是已拍摄状态" });
    }
    const shotAt = new Date().toISOString();
    await env.DB.prepare("UPDATE targets SET status = 'done', shot_at = ? WHERE id = ?")
      .bind(shotAt, id)
      .run();
    const updated = await env.DB.prepare("SELECT * FROM targets WHERE id = ?").bind(id).first();
    return json({ ok: true, target: updated, message: "已标记为已拍摄" });
  }

  const unshotMatch = path.match(/^\/api\/targets\/(\d+)\/unshot$/);
  if (unshotMatch) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(unshotMatch[1]);
    const target = await env.DB.prepare("SELECT * FROM targets WHERE id = ?").bind(id).first();
    if (!target) return bad("目标不存在", 404, "not_found");
    if (Number(target.assigned_to) !== user.id && user.role !== "system") {
      return bad("只能撤销自己名下目标的已拍摄状态", 403, "forbidden");
    }
    if (target.status !== "done") {
      return json({ ok: true, target, message: "目标尚未标记为已拍摄" });
    }
    const nextStatus = target.assigned_to ? "assigned" : "pending";
    await env.DB.prepare("UPDATE targets SET status = ?, shot_at = NULL WHERE id = ?")
      .bind(nextStatus, id)
      .run();
    const updated = await env.DB.prepare("SELECT * FROM targets WHERE id = ?").bind(id).first();
    return json({ ok: true, target: updated, message: "已撤销已拍摄状态" });
  }

  if (path === "/api/targets") {
    if (request.method === "GET") {
      const { results } = await env.DB.prepare(
        `SELECT t.*, au.username AS assigned_username, au.display_name AS assigned_name,
                cu.username AS creator_username, cu.display_name AS creator_name
           FROM targets t
           LEFT JOIN users au ON au.id = t.assigned_to
           LEFT JOIN users cu ON cu.id = t.created_by
          ORDER BY t.id DESC LIMIT 500`
      ).all();
      return json({ ok: true, targets: results || [] });
    }
    if (request.method === "POST") {
      if (!can(user, "assign_low_target")) {
        return bad("没有分配目标的权限", 403, "forbidden");
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return bad("请求格式错误");
      }
      const name = cleanStr(body?.name, 120);
      if (!name) return bad("请填写目标名称");
      let priority = String(body?.priority ?? "low");
      const allowed = user.role === "system" ? ["low", "urgent", "high_urgent"] : ["low", "urgent"];
      if (!allowed.includes(priority)) return bad("目标级别无效");
      let assignedTo = null;
      const assignedUsername = cleanStr(body?.assigned_to, 40);
      if (assignedUsername) {
        const targetUser = await findUserByUsername(env, assignedUsername);
        if (!targetUser) return bad("指定的成员不存在");
        assignedTo = targetUser.id;
      }
      const result = await env.DB.prepare(
        `INSERT INTO targets (name, ra, dec, priority, description, assigned_to, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          name,
          cleanStr(body?.ra, 40),
          cleanStr(body?.dec, 40),
          priority,
          cleanStr(body?.description, 1000),
          assignedTo,
          assignedTo ? "assigned" : "pending",
          user.id,
          new Date().toISOString()
        )
        .run();
      const target = await env.DB.prepare("SELECT * FROM targets WHERE id = ?")
        .bind(result.meta.last_row_id)
        .first();
      return json({ ok: true, target }, 201);
    }
    return bad("方法不允许", 405, "method_not_allowed");
  }
  return bad("接口不存在", 404, "not_found");
}

async function handleMessages(request, env, user, path) {
  if (path !== "/api/messages") return bad("接口不存在", 404, "not_found");
  if (request.method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT m.id, m.sender_id, m.recipient_id, m.body, m.created_at,
              su.username AS sender_username, su.display_name AS sender_name,
              ru.username AS recipient_username, ru.display_name AS recipient_name
         FROM messages m
         JOIN users su ON su.id = m.sender_id
         LEFT JOIN users ru ON ru.id = m.recipient_id
        WHERE m.recipient_id IS NULL OR m.recipient_id = ? OR m.sender_id = ?
        ORDER BY m.id DESC LIMIT 200`
    )
      .bind(user.id, user.id)
      .all();
    return json({ ok: true, messages: results || [] });
  }
  if (request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch {
      return bad("请求格式错误");
    }
    const text = cleanStr(body?.body, 1000);
    if (!text) return bad("消息内容不能为空");
    const to = String(body?.to ?? "").trim();
    let recipientId = null;
    if (to && to !== "all") {
      const target = await findUserByUsername(env, to);
      if (!target) return bad("收件人不存在");
      recipientId = target.id;
    }
    await env.DB.prepare(
      "INSERT INTO messages (sender_id, recipient_id, body, created_at) VALUES (?, ?, ?, ?)"
    )
      .bind(user.id, recipientId, text, new Date().toISOString())
      .run();
    return json({ ok: true }, 201);
  }
  return bad("方法不允许", 405, "method_not_allowed");
}

async function handleNotices(request, env, user, path) {
  if (path !== "/api/notices") return bad("接口不存在", 404, "not_found");
  if (request.method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT n.*, cu.username AS creator_username, cu.display_name AS creator_name
         FROM notices n LEFT JOIN users cu ON cu.id = n.created_by
        ORDER BY n.id DESC LIMIT 100`
    ).all();
    return json({ ok: true, notices: results || [] });
  }
  if (request.method === "POST") {
    if (!can(user, "publish_low_notice")) {
      return bad("没有发布通知的权限", 403, "forbidden");
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return bad("请求格式错误");
    }
    const title = cleanStr(body?.title, 120);
    const text = cleanStr(body?.body, 2000);
    if (!title || !text) return bad("请填写通知标题和内容");
    const level = user.role === "system" && body?.level === "high" ? "high" : "low";
    const result = await env.DB.prepare(
      "INSERT INTO notices (level, title, body, created_by, created_at) VALUES (?, ?, ?, ?, ?)"
    )
      .bind(level, title, text, user.id, new Date().toISOString())
      .run();
    const notice = await env.DB.prepare("SELECT * FROM notices WHERE id = ?")
      .bind(result.meta.last_row_id)
      .first();
    return json({ ok: true, notice }, 201);
  }
  return bad("方法不允许", 405, "method_not_allowed");
}

async function listRequests(env, user) {
  const isPrivileged = user.role === "system" || user.role === "admin";
  const sql = `SELECT r.*, ru.username AS requester_username, ru.display_name AS requester_name,
                      du.username AS decider_username
                 FROM requests r
                 JOIN users ru ON ru.id = r.requested_by
                 LEFT JOIN users du ON du.id = r.decided_by
                ${isPrivileged ? "" : "WHERE r.requested_by = ?"}
                ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.id DESC
                LIMIT 200`;
  const stmt = isPrivileged ? env.DB.prepare(sql) : env.DB.prepare(sql).bind(user.id);
  const { results } = await stmt.all();
  return (results || []).map((r) => {
    let payload = {};
    try {
      payload = JSON.parse(r.payload || "{}");
    } catch {
      payload = {};
    }
    return { ...r, payload };
  });
}

async function handleRequests(request, env, user, path, url) {
  if (path === "/api/requests") {
    if (request.method !== "GET") return bad("方法不允许", 405, "method_not_allowed");
    return json({ ok: true, requests: await listRequests(env, user) });
  }

  if (path === "/api/requests/target") {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    if (!can(user, "request_high_target")) {
      return bad("没有请示高级紧急目标的权限", 403, "forbidden");
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return bad("请求格式错误");
    }
    const title = cleanStr(body?.title, 120);
    if (!title) return bad("请填写目标名称");
    const description = cleanStr(body?.description, 1000);
    const payload = {
      ra: cleanStr(body?.ra, 40),
      dec: cleanStr(body?.dec, 40),
      suggested_username: cleanStr(body?.suggested_username, 40),
    };
    const result = await env.DB.prepare(
      "INSERT INTO requests (kind, title, body, payload, requested_by, status, created_at) VALUES ('high_target', ?, ?, ?, ?, 'pending', ?)"
    )
      .bind(title, description, JSON.stringify(payload), user.id, new Date().toISOString())
      .run();
    return json({ ok: true, id: result.meta.last_row_id }, 201);
  }

  if (path === "/api/requests/notice") {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    if (!can(user, "request_high_notice")) {
      return bad("没有请示发布高级通知的权限", 403, "forbidden");
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return bad("请求格式错误");
    }
    const title = cleanStr(body?.title, 120);
    const text = cleanStr(body?.body, 2000);
    if (!title || !text) return bad("请填写通知标题和内容");
    const result = await env.DB.prepare(
      "INSERT INTO requests (kind, title, body, payload, requested_by, status, created_at) VALUES ('high_notice', ?, ?, '{}', ?, 'pending', ?)"
    )
      .bind(title, text, user.id, new Date().toISOString())
      .run();
    return json({ ok: true, id: result.meta.last_row_id }, 201);
  }

  const m = path.match(/^\/api\/requests\/(\d+)\/(approve|reject)$/);
  if (m) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(m[1]);
    const action = m[2];
    let body = {};
    try {
      body = (await request.json()) || {};
    } catch {
      body = {};
    }
    const req = await env.DB.prepare("SELECT * FROM requests WHERE id = ?").bind(id).first();
    if (!req) return bad("请示不存在", 404, "not_found");
    // 最高级用户可审批全部请示；管理员只能审批长期保存申请
    const canDecide = user.role === "system" || (user.role === "admin" && req.kind === "keep_upload");
    if (!canDecide) {
      return bad(
        user.role === "admin" ? "只有最高级用户可以审批该类请示" : "只有最高级用户可以审批",
        403,
        "forbidden"
      );
    }
    if (req.status !== "pending") return bad("该请示已处理", 400, "already_decided");
    let payload = {};
    try {
      payload = JSON.parse(req.payload || "{}");
    } catch {
      payload = {};
    }
    const now = new Date().toISOString();
    const note = cleanStr(body?.note, 300);

    if (action === "reject") {
      await env.DB.prepare(
        "UPDATE requests SET status='rejected', decided_by=?, decision_note=?, decided_at=? WHERE id=?"
      )
        .bind(user.id, note, now, id)
        .run();
      return json({ ok: true, status: "rejected" });
    }

    // approve
    if (req.kind === "high_target") {
      let assignedTo = null;
      if (payload.suggested_username) {
        const targetUser = await findUserByUsername(env, payload.suggested_username);
        if (targetUser) assignedTo = targetUser.id;
      }
      await env.DB.prepare(
        `INSERT INTO targets (name, ra, dec, priority, description, assigned_to, status, created_by, created_at)
         VALUES (?, ?, ?, 'high_urgent', ?, ?, ?, ?, ?)`
      )
        .bind(
          req.title,
          payload.ra || "",
          payload.dec || "",
          req.body || "",
          assignedTo,
          assignedTo ? "assigned" : "pending",
          user.id,
          now
        )
        .run();
    } else if (req.kind === "high_notice") {
      await env.DB.prepare(
        "INSERT INTO notices (level, title, body, created_by, created_at) VALUES ('high', ?, ?, ?, ?)"
      )
        .bind(req.title, req.body, req.requested_by, now)
        .run();
    } else if (req.kind === "keep_upload") {
      const uploadId = Number(req.ref_id || payload.upload_id || 0);
      const up = uploadId
        ? await env.DB.prepare("SELECT id, user_id FROM uploads WHERE id = ?").bind(uploadId).first()
        : null;
      if (!up) {
        await env.DB.prepare(
          "UPDATE requests SET status='rejected', decided_by=?, decision_note=?, decided_at=? WHERE id=?"
        )
          .bind(user.id, "文件不存在或已到期删除", now, id)
          .run();
        return bad("对应文件不存在或已到期删除，无法长期保存", 404, "upload_missing");
      }
      await env.DB.prepare("UPDATE uploads SET keep = 1 WHERE id = ?").bind(uploadId).run();
    } else if (req.kind === "suspicious_target") {
      // 超级管理员已确认/处理在线查验上报的可疑目标；数据保持保留状态
      await env.DB.prepare("UPDATE uploads SET keep = 1 WHERE id = ?")
        .bind(Number(payload.upload_id || 0))
        .run();
    } else {
      return bad("未知的请示类型", 400, "unknown_kind");
    }
    await env.DB.prepare(
      "UPDATE requests SET status='approved', decided_by=?, decision_note=?, decided_at=? WHERE id=?"
    )
      .bind(user.id, note, now, id)
      .run();
    return json({ ok: true, status: "approved" });
  }

  return bad("接口不存在", 404, "not_found");
}

async function handleAdmin(request, env, user, path) {
  // 添加账号
  if (path === "/api/admin/users") {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    if (!can(user, "manage_accounts")) return bad("没有账号管理权限", 403, "forbidden");
    let body;
    try {
      body = await request.json();
    } catch {
      return bad("请求格式错误");
    }
    const username = String(body?.username ?? "").trim();
    const password = String(body?.password ?? "");
    const displayName = cleanStr(body?.display_name, 40) || username;
    if (!validUsername(username)) return bad("用户名需为 3–20 位字母、数字或下划线");
    if (!validPassword(password)) return bad("密码长度需为 6–128 位");
    if (await findUserByUsername(env, username)) return bad("用户名已被使用", 409, "username_taken");
    const hash = await hashPassword(password);
    const result = await env.DB.prepare(
      "INSERT INTO users (username, password_hash, display_name, role, title, perms, created_at) VALUES (?, ?, ?, 'member', '', '[]', ?)"
    )
      .bind(username, hash, displayName, new Date().toISOString())
      .run();
    const newUser = await findUserById(env, result.meta.last_row_id);
    return json(
      {
        ok: true,
        user: {
          id: newUser.id,
          username: newUser.username,
          display_name: newUser.display_name,
          role: newUser.role,
          title: newUser.title,
          created_at: newUser.created_at,
        },
      },
      201
    );
  }

  // 删除账号
  let m = path.match(/^\/api\/admin\/users\/(\d+)$/);
  if (m) {
    if (request.method !== "DELETE") return bad("方法不允许", 405, "method_not_allowed");
    if (!can(user, "manage_accounts")) return bad("没有账号管理权限", 403, "forbidden");
    const id = Number(m[1]);
    const target = await findUserById(env, id);
    if (!target) return bad("账号不存在", 404, "not_found");
    if (target.role === "system") return bad("不能删除最高级用户", 403, "forbidden");
    if (target.id === user.id) return bad("不能删除自己的账号", 400, "bad_request");
    // 清理该成员上传的文件（B2 对象存储版本 + 旧 KV 分块 + D1 记录）
    try {
      const { results: ups } = await env.DB.prepare(
        "SELECT object_key, chunks, storage, remote_id FROM uploads WHERE user_id = ?"
      )
        .bind(id)
        .all();
      const cfg = getB2Config(env);
      for (const up of ups || []) {
        if (up.storage === "b2" || up.remote_id) {
          if (cfg) await b2PurgeKey(cfg, up.object_key);
        } else if (env.UPLOADS) {
          for (let i = 0; i < (up.chunks || 1); i++) {
            await env.UPLOADS.delete(`${up.object_key}.part${i}`);
          }
        }
      }
    } catch (e) {
      /* 清理失败不阻塞账号删除 */
    }
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id),
      env.DB.prepare("DELETE FROM devices WHERE user_id = ?").bind(id),
      env.DB.prepare("DELETE FROM uploads WHERE user_id = ?").bind(id),
      env.DB.prepare("DELETE FROM messages WHERE sender_id = ? OR recipient_id = ?").bind(id, id),
      env.DB.prepare("UPDATE targets SET assigned_to = NULL WHERE assigned_to = ?").bind(id),
      env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id),
    ]);
    return json({ ok: true });
  }

  // 重置密码
  m = path.match(/^\/api\/admin\/users\/(\d+)\/password$/);
  if (m) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    if (!can(user, "manage_accounts")) return bad("没有账号管理权限", 403, "forbidden");
    const id = Number(m[1]);
    const target = await findUserById(env, id);
    if (!target) return bad("账号不存在", 404, "not_found");
    if (target.role === "system") return bad("不能重置最高级用户的密码", 403, "forbidden");
    let body;
    try {
      body = await request.json();
    } catch {
      return bad("请求格式错误");
    }
    const newPassword = String(body?.new_password ?? "");
    if (!validPassword(newPassword)) return bad("密码长度需为 6–128 位");
    const hash = await hashPassword(newPassword);
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(hash, id),
      env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id),
    ]);
    return json({ ok: true });
  }

  return bad("接口不存在", 404, "not_found");
}

async function handleSystem(request, env, user, path, url) {
  if (path === "/api/settings") {
    if (request.method !== "GET") return bad("方法不允许", 405, "method_not_allowed");
    return json({ ok: true, settings: await getSettings(env) });
  }

  if (path === "/api/system/settings") {
    if (request.method !== "PUT") return bad("方法不允许", 405, "method_not_allowed");
    if (!can(user, "edit_homepage")) return bad("没有修改首页的权限", 403, "forbidden");
    let body;
    try {
      body = await request.json();
    } catch {
      return bad("请求格式错误");
    }
    const statements = [];
    for (const key of SETTING_KEYS) {
      if (body?.[key] === undefined) continue;
      let value = String(body[key] ?? "").trim();
      if (key === "project_start" || key === "project_end") {
        value = value.slice(0, 10);
        if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
          return bad("日期格式应为 YYYY-MM-DD");
        }
      } else {
        value = value.slice(0, SETTING_MAX_LEN[key]);
      }
      statements.push(
        env.DB.prepare(
          "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        ).bind(key, value)
      );
    }
    if (statements.length) await env.DB.batch(statements);
    return json({ ok: true, settings: await getSettings(env) });
  }

  // 任命角色 / 自定义头衔 / 赋权
  let m = path.match(/^\/api\/system\/users\/(\d+)\/(role|title|perms)$/);
  if (m) {
    if (request.method !== "PUT") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(m[1]);
    const field = m[2];
    const permNeeded =
      field === "perms" ? "grant_perms" : "appoint_roles";
    if (!can(user, permNeeded)) return bad("没有该权限", 403, "forbidden");
    const target = await findUserById(env, id);
    if (!target) return bad("账号不存在", 404, "not_found");
    if (target.role === "system") {
      // 最高级用户：仅允许本人修改自己的自定义头衔；角色与权限不可修改
      if (field !== "title" || user.role !== "system" || target.id !== user.id) {
        return bad("不能修改最高级用户的角色/权限", 403, "forbidden");
      }
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return bad("请求格式错误");
    }

    if (field === "role") {
      const role = String(body?.role ?? "");
      if (!["admin", "researcher", "member"].includes(role)) return bad("角色无效");
      await env.DB.prepare("UPDATE users SET role = ? WHERE id = ?").bind(role, id).run();
      return json({ ok: true });
    }
    if (field === "title") {
      const title = cleanStr(body?.title, 40);
      await env.DB.prepare("UPDATE users SET title = ? WHERE id = ?").bind(title, id).run();
      return json({ ok: true });
    }
    if (field === "perms") {
      const arr = Array.isArray(body?.perms) ? body.perms : [];
      const perms = [...new Set(arr.filter((p) => ALL_PERMS.includes(p)))];
      await env.DB.prepare("UPDATE users SET perms = ? WHERE id = ?")
        .bind(JSON.stringify(perms), id)
        .run();
      return json({ ok: true, perms });
    }
  }

  return bad("接口不存在", 404, "not_found");
}

// ---------- 数据上传（Backblaze B2 对象存储；旧 KV 分块仅作历史兼容） ----------

const UPLOAD_CHUNK_SIZE = 20 * 1024 * 1024; // 旧版 KV 单块 20 MB
const UPLOAD_MAX_TOTAL = 50 * 1024 * 1024; // 旧版接口单次总计上限
const UPLOAD_MAX_FILES = 10;
const UPLOAD_RETENTION_DAYS = 15; // 默认保留 15 天，到期自动删除；获长期保存批准的文件除外
const B2_MAX_FILE_SIZE = 5 * 1024 * 1024 * 1024; // 单文件上限 5 GB（B2 单次 PUT 上限）
const B2_PRESIGN_TTL = 1800; // 预签名上传链接有效期（秒）

function sanitizeFilename(name) {
  let base = String(name || "file").split(/[\\/]/).pop() || "file";
  base = base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120) || "file";
  return base;
}

function normalizeBandInput(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s || s === "auto" || s === "自动") return "";
  if (["u", "g", "r", "i", "z"].includes(s)) return s;
  return "";
}

function uploadMetaFromBody(body) {
  return {
    ra: cleanStr(body?.ra, 40),
    dec: cleanStr(body?.dec, 40),
    band: normalizeBandInput(body?.band),
  };
}

function getB2Config(env) {
  const keyId = env.B2_KEY_ID;
  const secret = env.B2_APP_KEY;
  const bucket = env.B2_BUCKET;
  const region = env.B2_REGION || "us-west-004";
  if (!keyId || !secret || !bucket) return null;
  return {
    keyId,
    secret,
    bucket,
    region,
    bucketId: env.B2_BUCKET_ID || "",
    endpoint: env.B2_ENDPOINT || `https://s3.${region}.backblazeb2.com`,
  };
}

function b2ObjectUrl(cfg, key) {
  return `${cfg.endpoint}/${encodeURIComponent(cfg.bucket)}/${key
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}

function b2Aws(cfg) {
  return new AwsClient({
    accessKeyId: cfg.keyId,
    secretAccessKey: cfg.secret,
    service: "s3",
    region: cfg.region,
    retries: 1,
  });
}

// B2 原生 API（用于按 fileId 彻底删除版本、查询 fileId）
let _b2AuthCache = null;
async function b2Authorize(cfg) {
  if (
    _b2AuthCache &&
    _b2AuthCache.keyId === cfg.keyId &&
    _b2AuthCache.expiresAt > Date.now() + 60000
  ) {
    return _b2AuthCache;
  }
  const basic = btoa(`${cfg.keyId}:${cfg.secret}`);
  const res = await fetch("https://api.backblazeb2.com/b2api/v3/b2_authorize_account", {
    headers: { Authorization: `Basic ${basic}` },
  });
  if (!res.ok) throw new Error(`b2_authorize_account ${res.status}`);
  const data = await res.json();
  _b2AuthCache = {
    keyId: cfg.keyId,
    token: data.authorizationToken,
    apiUrl: data.apiInfo.storageApi.apiUrl,
    expiresAt: Date.now() + 12 * 3600 * 1000,
  };
  return _b2AuthCache;
}

async function b2Native(cfg, apiPath, body) {
  const auth = await b2Authorize(cfg);
  const res = await fetch(`${auth.apiUrl}/b2api/v3/${apiPath}`, {
    method: "POST",
    headers: { Authorization: auth.token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`b2 ${apiPath} ${res.status}: ${data.code || ""} ${data.message || ""}`);
  }
  return data;
}

async function b2ListVersions(cfg, key) {
  if (!cfg.bucketId) return [];
  const all = [];
  let startFileName = null;
  for (let page = 0; page < 20; page++) {
    const body = { bucketId: cfg.bucketId, prefix: key, maxFileCount: 100 };
    if (startFileName) body.startFileName = startFileName;
    const data = await b2Native(cfg, "b2_list_file_versions", body);
    for (const f of data.files || []) {
      if (f.fileName === key) all.push(f);
    }
    if (!data.nextFileName) break;
    startFileName = data.nextFileName;
  }
  return all;
}

// 彻底删除某个 key 的所有版本（含隐藏标记），避免 B2 版本残留继续占用空间
async function b2PurgeKey(cfg, key) {
  const versions = await b2ListVersions(cfg, key);
  let n = 0;
  for (const v of versions) {
    await b2Native(cfg, "b2_delete_file_version", { fileName: v.fileName, fileId: v.fileId });
    n += 1;
  }
  return n;
}

async function b2FindFileId(cfg, key) {
  if (!cfg.bucketId) return null;
  const data = await b2Native(cfg, "b2_list_file_names", {
    bucketId: cfg.bucketId,
    prefix: key,
    maxFileCount: 100,
  });
  const hit = (data.files || []).find((f) => f.fileName === key);
  return hit ? hit.fileId : null;
}

async function b2PutBuffer(cfg, key, buf, contentType) {
  const aws = b2Aws(cfg);
  const res = await aws.fetch(b2ObjectUrl(cfg, key), {
    method: "PUT",
    headers: { "content-type": contentType || "application/octet-stream" },
    body: buf,
  });
  if (!res.ok) throw new Error(`b2 put ${res.status}`);
  return b2FindFileId(cfg, key);
}

function newUploadKey(userId, filename) {
  return `u${userId}/${Date.now()}-${bytesToHex(
    crypto.getRandomValues(new Uint8Array(8))
  )}-${filename}`;
}

// 申请预签名直传地址（浏览器直接把文件传到 B2，不受 Worker 请求体与内存限制）
async function handleB2Presign(request, env, user) {
  const cfg = getB2Config(env);
  if (!cfg) return bad("对象存储服务未配置", 503, "storage_not_configured");
  let body;
  try {
    body = await request.json();
  } catch {
    return bad("请求格式错误");
  }
  const filename = sanitizeFilename(body?.filename);
  const size = Number(body?.size || 0);
  const contentType = cleanStr(body?.content_type, 100) || "application/octet-stream";
  const note = cleanStr(body?.note, 500);
  if (!filename) return bad("文件名无效");
  if (!Number.isFinite(size) || size <= 0) return bad("文件大小无效");
  if (size > B2_MAX_FILE_SIZE) return bad("单个文件不能超过 5 GB");
  const key = newUploadKey(user.id, filename);
  const aws = b2Aws(cfg);
  const signed = await aws.sign(`${b2ObjectUrl(cfg, key)}?X-Amz-Expires=${B2_PRESIGN_TTL}`, {
    method: "PUT",
    headers: { "content-type": contentType },
    aws: { signQuery: true },
  });
  return json({
    ok: true,
    upload: {
      key,
      url: signed.url,
      method: "PUT",
      headers: { "Content-Type": contentType },
      filename,
      size,
      content_type: contentType,
      note,
      expires_in: B2_PRESIGN_TTL,
    },
  });
}

// 直传完成后登记元数据（校验对象确实存在且大小一致）
async function handleB2Complete(request, env, user) {
  const cfg = getB2Config(env);
  if (!cfg) return bad("对象存储服务未配置", 503, "storage_not_configured");
  let body;
  try {
    body = await request.json();
  } catch {
    return bad("请求格式错误");
  }
  const key = String(body?.key || "");
  if (!/^u\d+\/\d+-[0-9a-f]+-.+$/.test(key) || !key.startsWith(`u${user.id}/`) || key.length > 600) {
    return bad("文件标识无效");
  }
  const filename = sanitizeFilename(body?.filename);
  const contentType = cleanStr(body?.content_type, 100) || "application/octet-stream";
  const note = cleanStr(body?.note, 500);
  const meta = uploadMetaFromBody(body);
  const expectedSize = Number(body?.size || 0);
  const existing = await env.DB.prepare("SELECT id FROM uploads WHERE object_key = ?").bind(key).first();
  if (existing) return bad("该文件已登记", 409, "conflict");
  const aws = b2Aws(cfg);
  let head = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    head = await aws.fetch(b2ObjectUrl(cfg, key), { method: "HEAD" });
    if (head.ok) break;
    await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
  if (!head || !head.ok) return bad("未找到已上传的文件，请重新上传");
  const actualSize = Number(head.headers.get("content-length") || 0);
  if (actualSize <= 0 || actualSize > B2_MAX_FILE_SIZE) {
    await b2PurgeKey(cfg, key).catch(() => {});
    return bad(actualSize > B2_MAX_FILE_SIZE ? "单个文件不能超过 5 GB" : "上传的文件为空");
  }
  if (expectedSize && actualSize !== expectedSize) {
    await b2PurgeKey(cfg, key).catch(() => {});
    return bad("上传文件大小不一致，请重新上传");
  }
  let fileId = await b2FindFileId(cfg, key);
  if (!fileId) {
    await new Promise((r) => setTimeout(r, 600));
    fileId = await b2FindFileId(cfg, key);
  }
  if (!fileId) {
    await b2PurgeKey(cfg, key).catch(() => {});
    return bad("未找到已上传的文件，请重新上传");
  }
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    "INSERT INTO uploads (user_id, object_key, filename, size, content_type, chunks, note, created_at, storage, remote_id, ra, dec, band) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'b2', ?, ?, ?, ?)"
  )
    .bind(
      user.id,
      key,
      filename,
      actualSize,
      contentType,
      note,
      now,
      fileId,
      meta.ra,
      meta.dec,
      meta.band
    )
    .run();
  const uploadId = result.meta.last_row_id;
  try {
    await enqueueDataCheck(env, {
      upload_id: uploadId,
      object_key: key,
      filename,
      size: actualSize,
      content_type: contentType,
      note,
      owner_id: user.id,
      band: meta.band,
      ra: meta.ra,
      dec: meta.dec,
      created_at: now,
    });
  } catch (e) {
    console.error("enqueue data check failed", e && e.message ? e.message : e);
  }
  return json(
    {
      ok: true,
      upload: {
        id: uploadId,
        filename,
        size: actualSize,
        content_type: contentType,
        note,
        created_at: now,
        ra: meta.ra,
        dec: meta.dec,
        band: meta.band,
      },
    },
    201
  );
}

async function handleUploads(request, env, user, path) {
  if (path === "/api/uploads/presign") {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    return handleB2Presign(request, env, user);
  }
  if (path === "/api/uploads/complete") {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    return handleB2Complete(request, env, user);
  }
  if (path === "/api/uploads") {
    if (request.method === "GET") {
      const { results } = await env.DB.prepare(
        `SELECT u.id, u.filename, u.size, u.content_type, u.note, u.created_at, u.keep,
                u.ra, u.dec, u.band,
                (SELECT r.status FROM requests r
                  WHERE r.kind = 'keep_upload' AND r.ref_id = u.id
                  ORDER BY r.id DESC LIMIT 1) AS keep_request_status,
                (SELECT c.status FROM data_checks c
                  WHERE c.upload_id = u.id OR c.object_key = u.object_key
                  ORDER BY c.id DESC LIMIT 1) AS verify_status
           FROM uploads u
          WHERE u.user_id = ?
          ORDER BY u.id DESC LIMIT 100`
      )
        .bind(user.id)
        .all();
      const uploads = (results || []).map((r) => ({
        ...r,
        keep: r.keep ? 1 : 0,
        expires_at: r.keep
          ? null
          : new Date(Date.parse(r.created_at) + UPLOAD_RETENTION_DAYS * 86400000).toISOString(),
      }));
      return json({ ok: true, uploads, retention_days: UPLOAD_RETENTION_DAYS });
    }
    if (request.method === "POST") {
      const cfg = getB2Config(env);
      if (!cfg && !env.UPLOADS) return bad("上传存储服务未配置", 503, "storage_not_configured");
      const ct = (request.headers.get("content-type") || "").toLowerCase();
      if (!ct.startsWith("multipart/form-data")) return bad("请使用表单上传文件");
      let form;
      try {
        form = await request.formData();
      } catch {
        return bad("上传数据解析失败");
      }
      const files = [...form.getAll("files"), ...form.getAll("file")].filter(
        (f) => f && typeof f === "object" && typeof f.arrayBuffer === "function" && f.name
      );
      if (!files.length) return bad("请选择要上传的文件");
      if (files.length > UPLOAD_MAX_FILES) return bad(`一次最多上传 ${UPLOAD_MAX_FILES} 个文件`);
      const note = cleanStr(form.get("note"), 500);
      const meta = uploadMetaFromBody({
        ra: form.get("ra"),
        dec: form.get("dec"),
        band: form.get("band"),
      });
      let total = 0;
      for (const f of files) total += f.size || 0;
      if (total <= 0) return bad("上传的文件为空");
      if (total > UPLOAD_MAX_TOTAL) return bad("单次上传总大小不能超过 50 MB；大文件请使用网页上传");

      const saved = [];
      const now = new Date().toISOString();
      for (const f of files) {
        if (!f.size) continue;
        const filename = sanitizeFilename(f.name);
        const buf = new Uint8Array(await f.arrayBuffer());
        const contentType = f.type || "application/octet-stream";
        if (cfg) {
          const key = newUploadKey(user.id, filename);
          let fileId = null;
          try {
            fileId = await b2PutBuffer(cfg, key, buf, contentType);
          } catch (e) {
            return bad("上传到存储服务失败，请稍后重试", 502, "storage_error");
          }
          if (!fileId) return bad("上传到存储服务失败，请稍后重试", 502, "storage_error");
          const result = await env.DB.prepare(
            "INSERT INTO uploads (user_id, object_key, filename, size, content_type, chunks, note, created_at, storage, remote_id, ra, dec, band) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'b2', ?, ?, ?, ?)"
          )
            .bind(
              user.id,
              key,
              filename,
              buf.length,
              contentType,
              note,
              now,
              fileId,
              meta.ra,
              meta.dec,
              meta.band
            )
            .run();
          const uploadId = result.meta.last_row_id;
          saved.push({
            id: uploadId,
            filename,
            size: buf.length,
            content_type: contentType,
            note,
            created_at: now,
            ra: meta.ra,
            dec: meta.dec,
            band: meta.band,
            object_key: key,
            _check: true,
          });
        } else {
          const key = `uploads/u${user.id}/${Date.now()}-${bytesToHex(
            crypto.getRandomValues(new Uint8Array(6))
          )}-${filename}`;
          const chunkCount = Math.max(1, Math.ceil(buf.length / UPLOAD_CHUNK_SIZE));
          for (let i = 0; i < chunkCount; i++) {
            const part = buf.slice(i * UPLOAD_CHUNK_SIZE, (i + 1) * UPLOAD_CHUNK_SIZE);
            await env.UPLOADS.put(`${key}.part${i}`, part.buffer, {
              metadata: { userId: user.id, filename, part: i },
            });
          }
          const result = await env.DB.prepare(
            "INSERT INTO uploads (user_id, object_key, filename, size, content_type, chunks, note, created_at, storage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'kv')"
          )
            .bind(user.id, key, filename, buf.length, contentType, chunkCount, note, now)
            .run();
          saved.push({
            id: result.meta.last_row_id,
            filename,
            size: buf.length,
            content_type: contentType,
            note,
            created_at: now,
          });
        }
      }
      if (!saved.length) return bad("上传的文件为空");
      for (const s of saved) {
        if (!s._check) continue;
        try {
          await enqueueDataCheck(env, {
            upload_id: s.id,
            object_key: s.object_key,
            filename: s.filename,
            size: s.size,
            content_type: s.content_type,
            note: s.note,
            owner_id: user.id,
            band: s.band,
            ra: s.ra,
            dec: s.dec,
            created_at: s.created_at,
          });
        } catch (e) {
          console.error("enqueue data check failed", e && e.message ? e.message : e);
        }
      }
      return json(
        {
          ok: true,
          uploads: saved.map(({ object_key, _check, ...rest }) => rest),
        },
        201
      );
    }
    return bad("方法不允许", 405, "method_not_allowed");
  }

  // 申请长期保存（提交给管理员或超级管理员审批）
  const km = path.match(/^\/api\/uploads\/(\d+)\/keep-request$/);
  if (km) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const rec = await env.DB.prepare("SELECT * FROM uploads WHERE id = ?").bind(Number(km[1])).first();
    if (!rec) return bad("文件不存在", 404, "not_found");
    if (rec.user_id !== user.id && user.role !== "system" && user.role !== "admin") {
      return bad("无权操作该文件", 403, "forbidden");
    }
    if (rec.keep) return bad("该文件已获长期保存");
    let body;
    try {
      body = await request.json();
    } catch {
      return bad("请求格式错误");
    }
    const reason = cleanStr(body?.reason, 500);
    if (!reason) return bad("请填写长期保存的理由");
    const pending = await env.DB.prepare(
      "SELECT id FROM requests WHERE kind = 'keep_upload' AND ref_id = ? AND status = 'pending'"
    )
      .bind(rec.id)
      .first();
    if (pending) return bad("该文件已有待审批的长期保存申请，请耐心等待", 409, "already_pending");
    const payload = { upload_id: rec.id, filename: rec.filename, size: rec.size };
    const result = await env.DB.prepare(
      "INSERT INTO requests (kind, title, body, payload, requested_by, status, created_at, ref_id) VALUES ('keep_upload', ?, ?, ?, ?, 'pending', ?, ?)"
    )
      .bind(
        `长期保存申请：${rec.filename}`,
        reason,
        JSON.stringify(payload),
        user.id,
        new Date().toISOString(),
        rec.id
      )
      .run();
    return json({ ok: true, id: result.meta.last_row_id }, 201);
  }

  // 下载
  const dm = path.match(/^\/api\/uploads\/(\d+)\/download$/);
  if (dm) {
    if (request.method !== "GET") return bad("方法不允许", 405, "method_not_allowed");
    const rec = await env.DB.prepare("SELECT * FROM uploads WHERE id = ?").bind(Number(dm[1])).first();
    if (!rec) return bad("文件不存在", 404, "not_found");
    if (rec.user_id !== user.id && user.role !== "system") {
      return bad("无权访问该文件", 403, "forbidden");
    }
    if (rec.storage === "b2" || rec.remote_id) {
      const cfg = getB2Config(env);
      if (!cfg) return bad("对象存储服务未配置", 503, "storage_not_configured");
      const aws = b2Aws(cfg);
      const range = request.headers.get("range");
      const upstream = await aws.fetch(b2ObjectUrl(cfg, rec.object_key), {
        method: "GET",
        headers: range ? { range } : undefined,
      });
      if (!upstream.ok && upstream.status !== 206) return bad("读取文件失败", 502, "upstream_error");
      const headers = new Headers();
      headers.set("Content-Type", rec.content_type || "application/octet-stream");
      headers.set(
        "Content-Length",
        upstream.headers.get("content-length") || String(rec.size || 0)
      );
      const cr = upstream.headers.get("content-range");
      if (cr) headers.set("Content-Range", cr);
      headers.set("Accept-Ranges", "bytes");
      headers.set(
        "Content-Disposition",
        `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(rec.filename)}`
      );
      headers.set("Cache-Control", "private, no-store");
      return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
    }
    if (!env.UPLOADS) return bad("上传存储服务未配置", 503, "storage_not_configured");
    const totalChunks = rec.chunks || 1;
    let idx = 0;
    const stream = new ReadableStream({
      async pull(controller) {
        if (idx >= totalChunks) {
          controller.close();
          return;
        }
        const ab = await env.UPLOADS.get(`${rec.object_key}.part${idx}`, "arrayBuffer");
        idx += 1;
        if (!ab) {
          controller.error(new Error("missing upload chunk"));
          return;
        }
        controller.enqueue(new Uint8Array(ab));
      },
    });
    const headers = new Headers();
    headers.set("Content-Type", rec.content_type || "application/octet-stream");
    headers.set("Content-Length", String(rec.size || 0));
    headers.set(
      "Content-Disposition",
      `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(rec.filename)}`
    );
    headers.set("Cache-Control", "private, no-store");
    return new Response(stream, { status: 200, headers });
  }

  // 删除
  const m = path.match(/^\/api\/uploads\/(\d+)$/);
  if (m) {
    if (request.method !== "DELETE") return bad("方法不允许", 405, "method_not_allowed");
    const rec = await env.DB.prepare("SELECT * FROM uploads WHERE id = ?").bind(Number(m[1])).first();
    if (!rec) return bad("文件不存在", 404, "not_found");
    if (rec.user_id !== user.id && user.role !== "system") {
      return bad("无权删除该文件", 403, "forbidden");
    }
    if (rec.storage === "b2" || rec.remote_id) {
      const cfg = getB2Config(env);
      if (!cfg) return bad("对象存储服务未配置", 503, "storage_not_configured");
      try {
        await b2PurgeKey(cfg, rec.object_key);
      } catch (e) {
        return bad("删除云端文件失败，请稍后重试", 502, "storage_error");
      }
    } else {
      const totalChunks = rec.chunks || 1;
      if (env.UPLOADS) {
        for (let i = 0; i < totalChunks; i++) {
          await env.UPLOADS.delete(`${rec.object_key}.part${i}`);
        }
      }
    }
    await purgeChecksForUpload(env, rec);
    await env.DB.prepare("DELETE FROM uploads WHERE id = ?").bind(rec.id).run();
    return json({ ok: true });
  }

  return bad("接口不存在", 404, "not_found");
}

// ---------- 新闻管理（仅超级管理员） ----------

const NEWS_IMAGE_MAX = 10 * 1024 * 1024; // 单张图片 10 MB
const NEWS_FILE_MAX = 30 * 1024 * 1024; // 单个附件 30 MB
const NEWS_IMAGE_TYPES = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
};

function newsPlainText(md) {
  return String(md || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/[#>*_`~-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function newsExcerpt(md, max = 120) {
  const text = newsPlainText(md);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function normalizeNewsSlug(raw) {
  let slug = String(raw ?? "").trim().toLowerCase();
  if (!slug) return "";
  if (!slug.startsWith("news-")) slug = `news-${slug}`;
  slug = slug
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.slice(0, 80);
}

function validNewsSlug(slug) {
  return /^news-[a-z0-9][a-z0-9-]{1,70}$/.test(slug);
}

async function suggestNewsSlug(env) {
  const now = new Date();
  const base = `news-${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  let candidate = base;
  for (let n = 2; n < 100; n++) {
    const row = await env.DB.prepare("SELECT id FROM news WHERE slug = ?").bind(candidate).first();
    if (!row) return candidate;
    candidate = `${base}-${n}`;
  }
  return `${base}-${Date.now().toString(36)}`;
}

function normalizeNewsDate(raw) {
  const s = String(raw || "").trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-${String(
    now.getUTCDate()
  ).padStart(2, "0")}`;
}

function parseNewsAttachments(raw) {
  let arr = raw;
  if (!Array.isArray(arr)) {
    try {
      arr = JSON.parse(raw || "[]");
    } catch {
      arr = [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const key = String(item.key || "");
    if (!/^nfa-[a-z0-9]+-[a-f0-9]+$/.test(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      name: sanitizeFilename(item.name || "附件"),
      size: Number(item.size) || 0,
      type: String(item.type || "application/octet-stream").slice(0, 100),
    });
    if (out.length >= 20) break;
  }
  return out;
}

function extractNewsImageKeys(md) {
  const keys = new Set();
  const re = /\/api\/news\/media\/(nimg-[a-z0-9]+-[a-f0-9]+\.[a-z0-9]+)/g;
  let m;
  while ((m = re.exec(String(md || "")))) keys.add(m[1]);
  return [...keys];
}

function newsRowShape(row) {
  const attachments = parseNewsAttachments(row.attachments);
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    summary: row.summary || newsExcerpt(row.content_md, 140),
    content_md: row.content_md || "",
    attachments,
    author: row.author || "CASCN",
    published_at: row.published_at,
    is_published: row.is_published ? 1 : 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
    url: `https://cascn.us.ci/${row.slug}`,
  };
}

async function purgeNewsKeys(env, keys) {
  const cfg = getB2Config(env);
  if (!cfg) return;
  for (const key of keys) {
    if (!key) continue;
    try {
      await b2PurgeKey(cfg, key);
    } catch (e) {
      console.error("purge news asset failed", key, e && e.message ? e.message : e);
    }
  }
}

async function readNewsBody(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return { error: bad("请求格式错误") };
  }
  const title = cleanStr(body?.title, 120);
  if (!title) return { error: bad("请填写新闻标题") };
  let slug = normalizeNewsSlug(body?.slug);
  if (!slug) slug = await suggestNewsSlug(env);
  if (!validNewsSlug(slug)) {
    return { error: bad("页面地址需以 news- 开头，只包含小写字母、数字和连字符，例如 news-202601") };
  }
  const contentMd = String(body?.content_md ?? "")
    .replace(/\r\n/g, "\n")
    .slice(0, 50000);
  if (!contentMd.trim()) return { error: bad("请填写新闻正文") };
  const summary = cleanStr(body?.summary, 300) || newsExcerpt(contentMd, 120);
  const author = cleanStr(body?.author, 40) || "CASCN";
  const publishedAt = normalizeNewsDate(body?.published_at);
  const isPublished =
    body?.is_published === false || body?.is_published === 0 || body?.is_published === "0" ? 0 : 1;
  const attachments = parseNewsAttachments(body?.attachments);
  return { title, slug, contentMd, summary, author, publishedAt, isPublished, attachments };
}

async function handleNewsAdmin(request, env, user, path) {
  if (user.role !== "system") return bad("只有超级管理员可以管理新闻", 403, "forbidden");

  if (path === "/api/admin/news") {
    if (request.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT * FROM news ORDER BY published_at DESC, id DESC"
      ).all();
      return json({ ok: true, news: (results || []).map(newsRowShape) });
    }
    if (request.method === "POST") {
      const f = await readNewsBody(request, env);
      if (f.error) return f.error;
      const exists = await env.DB.prepare("SELECT id FROM news WHERE slug = ?").bind(f.slug).first();
      if (exists) return bad("该页面地址已被使用，请换一个", 409, "slug_taken");
      const now = new Date().toISOString();
      const result = await env.DB.prepare(
        `INSERT INTO news (slug, title, summary, content_md, attachments, author, published_at, is_published, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          f.slug,
          f.title,
          f.summary,
          f.contentMd,
          JSON.stringify(f.attachments),
          f.author,
          f.publishedAt,
          f.isPublished,
          user.id,
          now,
          now
        )
        .run();
      const row = await env.DB.prepare("SELECT * FROM news WHERE id = ?")
        .bind(result.meta.last_row_id)
        .first();
      return json({ ok: true, news: newsRowShape(row) }, 201);
    }
    return bad("方法不允许", 405, "method_not_allowed");
  }

  if (path === "/api/admin/news/upload") {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const cfg = getB2Config(env);
    if (!cfg) return bad("对象存储服务未配置", 503, "storage_not_configured");
    let form;
    try {
      form = await request.formData();
    } catch {
      return bad("请求格式错误");
    }
    const kind = String(form.get("kind") || "attachment");
    const file = form.get("file");
    if (!file || typeof file === "string") return bad("请选择要上传的文件");
    const filename = sanitizeFilename(file.name || "file");
    const size = Number(file.size) || 0;
    if (!size) return bad("文件为空");

    if (kind === "image") {
      if (size > NEWS_IMAGE_MAX) return bad("单张图片不能超过 10 MB");
      const mime = String(file.type || "").toLowerCase();
      let ext = NEWS_IMAGE_TYPES[mime];
      if (!ext) {
        const m = filename.toLowerCase().match(/\.(png|jpe?g|gif|webp|avif)$/);
        if (m) ext = m[1] === "jpeg" ? "jpg" : m[1];
      }
      if (!ext) return bad("图片仅支持 PNG / JPG / GIF / WebP / AVIF 格式");
      const contentType =
        Object.keys(NEWS_IMAGE_TYPES).find((k) => NEWS_IMAGE_TYPES[k] === ext) || mime || "image/png";
      const key = `nimg-${Date.now().toString(36)}-${bytesToHex(
        crypto.getRandomValues(new Uint8Array(8))
      )}.${ext}`;
      const buf = new Uint8Array(await file.arrayBuffer());
      try {
        await b2PutBuffer(cfg, key, buf, contentType);
      } catch (e) {
        console.error("news image upload failed", e && e.message ? e.message : e);
        return bad("图片上传失败，请稍后重试", 502, "storage_error");
      }
      return json(
        {
          ok: true,
          asset: {
            key,
            name: filename,
            size,
            type: contentType,
            url: `https://cascn.us.ci/api/news/media/${key}`,
          },
        },
        201
      );
    }

    if (size > NEWS_FILE_MAX) return bad("单个附件不能超过 30 MB");
    const contentType = String(file.type || "application/octet-stream").slice(0, 100) || "application/octet-stream";
    const key = `nfa-${Date.now().toString(36)}-${bytesToHex(
      crypto.getRandomValues(new Uint8Array(8))
    )}`;
    const buf = new Uint8Array(await file.arrayBuffer());
    try {
      await b2PutBuffer(cfg, key, buf, contentType);
    } catch (e) {
      console.error("news attachment upload failed", e && e.message ? e.message : e);
      return bad("附件上传失败，请稍后重试", 502, "storage_error");
    }
    return json(
      { ok: true, asset: { key, name: filename, size, type: contentType } },
      201
    );
  }

  const m = path.match(/^\/api\/admin\/news\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    const old = await env.DB.prepare("SELECT * FROM news WHERE id = ?").bind(id).first();
    if (!old) return bad("新闻不存在", 404, "not_found");

    if (request.method === "PUT") {
      const f = await readNewsBody(request, env);
      if (f.error) return f.error;
      const clash = await env.DB.prepare("SELECT id FROM news WHERE slug = ? AND id != ?")
        .bind(f.slug, id)
        .first();
      if (clash) return bad("该页面地址已被使用，请换一个", 409, "slug_taken");
      const now = new Date().toISOString();
      await env.DB.prepare(
        `UPDATE news
            SET slug = ?, title = ?, summary = ?, content_md = ?, attachments = ?, author = ?,
                published_at = ?, is_published = ?, updated_at = ?
          WHERE id = ?`
      )
        .bind(
          f.slug,
          f.title,
          f.summary,
          f.contentMd,
          JSON.stringify(f.attachments),
          f.author,
          f.publishedAt,
          f.isPublished,
          now,
          id
        )
        .run();

      // 清理被移除的附件与不再引用的图片
      const oldAtts = parseNewsAttachments(old.attachments);
      const newAttKeys = new Set(f.attachments.map((a) => a.key));
      const removed = oldAtts.map((a) => a.key).filter((k) => !newAttKeys.has(k));
      const oldImgs = extractNewsImageKeys(old.content_md);
      const newImgs = new Set(extractNewsImageKeys(f.contentMd));
      for (const key of oldImgs) {
        if (newImgs.has(key)) continue;
        const other = await env.DB.prepare(
          "SELECT id FROM news WHERE id != ? AND content_md LIKE ? LIMIT 1"
        )
          .bind(id, `%${key}%`)
          .first();
        if (!other) removed.push(key);
      }
      if (removed.length) await purgeNewsKeys(env, removed);

      const row = await env.DB.prepare("SELECT * FROM news WHERE id = ?").bind(id).first();
      return json({ ok: true, news: newsRowShape(row) });
    }

    if (request.method === "DELETE") {
      await env.DB.prepare("DELETE FROM news WHERE id = ?").bind(id).run();
      const keys = [
        ...parseNewsAttachments(old.attachments).map((a) => a.key),
        ...extractNewsImageKeys(old.content_md),
      ];
      if (keys.length) await purgeNewsKeys(env, keys);
      return json({ ok: true });
    }
    return bad("方法不允许", 405, "method_not_allowed");
  }

  return bad("接口不存在", 404, "not_found");
}

// ---------- 在线查验（B2 数据 -> SDSS9 模板 -> 对齐 + ZOGY -> Gaia DR4 标注） ----------

const REVIEW_ROLES = ["system", "admin", "researcher"];

function isReviewerUser(user) {
  return !!user && (REVIEW_ROLES.includes(user.role) || can(user, "review_data"));
}

function verifySecretOk(request, env) {
  const secret = String(env.VERIFY_SHARED_SECRET || "");
  const got = String(request.headers.get("X-Verify-Secret") || "");
  if (!secret || !got || secret.length !== got.length) return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i++) diff |= secret.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

async function b2ListAllFiles(cfg) {
  if (!cfg || !cfg.bucketId) return [];
  const out = [];
  let startFileName = null;
  for (let page = 0; page < 30; page++) {
    const body = { bucketId: cfg.bucketId, maxFileCount: 1000 };
    if (startFileName) body.startFileName = startFileName;
    const data = await b2Native(cfg, "b2_list_file_names", body);
    out.push(...(data.files || []));
    if (!data.nextFileName) break;
    startFileName = data.nextFileName;
  }
  return out;
}

async function b2PresignGet(cfg, key, expires = 3600) {
  const aws = b2Aws(cfg);
  const signed = await aws.sign(`${b2ObjectUrl(cfg, key)}?X-Amz-Expires=${expires}`, {
    method: "GET",
    aws: { signQuery: true },
  });
  return signed.url;
}

async function triggerVerifyWorkflow(env, checkId) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) {
    return { ok: false, error: "尚未配置云端处理触发（GITHUB_TOKEN / GITHUB_REPO）" };
  }
  const workflow = env.GITHUB_WORKFLOW || "verify-data.yml";
  const apiUrl = `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${encodeURIComponent(
    workflow
  )}/dispatches`;
  try {
    const res = await fetch(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "cascn-member",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ref: env.GITHUB_REF || "main",
        inputs: { check_id: String(checkId) },
      }),
    });
    if (res.status === 204) return { ok: true };
    const text = (await res.text().catch(() => "")).slice(0, 240);
    return { ok: false, error: `GitHub 触发失败（HTTP ${res.status}）${text ? `：${text}` : ""}` };
  } catch (e) {
    return { ok: false, error: `GitHub 触发异常：${e && e.message ? e.message : e}` };
  }
}

async function enqueueDataCheck(env, info) {
  if (!info || !info.object_key) return null;
  const existing = await env.DB.prepare("SELECT * FROM data_checks WHERE object_key = ?")
    .bind(info.object_key)
    .first();
  if (existing) return existing;
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `INSERT INTO data_checks
       (upload_id, object_key, filename, size, content_type, note, owner_id, band, ra, dec, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`
  )
    .bind(
      info.upload_id || null,
      info.object_key,
      sanitizeFilename(info.filename || filenameFromUploadKey(info.object_key)),
      Number(info.size) || 0,
      cleanStr(info.content_type, 100) || "application/octet-stream",
      cleanStr(info.note, 500),
      info.owner_id || null,
      normalizeBandInput(info.band),
      cleanStr(info.ra, 40),
      cleanStr(info.dec, 40),
      info.created_at || now
    )
    .run();
  const checkId = result.meta.last_row_id;
  const trig = await triggerVerifyWorkflow(env, checkId);
  if (!trig.ok) {
    await env.DB.prepare("UPDATE data_checks SET error = ? WHERE id = ?")
      .bind(`启动云端处理失败：${trig.error}`.slice(0, 500), checkId)
      .run();
  }
  return env.DB.prepare("SELECT * FROM data_checks WHERE id = ?").bind(checkId).first();
}

function filenameFromUploadKey(key) {
  const base = String(key || "").split("/").pop() || "file";
  const m = base.match(/^\d+-[0-9a-f]+-(.+)$/i);
  return sanitizeFilename(m ? m[1] : base);
}

async function purgeChecksForUpload(env, rec) {
  const cfg = getB2Config(env);
  const { results } = await env.DB.prepare(
    "SELECT id, result_key, result_products FROM data_checks WHERE upload_id = ? OR object_key = ?"
  )
    .bind(rec.id, rec.object_key)
    .all();
  for (const c of results || []) {
    await purgeCheckAssets(cfg, c);
    await env.DB.prepare("DELETE FROM data_checks WHERE id = ?").bind(c.id).run();
  }
}

const VERIFY_PRODUCT_KINDS = ["science", "template", "difference"];

function parseCheckMeta(raw) {
  try {
    const obj = JSON.parse(raw || "{}");
    return obj && typeof obj === "object" ? obj : {};
  } catch {
    return {};
  }
}

function parseCheckProducts(raw) {
  let obj = {};
  try {
    obj = JSON.parse(raw || "{}");
  } catch {
    obj = {};
  }
  const out = {};
  if (obj && typeof obj === "object") {
    for (const kind of VERIFY_PRODUCT_KINDS) {
      if (typeof obj[kind] === "string" && obj[kind]) out[kind] = obj[kind];
    }
  }
  return out;
}

function checkAssetKeys(rec) {
  const keys = [];
  if (rec && rec.result_key) keys.push(rec.result_key);
  const products = parseCheckProducts(rec && rec.result_products);
  for (const kind of VERIFY_PRODUCT_KINDS) {
    if (products[kind]) keys.push(products[kind]);
  }
  return [...new Set(keys)];
}

async function purgeCheckAssets(cfg, rec) {
  if (!cfg || !rec) return;
  for (const key of checkAssetKeys(rec)) {
    try {
      await b2PurgeKey(cfg, key);
    } catch (e) {
      console.error("purge check asset failed", rec.id, key, e && e.message ? e.message : e);
    }
  }
}

async function handleVerifyInternal(request, env, url) {
  const path = url.pathname;
  if (!env.VERIFY_SHARED_SECRET) {
    return bad("在线查验处理密钥未配置", 503, "verify_not_configured");
  }
  if (!verifySecretOk(request, env)) return bad("无权访问内部查验接口", 403, "forbidden");

  if (path === "/api/verify/internal/gaia-cache") {
    if (!env.UPLOADS) return bad("缓存服务未配置", 503, "cache_not_configured");
    const cacheKeyFromParams = (raRaw, decRaw, radRaw) => {
      const ra = Number(raRaw);
      const dec = Number(decRaw);
      const radius = Number(radRaw);
      if (![ra, dec, radius].every(Number.isFinite)) return null;
      if (radius <= 0 || radius > 15) return null;
      return `gaia:v2:${ra.toFixed(2)}:${dec.toFixed(2)}:${radius.toFixed(2)}`;
    };
    if (request.method === "GET") {
      const key = cacheKeyFromParams(
        url.searchParams.get("ra"),
        url.searchParams.get("dec"),
        url.searchParams.get("radius")
      );
      if (!key) return bad("缓存查询参数无效");
      let cached = null;
      try {
        cached = await env.UPLOADS.get(key, "json");
      } catch {
        cached = null;
      }
      if (cached && Array.isArray(cached.stars) && cached.stars.length) {
        return json({
          ok: true,
          hit: true,
          release: cleanStr(cached.release || "DR4", 8),
          stars: cached.stars,
        });
      }
      return json({ ok: true, hit: false });
    }
    if (request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return bad("缓存写入格式错误");
      }
      const key = cacheKeyFromParams(body?.ra, body?.dec, body?.radius);
      if (!key) return bad("缓存写入参数无效");
      const release = String(body?.release || "DR4").toUpperCase() === "DR3" ? "DR3" : "DR4";
      const rawStars = Array.isArray(body?.stars) ? body.stars : null;
      if (!rawStars || !rawStars.length || rawStars.length > 5000) {
        return bad("Gaia 星表为空或超出缓存上限");
      }
      const stars = [];
      for (const s of rawStars) {
        const ra = Number(s?.ra);
        const dec = Number(s?.dec);
        const mag = Number(s?.mag);
        if (!Number.isFinite(ra) || !Number.isFinite(dec) || !Number.isFinite(mag)) continue;
        stars.push({
          source_id: cleanStr(s?.source_id, 40),
          ra,
          dec,
          mag,
          variable: !!s?.variable,
        });
      }
      if (!stars.length) return bad("没有有效的 Gaia 星记录");
      try {
        await env.UPLOADS.put(key, JSON.stringify({ release, stars }), {
          expirationTtl: 60 * 60 * 24 * 30,
        });
      } catch (e) {
        console.error("gaia cache put failed", e && e.message ? e.message : e);
        return bad("写入 Gaia 缓存失败", 502, "cache_error");
      }
      return json({ ok: true, saved: true, count: stars.length, release });
    }
    return bad("方法不允许", 405, "method_not_allowed");
  }

  const jm = path.match(/^\/api\/verify\/internal\/job\/(\d+)$/);
  if (jm) {
    if (request.method !== "GET") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(jm[1]);
    const check = await env.DB.prepare("SELECT * FROM data_checks WHERE id = ?").bind(id).first();
    if (!check) return bad("查验任务不存在", 404, "not_found");
    if (["cleared", "flagged"].includes(check.status)) {
      return bad("该查验已审核结束，不再处理", 409, "already_reviewed");
    }
    const cfg = getB2Config(env);
    if (!cfg) return bad("对象存储服务未配置", 503, "storage_not_configured");
    let downloadUrl;
    try {
      downloadUrl = await b2PresignGet(cfg, check.object_key, 3600);
    } catch (e) {
      return bad("生成下载地址失败", 502, "storage_error");
    }
    const now = new Date().toISOString();
    await env.DB.prepare(
      "UPDATE data_checks SET status = 'processing', started_at = ?, finished_at = NULL, error = '' WHERE id = ?"
    )
      .bind(now, id)
      .run();
    return json({
      ok: true,
      job: {
        id,
        filename: check.filename,
        note: check.note,
        band: check.band,
        ra: check.ra,
        dec: check.dec,
        content_type: check.content_type,
        download_url: downloadUrl,
        expires_in: 3600,
      },
    });
  }

  const rm = path.match(/^\/api\/verify\/internal\/result\/(\d+)$/);
  if (rm) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(rm[1]);
    const check = await env.DB.prepare("SELECT * FROM data_checks WHERE id = ?").bind(id).first();
    if (!check) return bad("查验任务不存在", 404, "not_found");
    if (["cleared", "flagged"].includes(check.status)) {
      return bad("该查验已审核结束，不再写入结果", 409, "already_reviewed");
    }
    const cfg = getB2Config(env);
    if (!cfg) return bad("对象存储服务未配置", 503, "storage_not_configured");
    let form;
    try {
      form = await request.formData();
    } catch {
      return bad("结果表单解析失败");
    }
    const image = form.get("image");
    if (!image || typeof image === "string" || typeof image.arrayBuffer !== "function") {
      return bad("缺少三联图文件");
    }
    const imgBuf = new Uint8Array(await image.arrayBuffer());
    if (imgBuf.length < 100 || imgBuf.length > 25 * 1024 * 1024) {
      return bad("三联图大小无效");
    }
    const productForms = {
      science: form.get("science_fits"),
      template: form.get("template_fits"),
      difference: form.get("difference_fits"),
    };
    const productBufs = {};
    for (const kind of VERIFY_PRODUCT_KINDS) {
      const f = productForms[kind];
      if (!f || typeof f === "string" || typeof f.arrayBuffer !== "function") {
        return bad(`缺少 FITS 产物：${kind}`);
      }
      const buf = new Uint8Array(await f.arrayBuffer());
      if (buf.length < 2880 || buf.length > 30 * 1024 * 1024) {
        return bad(`FITS 产物大小无效：${kind}`);
      }
      const magic = new TextDecoder().decode(buf.slice(0, 6));
      if (magic !== "SIMPLE") return bad(`FITS 产物格式无效：${kind}`);
      productBufs[kind] = buf;
    }
    let metaRaw = String(form.get("meta") || "{}");
    let meta;
    try {
      meta = JSON.parse(metaRaw);
    } catch {
      return bad("查验结果元数据格式错误");
    }
    metaRaw = JSON.stringify(meta).slice(0, 60000);
    const ts = Date.now().toString(36);
    const key = `verify/check-${id}-${ts}.png`;
    const productKeys = {
      science: `verify/check-${id}-${ts}-science.fits`,
      template: `verify/check-${id}-${ts}-template.fits`,
      difference: `verify/check-${id}-${ts}-difference.fits`,
    };
    const uploadedKeys = [];
    try {
      await b2PutBuffer(cfg, key, imgBuf, "image/png");
      uploadedKeys.push(key);
      for (const kind of VERIFY_PRODUCT_KINDS) {
        await b2PutBuffer(cfg, productKeys[kind], productBufs[kind], "application/fits");
        uploadedKeys.push(productKeys[kind]);
      }
    } catch (e) {
      console.error("save check result files failed", e && e.message ? e.message : e);
      for (const k of uploadedKeys) {
        try {
          await b2PurgeKey(cfg, k);
        } catch {
          /* ignore cleanup failure */
        }
      }
      return bad("保存查验结果文件失败", 502, "storage_error");
    }
    const oldKeys = checkAssetKeys(check);
    await env.DB.prepare(
      `UPDATE data_checks
          SET status = 'ready', result_key = ?, result_products = ?, result_meta = ?,
              finished_at = ?, error = ''
        WHERE id = ?`
    )
      .bind(key, JSON.stringify(productKeys), metaRaw, new Date().toISOString(), id)
      .run();
    for (const oldKey of oldKeys) {
      if (!uploadedKeys.includes(oldKey)) {
        try {
          await b2PurgeKey(cfg, oldKey);
        } catch (e) {
          console.error("purge old check asset failed", oldKey, e && e.message ? e.message : e);
        }
      }
    }
    return json({ ok: true, key, products: productKeys });
  }

  const fm = path.match(/^\/api\/verify\/internal\/fail\/(\d+)$/);
  if (fm) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(fm[1]);
    const check = await env.DB.prepare("SELECT * FROM data_checks WHERE id = ?").bind(id).first();
    if (!check) return bad("查验任务不存在", 404, "not_found");
    if (["cleared", "flagged"].includes(check.status)) return json({ ok: true });
    let body = {};
    try {
      body = (await request.json()) || {};
    } catch {
      body = {};
    }
    const err = cleanStr(body?.error || "云端处理失败（未提供原因）", 600);
    await env.DB.prepare(
      "UPDATE data_checks SET status = 'failed', error = ?, finished_at = ? WHERE id = ?"
    )
      .bind(err, new Date().toISOString(), id)
      .run();
    return json({ ok: true });
  }

  return bad("接口不存在", 404, "not_found");
}

async function handleVerify(request, env, user, path, url) {
  if (!isReviewerUser(user)) {
    return bad("只有管理员、研究员或超级管理员可以在线查验", 403, "forbidden");
  }

  if (path === "/api/verify") {
    if (request.method !== "GET") return bad("方法不允许", 405, "method_not_allowed");
    const { results } = await env.DB.prepare(
      `SELECT c.*, ou.username AS owner_username, ou.display_name AS owner_name,
              ru.username AS reviewer_username, ru.display_name AS reviewer_name
         FROM data_checks c
         LEFT JOIN users ou ON ou.id = c.owner_id
         LEFT JOIN users ru ON ru.id = c.reviewed_by
        ORDER BY c.id DESC LIMIT 200`
    ).all();
    const checks = (results || []).map((c) => {
      const productKeys = parseCheckProducts(c.result_products);
      const v = encodeURIComponent(c.finished_at || c.updated_at || c.id);
      const products = {};
      for (const kind of VERIFY_PRODUCT_KINDS) {
        products[kind] = productKeys[kind] ? `/api/verify/${c.id}/product/${kind}?v=${v}` : "";
      }
      return {
      id: c.id,
      upload_id: c.upload_id,
      object_key: c.object_key,
      filename: c.filename,
      size: c.size,
      content_type: c.content_type,
      note: c.note,
      owner_id: c.owner_id,
      owner_username: c.owner_username || "",
      owner_name: c.owner_name || "",
      band: c.band,
      ra: c.ra,
      dec: c.dec,
      status: c.status,
      error: c.error,
      result_meta: parseCheckMeta(c.result_meta),
      has_image: !!c.result_key,
      image_url: c.result_key
        ? `/api/verify/${c.id}/image?v=${encodeURIComponent(c.finished_at || c.updated_at || c.id)}`
        : "",
      has_products: VERIFY_PRODUCT_KINDS.every((k) => !!productKeys[k]),
      products,
      created_at: c.created_at,
      started_at: c.started_at,
      finished_at: c.finished_at,
      reviewed_by: c.reviewed_by,
      reviewer_username: c.reviewer_username || "",
      reviewer_name: c.reviewer_name || "",
      reviewed_at: c.reviewed_at,
      review_note: c.review_note,
      report_request_id: c.report_request_id,
      };
    });
    return json({ ok: true, checks });
  }

  if (path === "/api/verify/refresh") {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const cfg = getB2Config(env);
    if (!cfg) return bad("对象存储服务未配置", 503, "storage_not_configured");
    let files = [];
    try {
      files = await b2ListAllFiles(cfg);
    } catch (e) {
      console.error("list bucket files failed", e && e.message ? e.message : e);
      return bad("读取存储桶文件列表失败", 502, "storage_error");
    }
    const { results: uploadRows } = await env.DB.prepare(
      "SELECT id, user_id, object_key, filename, size, content_type, note, band, ra, dec, created_at FROM uploads"
    ).all();
    const uploadsByKey = new Map((uploadRows || []).map((u) => [u.object_key, u]));
    const existingChecks = new Set(
      (
        await env.DB.prepare("SELECT object_key FROM data_checks").all()
      ).results?.map((r) => r.object_key) || []
    );
    let added = 0;
    let triggerErrors = 0;
    const enqueueList = [];
    for (const u of uploadRows || []) {
      if (!existingChecks.has(u.object_key)) {
        enqueueList.push({
          upload_id: u.id,
          object_key: u.object_key,
          filename: u.filename,
          size: u.size,
          content_type: u.content_type,
          note: u.note,
          owner_id: u.user_id,
          band: u.band,
          ra: u.ra,
          dec: u.dec,
          created_at: u.created_at,
        });
        existingChecks.add(u.object_key);
      }
    }
    for (const f of files) {
      const key = f.fileName || f.file_name || "";
      if (!/^u\d+\//.test(key) || existingChecks.has(key)) continue;
      const u = uploadsByKey.get(key);
      if (u) continue;
      enqueueList.push({
        upload_id: null,
        object_key: key,
        filename: filenameFromUploadKey(key),
        size: Number(f.contentLength || f.size || 0),
        content_type: "application/octet-stream",
        note: "",
        owner_id: null,
        band: "",
        ra: "",
        dec: "",
        created_at: new Date().toISOString(),
      });
      existingChecks.add(key);
    }
    for (const info of enqueueList) {
      try {
        const row = await enqueueDataCheck(env, info);
        if (row) {
          added += 1;
          if (row.error) triggerErrors += 1;
        }
      } catch (e) {
        console.error("refresh enqueue failed", e && e.message ? e.message : e);
      }
    }
    return json({ ok: true, added, trigger_errors: triggerErrors, bucket_files: files.length });
  }

  const imgMatch = path.match(/^\/api\/verify\/(\d+)\/image$/);
  if (imgMatch) {
    if (request.method !== "GET") return bad("方法不允许", 405, "method_not_allowed");
    const check = await env.DB.prepare("SELECT * FROM data_checks WHERE id = ?")
      .bind(Number(imgMatch[1]))
      .first();
    if (!check) return bad("查验任务不存在", 404, "not_found");
    if (!check.result_key) return bad("该任务暂无三联图", 404, "no_image");
    const cfg = getB2Config(env);
    if (!cfg) return bad("对象存储服务未配置", 503, "storage_not_configured");
    const aws = b2Aws(cfg);
    let upstream;
    try {
      upstream = await aws.fetch(b2ObjectUrl(cfg, check.result_key), { method: "GET" });
    } catch (e) {
      return bad("读取三联图失败", 502, "storage_error");
    }
    if (!upstream.ok) return bad("读取三联图失败", 502, "storage_error");
    const headers = new Headers();
    headers.set("Content-Type", "image/png");
    headers.set("Cache-Control", "private, no-store");
    headers.set("Content-Disposition", `inline; filename="check-${check.id}.png"`);
    return new Response(upstream.body, { status: 200, headers });
  }

  const prodMatch = path.match(/^\/api\/verify\/(\d+)\/product\/(science|template|difference)$/);
  if (prodMatch) {
    if (request.method !== "GET") return bad("方法不允许", 405, "method_not_allowed");
    const check = await env.DB.prepare("SELECT * FROM data_checks WHERE id = ?")
      .bind(Number(prodMatch[1]))
      .first();
    if (!check) return bad("查验任务不存在", 404, "not_found");
    const kind = prodMatch[2];
    const productKey = parseCheckProducts(check.result_products)[kind];
    if (!productKey) return bad("该任务暂无对应的 FITS 产物", 404, "no_product");
    const cfg = getB2Config(env);
    if (!cfg) return bad("对象存储服务未配置", 503, "storage_not_configured");
    const aws = b2Aws(cfg);
    let upstream;
    try {
      upstream = await aws.fetch(b2ObjectUrl(cfg, productKey), { method: "GET" });
    } catch (e) {
      return bad("读取 FITS 产物失败", 502, "storage_error");
    }
    if (!upstream.ok) return bad("读取 FITS 产物失败", 502, "storage_error");
    const headers = new Headers();
    headers.set("Content-Type", "application/fits");
    headers.set("Cache-Control", "private, no-store");
    headers.set("Content-Disposition", `attachment; filename="check-${check.id}-${kind}.fits"`);
    return new Response(upstream.body, { status: 200, headers });
  }

  const retryMatch = path.match(/^\/api\/verify\/(\d+)\/retry$/);
  if (retryMatch) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(retryMatch[1]);
    const check = await env.DB.prepare("SELECT * FROM data_checks WHERE id = ?").bind(id).first();
    if (!check) return bad("查验任务不存在", 404, "not_found");
    if (["cleared", "flagged"].includes(check.status)) {
      return bad("该数据已完成审核，不能重新查验", 400, "already_reviewed");
    }
    const cfg = getB2Config(env);
    if (checkAssetKeys(check).length) {
      if (!cfg) return bad("对象存储服务未配置", 503, "storage_not_configured");
      await purgeCheckAssets(cfg, check);
    }
    await env.DB.prepare(
      `UPDATE data_checks
          SET status = 'queued', error = '', started_at = NULL, finished_at = NULL,
              result_key = NULL, result_products = '{}'
        WHERE id = ?`
    )
      .bind(id)
      .run();
    const trig = await triggerVerifyWorkflow(env, id);
    if (!trig.ok) {
      await env.DB.prepare("UPDATE data_checks SET error = ? WHERE id = ?")
        .bind(`启动云端处理失败：${trig.error}`.slice(0, 500), id)
        .run();
      return json({ ok: false, message: `已加入队列，但${trig.error}` }, 502);
    }
    return json({ ok: true, message: "已重新提交云端查验" });
  }

  const reviewMatch = path.match(/^\/api\/verify\/(\d+)\/review$/);
  if (reviewMatch) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(reviewMatch[1]);
    let body;
    try {
      body = await request.json();
    } catch {
      return bad("请求格式错误");
    }
    const decision = String(body?.decision || "");
    if (!["no_target", "suspicious"].includes(decision)) return bad("审核结论无效");
    const note = cleanStr(body?.note, 500);
    const check = await env.DB.prepare("SELECT * FROM data_checks WHERE id = ?").bind(id).first();
    if (!check) return bad("查验任务不存在", 404, "not_found");
    if (check.status !== "ready") {
      return bad("当前任务状态不可审核（需等待云端处理完成）", 400, "not_ready");
    }
    const cfg = getB2Config(env);
    if (!cfg) return bad("对象存储服务未配置", 503, "storage_not_configured");
    const now = new Date().toISOString();

    if (decision === "no_target") {
      try {
        await b2PurgeKey(cfg, check.object_key);
        await purgeCheckAssets(cfg, check);
      } catch (e) {
        console.error("purge reviewed data failed", e && e.message ? e.message : e);
        return bad("删除云端数据失败，请稍后重试", 502, "storage_error");
      }
      await env.DB.batch([
        env.DB.prepare("DELETE FROM uploads WHERE id = ? OR object_key = ?").bind(
          check.upload_id || 0,
          check.object_key
        ),
        env.DB.prepare(
          "UPDATE requests SET status = 'rejected', decision_note = ?, decided_at = ? WHERE kind = 'keep_upload' AND ref_id = ? AND status = 'pending'"
        ).bind("在线查验未发现可疑目标，数据已自动删除", now, check.upload_id || 0),
        env.DB.prepare(
          "UPDATE data_checks SET status = 'cleared', result_key = NULL, result_products = '{}', reviewed_by = ?, reviewed_at = ?, review_note = ? WHERE id = ?"
        ).bind(user.id, now, note, id),
      ]);
      return json({ ok: true, status: "cleared", message: "已标记为不包含可疑目标，数据已自动删除" });
    }

    // suspicious：保留数据，上报超级管理员
    const meta = parseCheckMeta(check.result_meta);
    const payload = {
      check_id: check.id,
      upload_id: check.upload_id,
      object_key: check.object_key,
      filename: check.filename,
      band: check.band,
      reviewer_username: user.username,
      reviewer_name: user.display_name || user.username,
      meta: {
        shape: meta.shape || null,
        fwhm: meta.fwhm || null,
        shift: meta.shift || null,
        flux_ratio: meta.flux_ratio || null,
        gaia_count: meta.gaia_count || 0,
        candidates: Array.isArray(meta.candidates) ? meta.candidates.slice(0, 5) : [],
      },
    };
    const reqTitle = `可疑目标上报：${check.filename}`;
    const reqBody = note || "在线查验人员标记该数据包含可疑目标，请超级管理员复核。";
    const reqRes = await env.DB.prepare(
      `INSERT INTO requests (kind, title, body, payload, requested_by, status, created_at, ref_id)
       VALUES ('suspicious_target', ?, ?, ?, ?, 'pending', ?, ?)`
    )
      .bind(reqTitle, reqBody, JSON.stringify(payload), user.id, now, id)
      .run();
    const requestId = reqRes.meta.last_row_id;
    await env.DB.prepare("UPDATE uploads SET keep = 1 WHERE id = ? OR object_key = ?")
      .bind(check.upload_id || 0, check.object_key)
      .run();
    await env.DB.prepare(
      "UPDATE data_checks SET status = 'flagged', reviewed_by = ?, reviewed_at = ?, review_note = ?, report_request_id = ? WHERE id = ?"
    )
      .bind(user.id, now, note, requestId, id)
      .run();
    const sys = await env.DB.prepare(
      "SELECT id FROM users WHERE role = 'system' ORDER BY id ASC LIMIT 1"
    ).first();
    if (sys) {
      await env.DB.prepare(
        "INSERT INTO messages (sender_id, recipient_id, body, created_at) VALUES (?, ?, ?, ?)"
      )
        .bind(
          user.id,
          sys.id,
          `在线查验上报可疑目标：${check.filename}（查验 #${id}）${note ? `：${note}` : "，请到「审批」查看并复核。"}`,
          now
        )
        .run();
    }
    return json({
      ok: true,
      status: "flagged",
      request_id: requestId,
      message: "已保留该数据并上报超级管理员",
    });
  }

  return bad("接口不存在", 404, "not_found");
}

// ---------- Fink 超新星查验（仅超级管理员；候选流 -> CNN -> SN / variable / TDE） ----------

const FINK_ALLOWED_PRED = ["SN", "variable", "TDE"];
const FINK_TOPIC_DEFAULT = "fink_sn_candidates_ztf";
const TNS_PUBLIC_CSV_URL = "https://www.wis-tns.org/sites/default/files/tns_public_objects/tns_public_objects.csv.zip";
const TNS_GUEST_UA = 'tns_marker{"tns_id":0,"type":"guest","name":"CASCN"}';

function finkConfig(env) {
  const username = cleanStr(env.FINK_USERNAME, 120);
  const groupid = cleanStr(env.FINK_GROUP_ID, 120);
  const server = cleanStr(env.FINK_SERVER, 240);
  if (!username || !groupid || !server) return null;
  return {
    username,
    groupid,
    server,
    topic: cleanStr(env.FINK_TOPIC, 120) || FINK_TOPIC_DEFAULT,
    duration: Math.max(30, Math.min(Number(env.FINK_DURATION_SEC) || 120, 480)),
    maxAlerts: Math.max(1, Math.min(Number(env.FINK_MAX_ALERTS) || 100, 300)),
  };
}

function finkAutoConfig(env) {
  const raw = String(env.FINK_AUTO_ENABLED ?? "1").trim().toLowerCase();
  const hourRaw = Number(env.FINK_AUTO_HOUR_PT);
  const hourPt = Number.isFinite(hourRaw) && hourRaw >= 0 && hourRaw <= 23 ? Math.floor(hourRaw) : 5;
  const enabled = !["0", "false", "off", "no"].includes(raw);
  return { enabled, hourPt };
}

function finkAutoInfo(env) {
  const c = finkAutoConfig(env);
  return {
    enabled: c.enabled,
    hour_pt: c.hourPt,
    timezone: "America/Los_Angeles",
    label: `每日 ${String(c.hourPt).padStart(2, "0")}:00（Palomar 当地时间，约 ZTF 夜间观测结束前）`,
  };
}

function shapeFinkAlertRow(a) {
  let meta = {};
  try {
    const p = JSON.parse(a.payload || "{}");
    if (p && typeof p === "object" && !Array.isArray(p)) meta = p;
  } catch {
    meta = {};
  }
  const hasImage = !!(a.has_image || a.image_png);
  return {
    ...meta,
    alert_id: a.id,
    scan_id: a.scan_id ?? meta.scan_id ?? null,
    objectId: a.object_id || meta.objectId || "",
    candid: a.candid || meta.candid || "",
    pred: a.pred || meta.pred || "",
    pred_original: meta.pred_original || a.pred || meta.pred || "",
    label_corrected: !!meta.label_corrected_at,
    label_corrected_by: meta.label_corrected_by || "",
    label_corrected_at: meta.label_corrected_at || "",
    label_history: Array.isArray(meta.label_history) ? meta.label_history.slice(-10) : [],
    score: a.score !== null && a.score !== undefined ? a.score : meta.score ?? null,
    status: a.status || meta.status || "open",
    triaged_at: a.triaged_at || meta.triaged_at || null,
    created_at: a.created_at || meta.created_at || null,
    image_url: hasImage ? `/api/fink/alerts/${a.id}/image` : meta.image_url || "",
  };
}


function shapeFinkArchiveRow(a) {
  let meta = {};
  try {
    const p = JSON.parse(a.payload || "{}");
    if (p && typeof p === "object" && !Array.isArray(p)) meta = p;
  } catch {
    meta = {};
  }
  const objectId = a.object_id || meta.objectId || "";
  const alertId = a.alert_id ?? meta.alert_id ?? null;
  return {
    ...meta,
    archive_id: a.id,
    objectId,
    candid: a.candid || meta.candid || "",
    pred: a.pred || meta.pred || "",
    pred_original: meta.pred_original || meta.pred || a.pred || "",
    label_corrected: !!meta.label_corrected_at,
    label_corrected_by: meta.label_corrected_by || "",
    label_corrected_at: meta.label_corrected_at || "",
    score: a.score !== null && a.score !== undefined ? a.score : meta.score ?? null,
    source: a.source || "manual",
    known_kind: a.known_kind || "",
    known_name: a.known_name || "",
    known_type: a.known_type || "",
    separation_arcsec: a.separation_arcsec ?? null,
    reason: a.reason || "",
    scan_id: a.scan_id ?? null,
    alert_id: alertId,
    created_at: a.created_at || "",
    updated_at: a.updated_at || "",
    image_url: a.has_image ? `/api/fink/archive/${a.id}/image` : meta.image_url || "",
    page_url: alertId ? finkCandidatePath(objectId, alertId) : "",
  };
}

async function finkAlertImagePng(env, id) {
  try {
    const row = await env.DB.prepare("SELECT image_png FROM fink_alerts WHERE id = ?").bind(Number(id)).first();
    return row && row.image_png ? row.image_png : "";
  } catch {
    return "";
  }
}

function finkKnownInfoFromMeta(meta) {
  const tc = meta && meta.tns_check && typeof meta.tns_check === "object" ? meta.tns_check : null;
  const tm = tc && tc.manual && typeof tc.manual === "object" ? tc.manual : null;
  const tnsKnown = !!(tc && (tc.known || (tm && tm.known)));
  if (tnsKnown) {
    const matches = tm && Array.isArray(tm.matches) ? tm.matches : [];
    const hit = matches.find((m) => m && (m.in_radius || (Array.isArray(m.matched_by) && m.matched_by.includes("internal_name")))) || matches[0] || null;
    const name = (hit && hit.objname) || tc.matched_name || tc.nearest_name || "";
    const type = (hit && hit.object_type) || tc.matched_type || tc.nearest_type || "";
    const sep = hit && hit.separation_arcsec !== undefined && hit.separation_arcsec !== null ? hit.separation_arcsec : tc.separation_arcsec;
    return { kind: "TNS", name: cleanStr(name, 120), type: cleanStr(type, 120), separation_arcsec: finkNumOrNull(sep), reason: "manual_tns_known" };
  }
  const gc = meta && meta.gaia_check && typeof meta.gaia_check === "object" ? meta.gaia_check : null;
  const gm = gc && gc.manual && typeof gc.manual === "object" ? gc.manual : null;
  const gaiaVariable = !!(gc && (gc.variable || (gm && gm.variable)));
  if (gaiaVariable) {
    const matches = gc && Array.isArray(gc.matches) ? gc.matches : [];
    const vm = matches.filter((m) => m && (m.variability_type || m.phot_variable_flag === "VARIABLE" || m.name || m.source_id));
    const hit = vm[0] || null;
    const name = (hit && (hit.name || hit.source_id)) || gc.nearest_source_id || "";
    const type = (hit && (hit.variability_type || hit.phot_variable_best_class)) || gc.nearest_best_class || "";
    const sep = hit && hit.separation_arcsec !== undefined && hit.separation_arcsec !== null ? hit.separation_arcsec : gc.nearest_separation_arcsec;
    const isVsx = !!(gc.is_vsx || /vsx/i.test(gc.catalog || ""));
    return { kind: isVsx ? "VSX" : "Gaia", name: cleanStr(name, 120), type: cleanStr(type, 120), separation_arcsec: finkNumOrNull(sep), reason: isVsx ? "manual_vsx_known" : "manual_gaia_known" };
  }
  return { kind: "manual", name: "", type: "", separation_arcsec: null, reason: "manual_add" };
}

async function saveFinkArchive(env, rec, opts = {}) {
  const objectId = cleanStr(rec && (rec.objectId || rec.object_id), 80);
  if (!objectId) return { saved: false, error: "missing_object_id" };
  const now = opts.now || new Date().toISOString();
  const payloadObj = { ...rec };
  delete payloadObj.image_png_base64;
  const payload = JSON.stringify(payloadObj);
  const imagePng = typeof opts.imagePng === "string" ? opts.imagePng : "";
  const stmt = env.DB.prepare(
    `INSERT INTO fink_archive
       (object_id, candid, pred, score, source, known_kind, known_name, known_type, separation_arcsec, reason, scan_id, alert_id, payload, image_png, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(object_id) DO UPDATE SET
       candid = excluded.candid,
       pred = excluded.pred,
       score = COALESCE(excluded.score, fink_archive.score),
       source = CASE WHEN fink_archive.source = 'manual' AND excluded.source != 'manual' THEN 'manual' ELSE excluded.source END,
       known_kind = CASE WHEN excluded.known_kind != '' THEN excluded.known_kind ELSE fink_archive.known_kind END,
       known_name = CASE WHEN excluded.known_name != '' THEN excluded.known_name ELSE fink_archive.known_name END,
       known_type = CASE WHEN excluded.known_type != '' THEN excluded.known_type ELSE fink_archive.known_type END,
       separation_arcsec = COALESCE(excluded.separation_arcsec, fink_archive.separation_arcsec),
       reason = CASE WHEN excluded.reason != '' THEN excluded.reason ELSE fink_archive.reason END,
       scan_id = COALESCE(excluded.scan_id, fink_archive.scan_id),
       alert_id = COALESCE(excluded.alert_id, fink_archive.alert_id),
       payload = CASE WHEN excluded.payload != '{}' THEN excluded.payload ELSE fink_archive.payload END,
       image_png = CASE WHEN excluded.image_png != '' THEN excluded.image_png ELSE fink_archive.image_png END,
       updated_at = excluded.updated_at`
  ).bind(
    objectId,
    cleanStr(rec.candid || "", 80),
    cleanStr(opts.pred || rec.pred || "", 20),
    finkNumOrNull(rec.score ?? opts.score),
    cleanStr(opts.source || "manual", 20),
    cleanStr(opts.knownKind || "", 20),
    cleanStr(opts.knownName || "", 120),
    cleanStr(opts.knownType || "", 120),
    finkNumOrNull(opts.separationArcsec),
    cleanStr(opts.reason || "", 80),
    opts.scanId !== undefined && opts.scanId !== null ? Number(opts.scanId) : null,
    opts.alertId !== undefined && opts.alertId !== null ? Number(opts.alertId) : null,
    payload,
    imagePng,
    opts.createdBy !== undefined && opts.createdBy !== null ? Number(opts.createdBy) : null,
    now,
    now
  );
  try {
    await stmt.run();
  } catch (e) {
    return { saved: false, error: e && e.message ? e.message : String(e) };
  }
  try {
    const row = await env.DB.prepare("SELECT id FROM fink_archive WHERE object_id = ?").bind(objectId).first();
    return { saved: true, id: row ? row.id : null };
  } catch {
    return { saved: true, id: null };
  }
}

async function syncFinkArchiveLabel(env, alertId, pred, meta) {
  try {
    const row = await env.DB.prepare("SELECT id, payload FROM fink_archive WHERE alert_id = ?").bind(Number(alertId)).first();
    if (!row) return;
    let am = {};
    try { am = JSON.parse(row.payload || "{}"); } catch { am = {}; }
    am.pred = pred;
    am.pred_original = meta.pred_original || am.pred_original || pred;
    if (meta.label_corrected_at) {
      am.label_corrected_at = meta.label_corrected_at;
      am.label_corrected_by = meta.label_corrected_by || "";
    } else {
      delete am.label_corrected_at;
      delete am.label_corrected_by;
    }
    am.label_history = Array.isArray(meta.label_history) ? meta.label_history : [];
    await env.DB.prepare("UPDATE fink_archive SET pred = ?, payload = ?, updated_at = ? WHERE id = ?")
      .bind(pred, JSON.stringify(am), new Date().toISOString(), row.id)
      .run();
  } catch (e) {
    console.error("syncFinkArchiveLabel failed:", e && e.message ? e.message : e);
  }
}

async function finkScanShape(env, row, alertRows = null) {
  let summary = {};
  let results = [];
  try {
    const s = JSON.parse(row.summary || "{}");
    if (s && typeof s === "object" && !Array.isArray(s)) summary = s;
  } catch {
    summary = {};
  }
  if (summary && typeof summary.model === "string" && /^model_v\d+\.pt$/i.test(summary.model.trim())) {
    summary.model = "ASTER";
  }
  if (alertRows === null) {
    try {
      const r = await env.DB.prepare(
        `SELECT id, scan_id, object_id, candid, pred, score, payload, status, triaged_at, created_at,
                (image_png IS NOT NULL AND image_png != '') AS has_image
           FROM fink_alerts WHERE scan_id = ? ORDER BY score DESC, id ASC`
      )
        .bind(row.id)
        .all();
      alertRows = r.results || [];
    } catch {
      alertRows = [];
    }
  }
  if (alertRows && alertRows.length) {
    results = alertRows.map(shapeFinkAlertRow);
  } else {
    // Legacy scans stored results directly in fink_scans.results.
    try {
      const r = JSON.parse(row.results || "[]");
      if (Array.isArray(r)) results = r;
    } catch {
      results = [];
    }
  }
  return {
    id: row.id,
    requested_by: row.requested_by,
    status: row.status,
    trigger_kind: row.trigger_kind || "manual",
    topic: row.topic || "",
    summary,
    results,
    error: row.error || "",
    created_at: row.created_at,
    started_at: row.started_at || null,
    finished_at: row.finished_at || null,
  };
}

async function triggerFinkWorkflow(env, scanId, cfg) {
  if (!env.GITHUB_TOKEN) {
    return { ok: false, error: "尚未配置 GitHub 凭据（GITHUB_TOKEN）" };
  }
  const repo = cleanStr(env.FINK_REPO, 160) || cleanStr(env.GITHUB_REPO, 160) || "Chenhao-Tang/cascn-member";
  const workflow = cleanStr(env.FINK_WORKFLOW, 80) || "fink-vet.yml";
  const ref = cleanStr(env.FINK_REF, 80) || cleanStr(env.GITHUB_REF, 80) || "main";
  const apiUrl = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(
    workflow
  )}/dispatches`;
  try {
    const res = await fetch(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "cascn-member",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ref,
        inputs: {
          job_id: String(scanId),
          fink_username: cfg.username,
          fink_groupid: cfg.groupid,
          fink_server: cfg.server,
          fink_topic: cfg.topic,
          duration_sec: String(cfg.duration),
          max_alerts: String(cfg.maxAlerts),
        },
      }),
    });
    if (res.status === 204) return { ok: true };
    const text = (await res.text().catch(() => "")).slice(0, 240);
    return { ok: false, error: `GitHub 触发失败（HTTP ${res.status}）${text ? `：${text}` : ""}` };
  } catch (e) {
    return { ok: false, error: `GitHub 触发异常：${e && e.message ? e.message : e}` };
  }
}

/* ---------- Fink 候选详情页、手动 TNS / Gaia DR4 核查 ---------- */

function finkNumOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function finkSdssGalaxyShape(g) {
  if (!g || typeof g !== "object" || Array.isArray(g)) return null;
  const num = (v) => finkNumOrNull(v);
  const txt = (v, max = 80) => cleanStr(v, max);
  const out = {
    objID: txt(g.objID, 40),
    ra: num(g.ra),
    dec: num(g.dec),
    separation_arcsec: num(g.separation_arcsec),
    separation_arcmin: num(g.separation_arcmin),
    type: num(g.type),
    clean: num(g.clean),
    flags: txt(g.flags, 40),
  };
  const numericKeys = [
    "u", "g", "r", "i", "z",
    "err_u", "err_g", "err_r", "err_i", "err_z",
    "dered_u", "dered_g", "dered_r", "dered_i", "dered_z",
    "petroR50_r", "petroR90_r", "petroRad_r",
    "expRad_r", "deVRad_r", "fracDeV_r",
    "expAB_r", "expPhi_r", "deVAB_r", "deVPhi_r",
    "mE1_r", "mE2_r", "mRrCc_r",
    "photo_z", "photo_z_err", "photo_nnCount", "photo_nnSpecz",
    "spec_z", "spec_z_err",
  ];
  for (const k of numericKeys) out[k] = num(g[k]);
  out.specObjID = txt(g.specObjID, 40);
  out.spec_class = txt(g.spec_class, 40);
  out.spec_subClass = txt(g.spec_subClass, 80);
  out.spec_warning = txt(g.spec_warning, 40);
  out.photo_z_error = txt(g.photo_z_error, 200);
  out.spec_z_error = txt(g.spec_z_error, 200);
  return out;
}

function finkSimbadObjectShape(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const num = (v) => finkNumOrNull(v);
  const txt = (v, max = 80) => cleanStr(v, max);
  const ids = Array.isArray(o.identifiers)
    ? o.identifiers.map((x) => cleanStr(x, 180)).filter(Boolean).slice(0, 40)
    : [];
  const fluxes = Array.isArray(o.fluxes)
    ? o.fluxes.slice(0, 40).map((f) => {
        if (!f || typeof f !== "object" || Array.isArray(f)) return null;
        return {
          filter: txt(f.filter, 40),
          flux: num(f.flux),
          flux_err: num(f.flux_err),
          system: txt(f.system, 10),
        };
      }).filter((f) => f && (f.filter || f.flux !== null))
    : [];
  return {
    main_id: txt(o.main_id || o.name, 160),
    oid: txt(o.oid, 40),
    ra: num(o.ra),
    dec: num(o.dec),
    separation_arcsec: num(o.separation_arcsec),
    separation_arcmin: num(o.separation_arcmin),
    otype: txt(o.otype, 40),
    otype_txt: txt(o.otype_txt, 100),
    rvz_type: txt(o.rvz_type, 20),
    rvz_radvel: num(o.rvz_radvel),
    rvz_redshift: num(o.rvz_redshift),
    rvz_err: num(o.rvz_err),
    rvz_nature: txt(o.rvz_nature, 20),
    sp_type: txt(o.sp_type, 80),
    morph_type: txt(o.morph_type, 80),
    plx_value: num(o.plx_value),
    plx_err: num(o.plx_err),
    galdim_majaxis: num(o.galdim_majaxis),
    galdim_minaxis: num(o.galdim_minaxis),
    galdim_angle: num(o.galdim_angle),
    nbref: num(o.nbref),
    identifiers: ids,
    fluxes,
  };
}

function finkAlerceDetectionShape(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const num = (v) => finkNumOrNull(v);
  return {
    mjd: num(d.mjd),
    candid: cleanStr(d.candid, 100),
    fid: num(d.fid),
    magpsf: num(d.magpsf),
    sigmapsf: num(d.sigmapsf),
    magpsf_corr: num(d.magpsf_corr),
    sigmapsf_corr: num(d.sigmapsf_corr_ext ?? d.sigmapsf_corr),
    magap: num(d.magap),
    sigmagap: num(d.sigmagap),
    diffmaglim: num(d.diffmaglim),
    rb: num(d.rb),
    drb: num(d.drb),
    isdiffpos: num(d.isdiffpos),
    ra: num(d.ra),
    dec: num(d.dec),
    distnr: num(d.distnr),
    corrected: d.corrected === true,
    dubious: d.dubious === true,
  };
}

function finkAlerceNonDetShape(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  return {
    mjd: finkNumOrNull(d.mjd),
    fid: finkNumOrNull(d.fid),
    diffmaglim: finkNumOrNull(d.diffmaglim),
  };
}

function finkAlerceFpShape(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  const num = (v) => finkNumOrNull(v);
  return {
    mjd: num(p.mjd),
    candid: cleanStr(p.candid, 100),
    fid: num(p.fid),
    mag: num(p.mag),
    e_mag: num(p.e_mag),
    mag_corr: num(p.mag_corr),
    e_mag_corr: num(p.e_mag_corr),
    e_mag_corr_ext: num(p.e_mag_corr_ext ?? (p.extra_fields && p.extra_fields.e_mag_corr_ext)),
    isdiffpos: num(p.isdiffpos),
    corrected: p.corrected === true,
    dubious: p.dubious === true,
  };
}

function finkAlerceObjectShape(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const num = (v) => finkNumOrNull(v);
  const boolOrNull = (v) => (v === true || v === false ? v : null);
  return {
    oid: cleanStr(o.oid, 80),
    ndethist: num(o.ndethist),
    ncovhist: num(o.ncovhist),
    ndet: num(o.ndet),
    firstmjd: num(o.firstmjd ?? o.mjdstarthist),
    lastmjd: num(o.lastmjd ?? o.mjdendhist),
    mjdstarthist: num(o.mjdstarthist),
    mjdendhist: num(o.mjdendhist),
    deltajd: num(o.deltajd),
    meanra: num(o.meanra),
    meandec: num(o.meandec),
    sigmara: num(o.sigmara),
    sigmadec: num(o.sigmadec),
    corrected: boolOrNull(o.corrected),
    stellar: boolOrNull(o.stellar),
    g_r_max: num(o.g_r_max),
    g_r_max_corr: num(o.g_r_max_corr),
    g_r_mean: num(o.g_r_mean),
    g_r_mean_corr: num(o.g_r_mean_corr),
  };
}

function finkAlerceLsstShape(o, ra, dec) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const num = (v) => finkNumOrNull(v);
  const meanra = num(o.meanra ?? o.ra);
  const meandec = num(o.meandec ?? o.dec);
  return {
    oid: cleanStr(o.oid, 80),
    tid: num(o.tid),
    sid: num(o.sid),
    meanra,
    meandec,
    sigmara: num(o.sigmara),
    sigmadec: num(o.sigmadec),
    separation_arcsec: finkSeparationArcsec(ra, dec, meanra, meandec),
    firstmjd: num(o.firstmjd),
    lastmjd: num(o.lastmjd),
    deltamjd: num(o.deltamjd),
    n_det: num(o.n_det),
    n_forced: num(o.n_forced),
    n_non_det: num(o.n_non_det),
    stellar: o.stellar === true || o.stellar === false ? o.stellar : null,
    class_name: cleanStr(o.class_name, 80),
    classifier_name: cleanStr(o.classifier_name, 100),
    classifier_version: cleanStr(o.classifier_version, 40),
    probability: num(o.probability),
    ranking: num(o.ranking),
  };
}

async function finkAlerceFetchJson(url, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        accept: "application/json",
        "user-agent": "cascn-member/1.0 (+https://member.cascn.us.ci)",
      },
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (!res.ok) {
      const snippet = cleanStr(text, 160);
      const e = new Error(`HTTP ${res.status}${snippet ? `：${snippet}` : ""}`);
      e.httpStatus = res.status;
      throw e;
    }
    if (data === null) throw new Error("返回非 JSON 数据");
    return data;
  } catch (e) {
    if (e && e.name === "AbortError") throw new Error("请求超时");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function runAlerceCheck(objectId, ra, dec, radiusArcsec) {
  const started = Date.now();
  const oid = encodeURIComponent(objectId);
  const ztfBase = "https://api.alerce.online";
  const lsstQuery = `https://api-lsst.alerce.online/object_api/list_objects?survey=lsst&ra=${encodeURIComponent(String(ra))}&dec=${encodeURIComponent(String(dec))}&radius=${encodeURIComponent(String(radiusArcsec))}&page_size=50`;
  const [objR, lcR, fpR, lsstR] = await Promise.allSettled([
    finkAlerceFetchJson(`${ztfBase}/ztf/v1/objects/${oid}`),
    finkAlerceFetchJson(`${ztfBase}/ztf/v1/objects/${oid}/lightcurve`),
    finkAlerceFetchJson(`${ztfBase}/v2/lightcurve/forced-photometry/${oid}`),
    finkAlerceFetchJson(lsstQuery),
  ]);
  const errOf = (r) => cleanStr(r && r.reason && (r.reason.message || r.reason), 260) || "请求失败";
  if ([objR, lcR, fpR, lsstR].every((r) => r.status === "rejected")) {
    throw new Error(cleanStr(`ALeRCE API 请求失败：ZTF ${errOf(objR)}；LSST ${errOf(lsstR)}`, 400));
  }

  const ztfErrors = [];
  let ztfObj = null;
  if (objR.status === "fulfilled") ztfObj = finkAlerceObjectShape(objR.value);
  else ztfErrors.push(objR.reason && objR.reason.httpStatus === 404 ? "对象摘要：ALeRCE 未收录该 ZTF 对象" : `对象摘要：${errOf(objR)}`);

  let detectionsAll = [];
  let nonDetectionsAll = [];
  if (lcR.status === "fulfilled" && lcR.value && typeof lcR.value === "object") {
    const rawDets = Array.isArray(lcR.value.detections) ? lcR.value.detections : [];
    const rawNdet = Array.isArray(lcR.value.non_detections) ? lcR.value.non_detections : [];
    detectionsAll = rawDets.map(finkAlerceDetectionShape).filter(Boolean).sort((a, b) => (a.mjd ?? Infinity) - (b.mjd ?? Infinity));
    nonDetectionsAll = rawNdet.map(finkAlerceNonDetShape).filter(Boolean).sort((a, b) => (a.mjd ?? Infinity) - (b.mjd ?? Infinity));
  } else {
    ztfErrors.push(`光变：${errOf(lcR)}`);
  }

  let fpAll = [];
  if (fpR.status === "fulfilled") {
    const rawFp = Array.isArray(fpR.value) ? fpR.value : [];
    fpAll = rawFp.map(finkAlerceFpShape).filter(Boolean).sort((a, b) => (a.mjd ?? Infinity) - (b.mjd ?? Infinity));
  } else {
    ztfErrors.push(`强制测光：${errOf(fpR)}`);
  }

  const detections = detectionsAll.slice(-60);
  const nonDetections = nonDetectionsAll.slice(-60);
  const forcedPhotometry = fpAll.slice(-60);

  let lsstOk = lsstR.status === "fulfilled";
  let lsstError = "";
  let lsstItems = [];
  let lsstTotal = null;
  let lsstCount = 0;
  if (lsstOk) {
    const data = lsstR.value;
    const rawItems = data && Array.isArray(data.items) ? data.items : (Array.isArray(data) ? data : []);
    lsstTotal = finkNumOrNull(data && data.total);
    lsstCount = rawItems.length;
    lsstItems = rawItems.map((o) => finkAlerceLsstShape(o, ra, dec)).filter(Boolean)
      .sort((a, b) => (a.separation_arcsec ?? Infinity) - (b.separation_arcsec ?? Infinity))
      .slice(0, 30);
  } else {
    lsstError = errOf(lsstR);
  }

  return {
    checked: true,
    source: "ALeRCE API（ZTF v1 光变 + v2 强制测光；LSST multisurvey object_api）",
    checked_at: new Date().toISOString(),
    elapsed_sec: Math.round((Date.now() - started) / 100) / 10,
    radius_arcsec: radiusArcsec,
    ztf: {
      found: !!(ztfObj || detectionsAll.length || fpAll.length),
      oid: cleanStr(objectId, 80),
      object: ztfObj,
      n_detections: detectionsAll.length,
      n_non_detections: nonDetectionsAll.length,
      n_forced_photometry: fpAll.length,
      last_detection: detectionsAll.length ? detectionsAll[detectionsAll.length - 1] : null,
      last_non_detection: nonDetectionsAll.length ? nonDetectionsAll[nonDetectionsAll.length - 1] : null,
      last_forced_photometry: fpAll.length ? fpAll[fpAll.length - 1] : null,
      detections,
      non_detections: nonDetections,
      forced_photometry: forcedPhotometry,
      errors: ztfErrors,
    },
    lsst: {
      ok: lsstOk,
      error: lsstError,
      radius_arcsec: radiusArcsec,
      n_objects: lsstCount,
      total: lsstTotal,
      items: lsstItems,
    },
  };
}

function finkGalaxyEntryShape(g) {
  if (!g || typeof g !== "object" || Array.isArray(g)) return null;
  const out = finkScalarMap(g, 90);
  for (const k of ["ra", "dec", "separation_arcsec", "separation_arcmin", "z", "z_unc", "distance_mpc", "period"]) {
    if (g[k] !== undefined && g[k] !== null && g[k] !== "") out[k] = finkNumOrNull(g[k]);
  }
  out.name = cleanStr(g.name || g.designation || g.prefname || g.objID || "", 120);
  if (g.objID !== undefined && g.objID !== null) out.objID = cleanStr(g.objID, 60);
  return out;
}

function finkCatalogResultShape(c, fallbackRadius) {
  if (!c || typeof c !== "object" || Array.isArray(c)) return null;
  const id = cleanStr(c.id, 30).toLowerCase();
  const shapeOne = (g) => (id === "sdss" ? finkSdssGalaxyShape(g) : finkGalaxyEntryShape(g));
  const rawMatches = Array.isArray(c.matches) ? c.matches.slice(0, 40) : [];
  const matches = rawMatches.map(shapeOne).filter(Boolean).sort((a, b) => {
    const sa = a.separation_arcsec === null || a.separation_arcsec === undefined ? Infinity : a.separation_arcsec;
    const sb = b.separation_arcsec === null || b.separation_arcsec === undefined ? Infinity : b.separation_arcsec;
    return sa - sb;
  });
  let nearest = shapeOne(c.nearest);
  if (!nearest && matches.length) nearest = matches[0];
  const nRaw = finkNumOrNull(c.n_galaxies);
  const covRaw = c.coverage === true || c.coverage === false ? c.coverage : null;
  const sdssCovRaw = c.sdss_coverage === true || c.sdss_coverage === false ? c.sdss_coverage : null;
  return {
    id,
    name: cleanStr(c.name, 160),
    short_name: cleanStr(c.short_name, 60),
    source: cleanStr(c.source, 200),
    ok: c.ok === true,
    error: cleanStr(c.error, 400),
    note: cleanStr(c.note, 240),
    coverage: covRaw,
    radius_arcsec: finkNumOrNull(c.radius_arcsec) ?? fallbackRadius,
    elapsed_sec: finkNumOrNull(c.elapsed_sec),
    n_galaxies: nRaw === null ? matches.length : Math.max(0, Math.floor(nRaw)),
    n_objects_seen: finkNumOrNull(c.n_objects_seen),
    n_non_galaxy_skipped: finkNumOrNull(c.n_non_galaxy_skipped),
    nearest,
    matches,
    sdss_coverage: sdssCovRaw,
    coverage_checked: c.coverage_checked === true,
    photoobj_count_2arcmin: finkNumOrNull(c.photoobj_count_2arcmin),
    coverage_radius_arcsec: finkNumOrNull(c.coverage_radius_arcsec),
    coverage_error: cleanStr(c.coverage_error, 240),
  };
}

function finkScalarMap(obj, maxKeys = 120) {
  const out = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  let n = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (n >= maxKeys) break;
    if (typeof k !== "string" || !/^[A-Za-z0-9_]{1,50}$/.test(k)) continue;
    if (v === null) { out[k] = null; n++; continue; }
    if (typeof v === "boolean") { out[k] = v; n++; continue; }
    if (typeof v === "number") { if (Number.isFinite(v)) { out[k] = v; n++; } continue; }
    if (typeof v === "string") { out[k] = v.slice(0, 300); n++; }
  }
  return out;
}

function finkPrvList(list) {
  if (!Array.isArray(list)) return [];
  const allowed = ["jd", "fid", "magpsf", "sigmapsf", "diffmaglim", "rb", "isdiffpos", "candid"];
  const out = [];
  for (const item of list.slice(-50)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = {};
    for (const k of allowed) {
      const v = item[k];
      if (v === null || v === undefined) continue;
      if (typeof v === "number" && Number.isFinite(v)) row[k] = v;
      else if (typeof v === "boolean") row[k] = v;
      else if (typeof v === "string") row[k] = v.slice(0, 80);
    }
    if (Object.keys(row).length) out.push(row);
  }
  return out;
}

function finkPayload(row) {
  let meta = {};
  try {
    const p = JSON.parse((row && row.payload) || "{}");
    if (p && typeof p === "object" && !Array.isArray(p)) meta = p;
  } catch {
    meta = {};
  }
  return meta;
}

function finkSlugOf(objectId) {
  return String(objectId || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

function finkCandidatePath(objectId, alertId) {
  const slug = finkSlugOf(objectId);
  if (!slug) return "";
  return `/psn-${slug}${alertId ? `?alert=${Number(alertId)}` : ""}`;
}

function finkSeparationArcsec(ra1, dec1, ra2, dec2) {
  const r1 = Number(ra1), d1 = Number(dec1), r2 = Number(ra2), d2 = Number(dec2);
  if (![r1, d1, r2, d2].every(Number.isFinite)) return null;
  const rad = Math.PI / 180;
  const dra = (r2 - r1) * rad;
  const ddec = (d2 - d1) * rad;
  const a = Math.sin(ddec / 2) ** 2 + Math.cos(d1 * rad) * Math.cos(d2 * rad) * Math.sin(dra / 2) ** 2;
  return (2 * Math.asin(Math.min(1, Math.sqrt(Math.max(0, a))))) * (180 / Math.PI) * 3600;
}

function tnsMarker(env) {
  const id = cleanStr(env.TNS_BOT_ID, 30);
  const name = cleanStr(env.TNS_BOT_NAME, 60);
  return `tns_marker{"tns_id":${id},"type":"bot","name":"${name}"}`;
}

function tnsConfigured(env) {
  return !!(cleanStr(env.TNS_API_KEY, 200) && cleanStr(env.TNS_BOT_ID, 30) && cleanStr(env.TNS_BOT_NAME, 60));
}

async function tnsApiPost(env, action, data) {
  if (!tnsConfigured(env)) throw new Error("TNS API 凭据尚未配置");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 16000);
  try {
    const res = await fetch(`https://www.wis-tns.org/api/get/${action}`, {
      method: "POST",
      headers: {
        "user-agent": tnsMarker(env),
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        api_key: env.TNS_API_KEY,
        data: JSON.stringify(data),
      }).toString(),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`TNS API HTTP ${res.status}`);
    let payload;
    try {
      payload = await res.json();
    } catch {
      throw new Error("TNS API 返回非 JSON 数据");
    }
    if (!payload || Number(payload.id_code) !== 200) {
      throw new Error(`TNS API 错误：${cleanStr(payload && payload.id_message, 160) || "未知错误"}`);
    }
    return payload.data;
  } catch (e) {
    if (e && e.name === "AbortError") throw new Error("TNS API 请求超时");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function shapeTnsObject(o, sep, matchedBy, radius) {
  const obj = o && typeof o === "object" ? o : {};
  const sepVal = finkNumOrNull(sep);
  const objType = obj.object_type && typeof obj.object_type === "object"
    ? (obj.object_type.name || obj.object_type.type || "")
    : (obj.object_type || "");
  const discFilter = obj.discmagfilter && typeof obj.discmagfilter === "object"
    ? (obj.discmagfilter.name || "")
    : (obj.discmagfilter || "");
  const reportGroup = obj.reporting_group && typeof obj.reporting_group === "object"
    ? (obj.reporting_group.group_name || obj.reporting_group.name || "")
    : (obj.reporting_group || "");
  return {
    objname: cleanStr(obj.objname, 80),
    prefix: cleanStr(obj.name_prefix || obj.prefix, 30),
    objid: obj.objid ?? null,
    object_type: cleanStr(objType, 100),
    ra: cleanStr(obj.ra, 40),
    dec: cleanStr(obj.dec, 40),
    radeg: finkNumOrNull(obj.radeg),
    decdeg: finkNumOrNull(obj.decdeg),
    separation_arcsec: sepVal === null ? null : Math.round(sepVal * 1000) / 1000,
    in_radius: sepVal !== null && sepVal <= radius + 0.05,
    matched_by: matchedBy,
    redshift: obj.redshift ?? null,
    hostname: cleanStr(obj.hostname, 160),
    host_redshift: obj.host_redshift ?? null,
    discoverydate: cleanStr(obj.discoverydate, 80),
    discoverymag: finkNumOrNull(obj.discoverymag),
    discmagfilter: cleanStr(discFilter, 30),
    internal_names: cleanStr(obj.internal_names, 500),
    reporting_group: cleanStr(reportGroup, 160),
  };
}

async function manualTnsLookup(env, alertRow, meta, radiusArcsec) {
  const ra = finkNumOrNull(meta.ra);
  const dec = finkNumOrNull(meta.dec);
  if (ra === null || dec === null) throw new Error("该候选缺少 RA/Dec，无法查询 TNS");
  const radius = Math.max(1, Math.min(Number(radiusArcsec) || 30, 120));
  const merged = new Map();
  const addItems = (items, kind) => {
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || !item.objname) continue;
      const key = String(item.objname);
      const cur = merged.get(key) || { ...item, matched_by: [] };
      if (!cur.matched_by.includes(kind)) cur.matched_by.push(kind);
      merged.set(key, cur);
    }
  };
  const coordMatches = await tnsApiPost(env, "search", {
    ra: String(ra), dec: String(dec), radius: String(radius), units: "arcsec",
  });
  addItems(coordMatches, "coordinate");
  let internalError = "";
  if (cleanStr(meta.objectId, 80)) {
    try {
      const internalMatches = await tnsApiPost(env, "search", { internal_name: String(meta.objectId) });
      addItems(internalMatches, "internal_name");
    } catch (e) {
      internalError = cleanStr(e && e.message ? e.message : e, 180);
    }
  }
  const details = [];
  const entries = [...merged.values()].slice(0, 8);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    try {
      const data = await tnsApiPost(env, "object", {
        objname: String(entry.objname), photometry: "0", spectra: "0",
      });
      const obj = Array.isArray(data) ? data[0] : data;
      if (!obj) continue;
      const sep = finkSeparationArcsec(ra, dec, obj.radeg, obj.decdeg);
      details.push(shapeTnsObject(obj, sep, entry.matched_by, radius));
    } catch (e) {
      details.push({
        objname: cleanStr(entry.objname, 80),
        prefix: cleanStr(entry.prefix, 30),
        objid: entry.objid ?? null,
        object_type: "",
        separation_arcsec: null,
        in_radius: false,
        matched_by: entry.matched_by,
        error: cleanStr(e && e.message ? e.message : e, 180),
      });
    }
    if (i + 1 < entries.length) await new Promise((r) => setTimeout(r, 250));
  }
  details.sort((a, b) => {
    const sa = a.separation_arcsec === null || a.separation_arcsec === undefined ? Infinity : a.separation_arcsec;
    const sb = b.separation_arcsec === null || b.separation_arcsec === undefined ? Infinity : b.separation_arcsec;
    return sa - sb;
  });
  const known = details.some((d) => d.in_radius || (Array.isArray(d.matched_by) && d.matched_by.includes("internal_name")));
  const nearest = details[0] || null;
  return {
    known,
    nearest,
    radius_arcsec: radius,
    matched_count: details.length,
    matches: details,
    internal_name_error: internalError,
    checked_at: new Date().toISOString(),
    source: "TNS API (get/search + get/object)",
  };
}

async function dispatchGaiaWorkflow(env, alertId, meta, radiusArcsec) {
  if (!env.GITHUB_TOKEN) return { ok: false, error: "尚未配置 GitHub 凭据（GITHUB_TOKEN）" };
  const repo = cleanStr(env.FINK_REPO, 160) || cleanStr(env.GITHUB_REPO, 160) || "Chenhao-Tang/cascn-member";
  const workflow = cleanStr(env.GAIA_WORKFLOW, 80) || "gaia-check.yml";
  const ref = cleanStr(env.FINK_REF, 80) || cleanStr(env.GITHUB_REF, 80) || "main";
  const apiUrl = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
  try {
    const res = await fetch(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "cascn-member",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ref,
        inputs: {
          alert_id: String(alertId),
          object_id: cleanStr(meta.objectId, 80),
          ra: String(meta.ra),
          dec: String(meta.dec),
          radius_arcsec: String(radiusArcsec),
        },
      }),
    });
    if (res.status === 204) return { ok: true };
    const text = (await res.text().catch(() => "")).slice(0, 240);
    return { ok: false, error: `GitHub 触发失败（HTTP ${res.status}）${text ? `：${text}` : ""}` };
  } catch (e) {
    return { ok: false, error: `GitHub 触发异常：${e && e.message ? e.message : e}` };
  }
}

async function dispatchSdssWorkflow(env, alertId, meta, radiusArcsec) {
  if (!env.GITHUB_TOKEN) return { ok: false, error: "尚未配置 GitHub 凭据（GITHUB_TOKEN）" };
  const repo = cleanStr(env.FINK_REPO, 160) || cleanStr(env.GITHUB_REPO, 160) || "Chenhao-Tang/cascn-member";
  const workflow = cleanStr(env.SDSS_WORKFLOW, 80) || "sdss-check.yml";
  const ref = cleanStr(env.FINK_REF, 80) || cleanStr(env.GITHUB_REF, 80) || "main";
  const apiUrl = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
  try {
    const res = await fetch(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "cascn-member",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ref,
        inputs: {
          alert_id: String(alertId),
          object_id: cleanStr(meta.objectId, 80),
          ra: String(meta.ra),
          dec: String(meta.dec),
          radius_arcsec: String(radiusArcsec),
        },
      }),
    });
    if (res.status === 204) return { ok: true };
    const text = (await res.text().catch(() => "")).slice(0, 240);
    return { ok: false, error: `GitHub 触发失败（HTTP ${res.status}）${text ? `：${text}` : ""}` };
  } catch (e) {
    return { ok: false, error: `GitHub 触发异常：${e && e.message ? e.message : e}` };
  }
}

async function dispatchSimbadWorkflow(env, alertId, meta, radiusArcsec) {
  if (!env.GITHUB_TOKEN) return { ok: false, error: "尚未配置 GitHub 凭据（GITHUB_TOKEN）" };
  const repo = cleanStr(env.FINK_REPO, 160) || cleanStr(env.GITHUB_REPO, 160) || "Chenhao-Tang/cascn-member";
  const workflow = cleanStr(env.SIMBAD_WORKFLOW, 80) || "simbad-check.yml";
  const ref = cleanStr(env.FINK_REF, 80) || cleanStr(env.GITHUB_REF, 80) || "main";
  const apiUrl = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
  try {
    const res = await fetch(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "cascn-member",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ref,
        inputs: {
          alert_id: String(alertId),
          object_id: cleanStr(meta.objectId, 80),
          ra: String(meta.ra),
          dec: String(meta.dec),
          radius_arcsec: String(radiusArcsec),
        },
      }),
    });
    if (res.status === 204) return { ok: true };
    const text = (await res.text().catch(() => "")).slice(0, 240);
    return { ok: false, error: `GitHub 触发失败（HTTP ${res.status}）${text ? `：${text}` : ""}` };
  } catch (e) {
    return { ok: false, error: `GitHub 触发异常：${e && e.message ? e.message : e}` };
  }
}

async function finkAlertById(env, id) {
  return env.DB.prepare(
    `SELECT id, scan_id, object_id, candid, pred, score, payload, status, triaged_at, triaged_by, created_at,
            (image_png IS NOT NULL AND image_png != '') AS has_image
       FROM fink_alerts WHERE id = ?`
  ).bind(Number(id)).first();
}

async function candidateDetailShape(env, row, metaOverride = null) {
  const meta = metaOverride || finkPayload(row);
  const shaped = shapeFinkAlertRow({
    ...row,
    payload: JSON.stringify(meta),
    has_image: row.has_image,
  });
  const slug = finkSlugOf(shaped.objectId);
  shaped.slug = slug;
  shaped.page_url = finkCandidatePath(shaped.objectId, 0);
  shaped.detail_url = finkCandidatePath(shaped.objectId, row.id);
  shaped.scan_id = row.scan_id;
  shaped.created_at = row.created_at;
  shaped.has_image = !!row.has_image;
  let scan = null;
  try {
    const s = await env.DB.prepare(
      "SELECT id, topic, status, summary, created_at, started_at, finished_at, error FROM fink_scans WHERE id = ?"
    ).bind(row.scan_id).first();
    if (s) {
      let summary = {};
      try { summary = JSON.parse(s.summary || "{}"); } catch { summary = {}; }
      scan = {
        id: s.id, topic: s.topic, status: s.status, created_at: s.created_at,
        started_at: s.started_at, finished_at: s.finished_at, error: s.error || "",
        summary,
      };
    }
  } catch {}
  let related = [];
  if (slug) {
    try {
      const r = await env.DB.prepare(
        `SELECT id, scan_id, candid, pred, score, status, created_at
           FROM fink_alerts WHERE LOWER(object_id) = ? ORDER BY created_at DESC, id DESC LIMIT 20`
      ).bind(slug).all();
      related = (r.results || []).map((x) => ({
        alert_id: x.id, scan_id: x.scan_id, candid: x.candid, pred: x.pred,
        score: x.score, status: x.status || "open", created_at: x.created_at,
        page_url: finkCandidatePath(shaped.objectId, x.id),
      }));
    } catch {}
  }
  let archive = null;
  try {
    const ar = await env.DB.prepare(
      "SELECT id, source, known_kind, known_name, known_type, separation_arcsec, created_at, updated_at FROM fink_archive WHERE object_id = ?"
    ).bind(shaped.objectId || row.object_id || "").first();
    if (ar) archive = { ...ar };
  } catch {}
  return { candidate: shaped, scan, related, archive };
}


function parseFinkResultAlert(a, summary, scan) {
  if (!a || typeof a !== "object") return null;
  const pred = cleanStr(a.pred, 20);
  if (!FINK_ALLOWED_PRED.includes(pred)) return null;
  const probs = {};
  const pRaw = a.probabilities && typeof a.probabilities === "object" ? a.probabilities : {};
  for (const k of ["bogus", "SN", "variable", "TDE"]) {
    const v = Number(pRaw[k]);
    if (Number.isFinite(v)) probs[k] = Math.round(v * 10000) / 10000;
  }
  const tc = a.tns_check && typeof a.tns_check === "object" ? a.tns_check : {};
  const gc = a.gaia_check && typeof a.gaia_check === "object" ? a.gaia_check : {};
  const rec = {
    objectId: cleanStr(a.objectId, 80),
    candid: cleanStr(a.candid, 80),
    ra: finkNumOrNull(a.ra),
    dec: finkNumOrNull(a.dec),
    jd: finkNumOrNull(a.jd),
    magpsf: finkNumOrNull(a.magpsf),
    sigmapsf: finkNumOrNull(a.sigmapsf),
    distnr: finkNumOrNull(a.distnr),
    fink_classification: cleanStr(a.fink_classification, 80),
    topic: cleanStr(a.topic || summary.topic || (scan && scan.topic) || "", 120),
    pred,
    pred_index: Number.isInteger(a.pred_index) ? a.pred_index : null,
    probabilities: probs,
    score: finkNumOrNull(a.score),
    fink_url: cleanStr(a.fink_url, 300),
    tns_check: {
      known: tc.known === true || !!(tc.manual && tc.manual.known),
      matched_name: cleanStr(tc.matched_name, 80),
      matched_type: cleanStr(tc.matched_type, 80),
      reason: cleanStr(tc.reason, 40),
      nearest_name: cleanStr(tc.nearest_name, 80),
      nearest_type: cleanStr(tc.nearest_type, 80),
      separation_arcsec: finkNumOrNull(tc.separation_arcsec),
      radius_arcsec: finkNumOrNull(tc.radius_arcsec) ?? summary.tns_radius_arcsec,
      csv_date: cleanStr(tc.csv_date || summary.tns_csv_date, 60),
    },
    gaia_check: {
      checked: gc.checked === true,
      variable: gc.variable === true,
      catalog: cleanStr(gc.catalog || summary.gaia_catalog || "AAVSO VSX (HEASARC aavsovsx VO cone search)", 120),
      is_vsx: gc.is_vsx === true || /vsx/i.test(cleanStr(gc.catalog || summary.gaia_catalog || "", 120)),
      radius_arcsec: finkNumOrNull(gc.radius_arcsec) ?? summary.gaia_radius_arcsec,
      n_sources: Number(gc.n_sources) || 0,
      nearest_source_id: cleanStr(gc.nearest_source_id || gc.name, 120),
      nearest_flag: cleanStr(gc.nearest_flag, 40),
      nearest_best_class: cleanStr(gc.nearest_best_class || gc.variability_type, 80),
      nearest_gmag: finkNumOrNull(gc.nearest_gmag ?? gc.max_mag),
      nearest_separation_arcsec: finkNumOrNull(gc.nearest_separation_arcsec),
      nearest_period: finkNumOrNull(gc.nearest_period ?? gc.period),
      possible_count: Number(gc.possible_count) || 0,
    },
    fink_candidate: finkScalarMap(a.fink_candidate, 140),
    prv_candidates: finkPrvList(a.prv_candidates),
    alert_meta: finkScalarMap(a.alert_meta, 12),
  };
  const kc = a.known_check && typeof a.known_check === "object" ? a.known_check : null;
  if (kc) {
    rec.known_check = {
      kind: cleanStr(kc.kind, 20),
      name: cleanStr(kc.name, 120),
      type: cleanStr(kc.type, 120),
      separation_arcsec: finkNumOrNull(kc.separation_arcsec),
      reason: cleanStr(kc.reason, 80),
    };
  }
  let img = "";
  const rawImg = typeof a.image_png_base64 === "string" ? a.image_png_base64.trim() : "";
  if (rawImg && rawImg.length <= 500000 && /^[A-Za-z0-9+/=\r\n]+$/.test(rawImg)) {
    img = rawImg.replace(/\s+/g, "");
  }
  return { rec, img };
}

async function handleFinkInternal(request, env, url) {
  const path = url.pathname;
  if (!env.VERIFY_SHARED_SECRET) {
    return bad("内部处理密钥未配置", 503, "fink_not_configured");
  }
  if (!verifySecretOk(request, env)) return bad("无权访问内部 Fink 接口", 403, "forbidden");

  if (path === "/api/fink/internal/tns-csv.zip") {
    if (request.method !== "GET") return bad("方法不允许", 405, "method_not_allowed");
    let lastErr = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const upstream = await fetch(TNS_PUBLIC_CSV_URL, {
          headers: { "User-Agent": TNS_GUEST_UA, "Accept": "application/zip" },
          redirect: "follow",
        });
        if (upstream.ok && upstream.body) {
          return new Response(upstream.body, {
            status: 200,
            headers: {
              "Content-Type": "application/zip",
              "Content-Disposition": 'inline; filename="tns_public_objects.csv.zip"',
              "Cache-Control": "no-store",
            },
          });
        }
        lastErr = `TNS HTTP ${upstream.status}`;
        await upstream.body?.cancel();
      } catch (e) {
        lastErr = e && e.message ? e.message : String(e);
      }
    }
    return bad(`TNS 公共 CSV 代理下载失败：${lastErr}`, 502, "tns_csv_proxy_failed");
  }

  const jm = path.match(/^\/api\/fink\/internal\/job\/(\d+)$/);
  if (jm) {
    if (request.method !== "GET") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(jm[1]);
    const scan = await env.DB.prepare("SELECT * FROM fink_scans WHERE id = ?").bind(id).first();
    if (!scan) return bad("Fink 查验任务不存在", 404, "not_found");
    const cfg = finkConfig(env);
    const topic = scan.topic || (cfg && cfg.topic) || FINK_TOPIC_DEFAULT;
    if (!["done", "failed"].includes(scan.status)) {
      const now = new Date().toISOString();
      await env.DB.prepare(
        "UPDATE fink_scans SET status = 'processing', started_at = COALESCE(started_at, ?), error = '' WHERE id = ?"
      )
        .bind(now, id)
        .run();
    }
    return json({
      ok: true,
      job: {
        id,
        topic,
        duration_sec: (cfg && cfg.duration) || 120,
        max_alerts: (cfg && cfg.maxAlerts) || 100,
      },
    });
  }

  const rm = path.match(/^\/api\/fink\/internal\/result\/(\d+)$/);
  if (rm) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(rm[1]);
    const scan = await env.DB.prepare("SELECT * FROM fink_scans WHERE id = ?").bind(id).first();
    if (!scan) return bad("Fink 查验任务不存在", 404, "not_found");
    let body;
    try {
      body = await request.json();
    } catch {
      return bad("Fink 结果 JSON 格式错误");
    }
    const summaryRaw = body && body.summary && typeof body.summary === "object" ? body.summary : {};
    const numOrNull = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : null);
    const summary = {
      topic: cleanStr(summaryRaw.topic || scan.topic, 120),
      started_at: cleanStr(summaryRaw.started_at, 60),
      finished_at: cleanStr(summaryRaw.finished_at, 60),
      duration_sec: Number(summaryRaw.duration_sec) || 0,
      alerts_seen: Number(summaryRaw.alerts_seen) || 0,
      alerts_classified: Number(summaryRaw.alerts_classified) || 0,
      decode_errors: Number(summaryRaw.decode_errors) || 0,
      class_counts: summaryRaw.class_counts && typeof summaryRaw.class_counts === "object"
        ? {
            bogus: Number(summaryRaw.class_counts.bogus) || 0,
            SN: Number(summaryRaw.class_counts.SN) || 0,
            variable: Number(summaryRaw.class_counts.variable) || 0,
            TDE: Number(summaryRaw.class_counts.TDE) || 0,
          }
        : { bogus: 0, SN: 0, variable: 0, TDE: 0 },
      model_candidates: Number(summaryRaw.model_candidates) || 0,
      tns_csv_date: cleanStr(summaryRaw.tns_csv_date, 60),
      tns_catalog_rows: Number(summaryRaw.tns_catalog_rows) || 0,
      tns_radius_arcsec: Number(summaryRaw.tns_radius_arcsec) || 30,
      tns_excluded: Number(summaryRaw.tns_excluded) || 0,
      tns_excluded_classes: summaryRaw.tns_excluded_classes && typeof summaryRaw.tns_excluded_classes === "object"
        ? {
            SN: Number(summaryRaw.tns_excluded_classes.SN) || 0,
            variable: Number(summaryRaw.tns_excluded_classes.variable) || 0,
            TDE: Number(summaryRaw.tns_excluded_classes.TDE) || 0,
          }
        : { SN: 0, variable: 0, TDE: 0 },
      tns_unknown: Number(summaryRaw.tns_unknown) || 0,
      gaia_catalog: cleanStr(summaryRaw.gaia_catalog, 120),
      gaia_radius_arcsec: Number(summaryRaw.gaia_radius_arcsec) || 5,
      gaia_checked: Number(summaryRaw.gaia_checked) || 0,
      gaia_excluded: Number(summaryRaw.gaia_excluded) || 0,
      gaia_excluded_classes: summaryRaw.gaia_excluded_classes && typeof summaryRaw.gaia_excluded_classes === "object"
        ? {
            SN: Number(summaryRaw.gaia_excluded_classes.SN) || 0,
            variable: Number(summaryRaw.gaia_excluded_classes.variable) || 0,
            TDE: Number(summaryRaw.gaia_excluded_classes.TDE) || 0,
          }
        : { SN: 0, variable: 0, TDE: 0 },
      gaia_excluded_objects: Array.isArray(summaryRaw.gaia_excluded_objects)
        ? summaryRaw.gaia_excluded_objects.slice(0, 50).map((x) => ({
            objectId: cleanStr(x && x.objectId, 80),
            pred: cleanStr(x && x.pred, 20),
            source_id: cleanStr(x && (x.source_id || x.name), 120),
            name: cleanStr(x && (x.name || x.source_id), 120),
            separation_arcsec: numOrNull(x && x.separation_arcsec),
            phot_variable_flag: cleanStr(x && (x.phot_variable_flag || "VSX"), 40),
            variability_type: cleanStr(x && x.variability_type, 60),
            phot_variable_best_class: cleanStr(x && (x.phot_variable_best_class || x.variability_type), 80),
            phot_variable_score: numOrNull(x && x.phot_variable_score),
            phot_g_mean_mag: numOrNull(x && (x.phot_g_mean_mag ?? x.max_mag)),
            max_mag: numOrNull(x && x.max_mag),
            period: numOrNull(x && x.period),
          }))
        : [],
      gaia_unknown: Number(summaryRaw.gaia_unknown) || 0,
      gaia_lookup_errors: Number(summaryRaw.gaia_lookup_errors) || 0,
      render_errors: Number(summaryRaw.render_errors) || 0,
      returned: 0,
      truncated: !!summaryRaw.truncated,
      elapsed_sec: Number(summaryRaw.elapsed_sec) || 0,
      model: (() => {
        const m = cleanStr(summaryRaw.model, 80);
        return !m || /^model_v\d+\.pt$/i.test(m) ? "ASTER" : m;
      })(),
      model_epoch: Number(summaryRaw.model_epoch) || null,
      model_val_acc: Number(summaryRaw.model_val_acc) || null,
    };
    const rawAlerts = Array.isArray(body && body.alerts) ? body.alerts : [];
    const alerts = [];
    const alertImages = [];
    for (const a of rawAlerts.slice(0, 300)) {
      const parsed = parseFinkResultAlert(a, summary, scan);
      if (!parsed) continue;
      alerts.push(parsed.rec);
      alertImages.push(parsed.img);
    }
    summary.returned = alerts.length;
    summary.gaia_unknown = alerts.length;
    summary.finished_at = summary.finished_at || new Date().toISOString();
    const nowIso = new Date().toISOString();
    await env.DB.prepare("DELETE FROM fink_alerts WHERE scan_id = ?").bind(id).run();
    // 旧查验中尚未处理的警报必须保留；同一对象已在警报库中（无论待处理还是已标记假目标）时不重复入箱。
    const existingOids = new Set();
    try {
      const ex = await env.DB.prepare("SELECT LOWER(object_id) AS oid FROM fink_alerts").all();
      for (const row of ex.results || []) {
        if (row && row.oid) existingOids.add(String(row.oid));
      }
    } catch {}
    const orderedAlerts = alerts
      .map((rec, idx) => ({ rec, img: alertImages[idx] || "", idx }))
      .sort((a, b) => (Number(b.rec.score) || 0) - (Number(a.rec.score) || 0) || a.idx - b.idx);
    const newAlerts = [];
    const newImages = [];
    const seenNewOids = new Set();
    let duplicatesSkipped = 0;
    for (const item of orderedAlerts) {
      const oid = String(item.rec.objectId || "").toLowerCase();
      if (!oid) continue;
      if (existingOids.has(oid) || seenNewOids.has(oid)) {
        duplicatesSkipped += 1;
        continue;
      }
      seenNewOids.add(oid);
      newAlerts.push(item.rec);
      newImages.push(item.img);
    }
    summary.new_alerts = newAlerts.length;
    summary.duplicates_skipped = duplicatesSkipped;
    const stmts = newAlerts.map((rec, idx) =>
      env.DB.prepare(
        `INSERT INTO fink_alerts (scan_id, object_id, candid, pred, score, payload, image_png, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        id,
        rec.objectId,
        rec.candid,
        rec.pred,
        rec.score,
        JSON.stringify(rec),
        newImages[idx] || "",
        nowIso
      )
    );
    for (let i = 0; i < stmts.length; i += 40) {
      await env.DB.batch(stmts.slice(i, i + 40));
    }
    // 已知目标进入档案夹（TNS / VSX 自动核查命中，或后续手动核查命中）
    const rawKnown = Array.isArray(body && body.known_alerts) ? body.known_alerts : [];
    const knownAlerts = [];
    const knownImages = [];
    for (const a of rawKnown.slice(0, 300)) {
      const parsed = parseFinkResultAlert(a, summary, scan);
      if (!parsed) continue;
      knownAlerts.push(parsed.rec);
      knownImages.push(parsed.img);
    }
    let knownSaved = 0;
    const seenKnown = new Set();
    for (let i = 0; i < knownAlerts.length; i++) {
      const rec = knownAlerts[i];
      const oid = String(rec.objectId || "").toLowerCase();
      if (!oid || seenKnown.has(oid)) continue;
      seenKnown.add(oid);
      const kc = rec.known_check && typeof rec.known_check === "object" ? rec.known_check : {};
      const tns = rec.tns_check && typeof rec.tns_check === "object" ? rec.tns_check : {};
      const gaia = rec.gaia_check && typeof rec.gaia_check === "object" ? rec.gaia_check : {};
      const kind = cleanStr(kc.kind || (tns.known ? "TNS" : (gaia.variable ? "VSX" : "known")), 20);
      const knownName = cleanStr(kc.name || (kind === "TNS" ? (tns.matched_name || tns.nearest_name) : (gaia.nearest_source_id || "")), 120);
      const knownType = cleanStr(kc.type || (kind === "TNS" ? (tns.matched_type || tns.nearest_type) : (gaia.nearest_best_class || "")), 120);
      const sep = kc.separation_arcsec !== undefined && kc.separation_arcsec !== null
        ? kc.separation_arcsec
        : (kind === "TNS" ? tns.separation_arcsec : gaia.nearest_separation_arcsec);
      const savedKnown = await saveFinkArchive(env, rec, {
        source: "auto",
        knownKind: kind === "known" ? "manual" : kind,
        knownName,
        knownType,
        separationArcsec: sep,
        reason: cleanStr(kc.reason || "auto_known", 80),
        scanId: id,
        alertId: null,
        imagePng: knownImages[i] || "",
        now: nowIso,
      });
      if (savedKnown.saved) knownSaved += 1;
      else console.error("saveFinkArchive failed:", seenKnown.size - 1, rec.objectId, savedKnown.error);
    }
    summary.known_returned = knownAlerts.length;
    summary.known_saved = knownSaved;
    await env.DB.prepare(
      `UPDATE fink_scans
          SET status = 'done', summary = ?, results = ?, error = '', finished_at = ?
        WHERE id = ?`
    )
      .bind(JSON.stringify(summary).slice(0, 30000), JSON.stringify(alerts).slice(0, 300000), nowIso, id)
      .run();
    return json({
      ok: true,
      saved: newAlerts.length,
      duplicates_skipped: duplicatesSkipped,
      images: newImages.filter(Boolean).length,
      archive_saved: knownSaved,
      known_returned: knownAlerts.length,
      status: "done",
      id,
    });
  }

  const fm = path.match(/^\/api\/fink\/internal\/fail\/(\d+)$/);
  if (fm) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(fm[1]);
    const scan = await env.DB.prepare("SELECT * FROM fink_scans WHERE id = ?").bind(id).first();
    if (!scan) return bad("Fink 查验任务不存在", 404, "not_found");
    let body = {};
    try {
      body = (await request.json()) || {};
    } catch {
      body = {};
    }
    const err = cleanStr(body.error || "Fink 云端处理失败", 600);
    await env.DB.prepare(
      "UPDATE fink_scans SET status = 'failed', error = ?, finished_at = ? WHERE id = ?"
    )
      .bind(err, new Date().toISOString(), id)
      .run();
    return json({ ok: true });
  }

  const gm = path.match(/^\/api\/fink\/internal\/manual-gaia-result\/(\d+)$/);
  if (gm) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(gm[1]);
    const alert = await finkAlertById(env, id);
    if (!alert) return bad("Fink 候选不存在", 404, "not_found");
    let body;
    try {
      body = (await request.json()) || {};
    } catch {
      return bad("变星核查结果 JSON 格式错误");
    }
    if (body.alert_id !== undefined && body.alert_id !== null && body.alert_id !== "" && Number(body.alert_id) !== id) {
      return bad("alert_id 不匹配");
    }
    const gc = body.gaia_check && typeof body.gaia_check === "object" ? body.gaia_check : body;
    const catalogRaw = cleanStr(gc.catalog || body.catalog || "gaiadr4.gaia_source", 120);
    const rawMatches = Array.isArray(gc.matches) ? gc.matches.slice(0, 100) : [];
    const isVsx = /vsx/i.test(catalogRaw) || rawMatches.some((m) => m && (typeof m.name === "string" || typeof m.variability_type === "string"));
    const matches = rawMatches.map((m) => ({
      name: cleanStr(m && (m.name || m.source_id), 120),
      source_id: cleanStr(m && m.source_id, 80),
      ra: finkNumOrNull(m && m.ra),
      dec: finkNumOrNull(m && m.dec),
      separation_arcsec: finkNumOrNull(m && m.separation_arcsec),
      variability_type: cleanStr(m && m.variability_type, 60),
      period: finkNumOrNull(m && m.period),
      period_flag: cleanStr(m && m.period_flag, 30),
      max_mag: finkNumOrNull(m && m.max_mag),
      max_mag_limit: cleanStr(m && m.max_mag_limit, 30),
      max_mag_flag: cleanStr(m && m.max_mag_flag, 30),
      max_mag_system: cleanStr(m && m.max_mag_system, 30),
      spect_type: cleanStr(m && m.spect_type, 60),
      ref_bibcode_1: cleanStr(m && m.ref_bibcode_1, 60),
      ref_bibcode_2: cleanStr(m && m.ref_bibcode_2, 60),
      phot_variable_flag: cleanStr(m && m.phot_variable_flag, 40).toUpperCase(),
      phot_variable_score: finkNumOrNull(m && m.phot_variable_score),
      phot_variable_best_class: cleanStr(m && m.phot_variable_best_class, 80),
      phot_g_mean_mag: finkNumOrNull(m && m.phot_g_mean_mag),
    })).filter((m) => m.name || m.source_id || m.variability_type || m.phot_variable_flag).sort((a, b) => {
      const sa = a.separation_arcsec === null ? Infinity : a.separation_arcsec;
      const sb = b.separation_arcsec === null ? Infinity : b.separation_arcsec;
      return sa - sb;
    });
    const variableMatches = isVsx
      ? matches.filter((m) => m.variability_type || m.name || m.source_id)
      : matches.filter((m) => m.phot_variable_flag === "VARIABLE");
    const nearest = matches[0] || null;
    const now = new Date().toISOString();
    const checkedAt = cleanStr(gc.checked_at || body.checked_at, 60) || now;
    const radius = finkNumOrNull(gc.radius_arcsec ?? body.radius_arcsec) ?? (isVsx ? 30 : 5);
    const prev = finkPayload(alert);
    const prevGc = prev.gaia_check && typeof prev.gaia_check === "object" ? prev.gaia_check : {};
    const outGaia = {
      ...prevGc,
      checked: true,
      variable: variableMatches.length > 0,
      catalog: catalogRaw,
      is_vsx: isVsx,
      radius_arcsec: radius,
      n_sources: matches.length,
      nearest_source_id: nearest ? (isVsx ? nearest.name : nearest.source_id) : "",
      nearest_flag: nearest ? (isVsx ? "VSX" : nearest.phot_variable_flag) : "",
      nearest_best_class: nearest ? (isVsx ? nearest.variability_type : nearest.phot_variable_best_class) : "",
      nearest_gmag: nearest ? (isVsx ? nearest.max_mag : nearest.phot_g_mean_mag) : null,
      nearest_separation_arcsec: nearest ? nearest.separation_arcsec : null,
      nearest_period: nearest ? nearest.period : null,
      possible_count: isVsx ? 0 : matches.filter((m) => m.phot_variable_flag === "POSSIBLE").length,
      matches,
      manual_status: "done",
      manual_checked_at: checkedAt,
      manual_error: "",
      manual: {
        source: isVsx
          ? "HEASARC xamin VO cone search, table aavsovsx (AAVSO VSX mirror)"
          : "Gaia DR4 Archive cone search",
        catalog: catalogRaw,
        checked_at: checkedAt,
        radius_arcsec: radius,
        elapsed_sec: finkNumOrNull(body.elapsed_sec ?? gc.elapsed_sec),
        n_sources: matches.length,
        variable_count: variableMatches.length,
      },
    };
    prev.gaia_check = outGaia;
    prev.updated_at = now;
    await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
      .bind(JSON.stringify(prev), id)
      .run();
    if (outGaia.variable) {
      const info = finkKnownInfoFromMeta(prev);
      await saveFinkArchive(env, {
        ...prev,
        objectId: prev.objectId || alert.object_id,
        candid: alert.candid || prev.candid || "",
        pred: alert.pred || prev.pred || "",
        score: alert.score ?? prev.score,
      }, {
        source: "manual-known",
        knownKind: info.kind,
        knownName: info.name,
        knownType: info.type,
        separationArcsec: info.separation_arcsec,
        reason: info.reason,
        scanId: alert.scan_id,
        alertId: id,
        imagePng: await finkAlertImagePng(env, id),
        now,
      });
      await syncFinkArchiveLabel(env, id, alert.pred || prev.pred || "", prev);
    }
    const detail = await candidateDetailShape(env, alert, prev);
    return json({ ok: true, saved: true, alert_id: id, gaia_check: outGaia, candidate: detail.candidate });
  }

  const gfm = path.match(/^\/api\/fink\/internal\/manual-gaia-fail\/(\d+)$/);
  if (gfm) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(gfm[1]);
    const alert = await finkAlertById(env, id);
    if (!alert) return bad("Fink 候选不存在", 404, "not_found");
    let body = {};
    try { body = (await request.json()) || {}; } catch { body = {}; }
    const now = new Date().toISOString();
    const prev = finkPayload(alert);
    const prevGc = prev.gaia_check && typeof prev.gaia_check === "object" ? prev.gaia_check : {};
    prev.gaia_check = {
      ...prevGc,
      manual_status: "failed",
      manual_error: cleanStr(body.error || "VSX 变星核查失败", 400),
      manual_failed_at: now,
    };
    prev.updated_at = now;
    await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
      .bind(JSON.stringify(prev), id)
      .run();
    return json({ ok: true, alert_id: id });
  }

  const srm = path.match(/^\/api\/fink\/internal\/manual-sdss-result\/(\d+)$/);
  if (srm) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(srm[1]);
    const alert = await finkAlertById(env, id);
    if (!alert) return bad("Fink 候选不存在", 404, "not_found");
    let body;
    try {
      body = (await request.json()) || {};
    } catch {
      return bad("SDSS 结果 JSON 格式错误");
    }
    if (body.alert_id !== undefined && body.alert_id !== null && body.alert_id !== "" && Number(body.alert_id) !== id) {
      return bad("alert_id 不匹配");
    }
    const sc = body.sdss_check && typeof body.sdss_check === "object" ? body.sdss_check : body;
    const rawMatches = Array.isArray(sc.matches) ? sc.matches.slice(0, 50) : [];
    const matches = rawMatches.map(finkSdssGalaxyShape).filter(Boolean).sort((a, b) => {
      const sa = a.separation_arcsec === null ? Infinity : a.separation_arcsec;
      const sb = b.separation_arcsec === null ? Infinity : b.separation_arcsec;
      return sa - sb;
    });
    let nearest = finkSdssGalaxyShape(sc.nearest);
    if (!nearest && matches.length) nearest = matches[0];
    if (nearest && !matches.some((m) => m.objID && nearest.objID && m.objID === nearest.objID)) {
      matches.unshift(nearest);
    }
    const now = new Date().toISOString();
    const checkedAt = cleanStr(sc.checked_at || body.checked_at, 60) || now;
    const radius = finkNumOrNull(sc.radius_arcsec ?? body.radius_arcsec) ?? 30;
    const rawCatalogs = Array.isArray(sc.catalogs) ? sc.catalogs.slice(0, 8) : [];
    const catalogsOut = rawCatalogs.map((c) => finkCatalogResultShape(c, radius)).filter(Boolean);
    let nearestAny = null;
    if (sc.nearest_any && typeof sc.nearest_any === "object" && !Array.isArray(sc.nearest_any)) {
      const na = sc.nearest_any;
      nearestAny = {
        catalog_id: cleanStr(na.catalog_id, 30),
        catalog: cleanStr(na.catalog, 80),
        name: cleanStr(na.name, 120),
        ra: finkNumOrNull(na.ra),
        dec: finkNumOrNull(na.dec),
        separation_arcsec: finkNumOrNull(na.separation_arcsec),
      };
    }
    const nGalaxies = finkNumOrNull(sc.n_galaxies);
    const sdssCoverageRaw = sc.sdss_coverage ?? body.sdss_coverage;
    const sdssCoverage = typeof sdssCoverageRaw === "boolean" ? sdssCoverageRaw : null;
    const coverageChecked = sc.coverage_checked === true || body.coverage_checked === true;
    const photoobjCountRaw = finkNumOrNull(sc.photoobj_count_2arcmin ?? body.photoobj_count_2arcmin);
    const photoobjCount = photoobjCountRaw === null ? null : Math.max(0, Math.floor(photoobjCountRaw));
    const coverageRadius = finkNumOrNull(sc.coverage_radius_arcsec ?? body.coverage_radius_arcsec);
    const coverageError = cleanStr(sc.coverage_error || body.coverage_error, 240);
    const prev = finkPayload(alert);
    const prevSc = prev.sdss_check && typeof prev.sdss_check === "object" ? prev.sdss_check : {};
    const outSc = {
      ...prevSc,
      checked: true,
      catalog: cleanStr(sc.catalog || "SDSS DR18 Galaxy (SkyServer, cumulative SDSS DR9+ imaging)", 120),
      source: cleanStr(sc.source || "SDSS SkyServer DR18 SQL Search", 160),
      radius_arcsec: radius,
      n_galaxies: nGalaxies === null ? matches.length : Math.max(0, Math.floor(nGalaxies)),
      nearest,
      matches,
      sdss_coverage: sdssCoverage,
      coverage_checked: coverageChecked,
      photoobj_count_2arcmin: photoobjCount,
      coverage_radius_arcsec: coverageRadius,
      coverage_error: coverageError,
      catalogs: catalogsOut,
      nearest_any: nearestAny,
      manual_status: "done",
      manual_checked_at: checkedAt,
      manual_error: "",
      manual: {
        source: cleanStr(sc.source || "SDSS SkyServer DR18 SQL Search", 160),
        catalog: cleanStr(sc.catalog || "SDSS DR18 Galaxy (SkyServer, cumulative SDSS DR9+ imaging)", 120),
        checked_at: checkedAt,
        radius_arcsec: radius,
        elapsed_sec: finkNumOrNull(body.elapsed_sec ?? sc.elapsed_sec),
        n_galaxies: nGalaxies === null ? matches.length : Math.max(0, Math.floor(nGalaxies)),
        sdss_coverage: sdssCoverage,
        coverage_checked: coverageChecked,
        photoobj_count_2arcmin: photoobjCount,
        coverage_radius_arcsec: coverageRadius,
        coverage_error: coverageError,
        n_catalogs: catalogsOut.length,
        n_catalogs_ok: catalogsOut.filter((c) => c.ok).length,
        catalog_ids: catalogsOut.map((c) => c.id),
      },
    };
    prev.sdss_check = outSc;
    prev.updated_at = now;
    await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
      .bind(JSON.stringify(prev), id)
      .run();
    const detail = await candidateDetailShape(env, alert, prev);
    return json({ ok: true, saved: true, alert_id: id, sdss_check: outSc, candidate: detail.candidate });
  }

  const sfm = path.match(/^\/api\/fink\/internal\/manual-sdss-fail\/(\d+)$/);
  if (sfm) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(sfm[1]);
    const alert = await finkAlertById(env, id);
    if (!alert) return bad("Fink 候选不存在", 404, "not_found");
    let body = {};
    try { body = (await request.json()) || {}; } catch { body = {}; }
    const now = new Date().toISOString();
    const prev = finkPayload(alert);
    const prevSc = prev.sdss_check && typeof prev.sdss_check === "object" ? prev.sdss_check : {};
    prev.sdss_check = {
      ...prevSc,
      manual_status: "failed",
      manual_error: cleanStr(body.error || "SDSS 最近星系查询失败", 400),
      manual_failed_at: now,
    };
    prev.updated_at = now;
    await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
      .bind(JSON.stringify(prev), id)
      .run();
    return json({ ok: true, alert_id: id });
  }

  const sbr = path.match(/^\/api\/fink\/internal\/manual-simbad-result\/(\d+)$/);
  if (sbr) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(sbr[1]);
    const alert = await finkAlertById(env, id);
    if (!alert) return bad("Fink 候选不存在", 404, "not_found");
    let body;
    try {
      body = (await request.json()) || {};
    } catch {
      return bad("SIMBAD 结果 JSON 格式错误");
    }
    if (body.alert_id !== undefined && body.alert_id !== null && body.alert_id !== "" && Number(body.alert_id) !== id) {
      return bad("alert_id 不匹配");
    }
    const sc = body.simbad_check && typeof body.simbad_check === "object" ? body.simbad_check : body;
    const rawMatches = Array.isArray(sc.matches) ? sc.matches.slice(0, 50) : [];
    const matches = rawMatches.map(finkSimbadObjectShape).filter(Boolean).sort((a, b) => {
      const sa = a.separation_arcsec === null ? Infinity : a.separation_arcsec;
      const sb = b.separation_arcsec === null ? Infinity : b.separation_arcsec;
      return sa - sb;
    });
    let nearest = finkSimbadObjectShape(sc.nearest);
    if (!nearest && matches.length) nearest = matches[0];
    if (nearest && !matches.some((m) => m.main_id && nearest.main_id && m.main_id === nearest.main_id)) {
      matches.unshift(nearest);
    }
    const now = new Date().toISOString();
    const checkedAt = cleanStr(sc.checked_at || body.checked_at, 60) || now;
    const radiusRaw = finkNumOrNull(sc.radius_arcsec ?? body.radius_arcsec) ?? 60;
    const radius = Math.max(5, Math.min(300, radiusRaw));
    const nRaw = finkNumOrNull(sc.n_objects);
    const nObjects = nRaw === null ? matches.length : Math.max(0, Math.floor(nRaw));
    const warnings = Array.isArray(sc.warnings)
      ? sc.warnings.slice(0, 10).map((w) => cleanStr(w, 240)).filter(Boolean)
      : [];
    const catalog = cleanStr(sc.catalog || "SIMBAD", 120) || "SIMBAD";
    const source = cleanStr(sc.source || "SIMBAD TAP (CDS; CfA Harvard / IDIA mirrors)", 160);
    const prev = finkPayload(alert);
    const prevSb = prev.simbad_check && typeof prev.simbad_check === "object" ? prev.simbad_check : {};
    const outSb = {
      ...prevSb,
      checked: true,
      catalog,
      source,
      radius_arcsec: radius,
      n_objects: nObjects,
      nearest,
      matches,
      warnings,
      manual_status: "done",
      manual_checked_at: checkedAt,
      manual_error: "",
      manual: {
        source,
        catalog,
        checked_at: checkedAt,
        radius_arcsec: radius,
        elapsed_sec: finkNumOrNull(body.elapsed_sec ?? sc.elapsed_sec),
        n_objects: nObjects,
        n_with_redshift: matches.filter((m) => m.rvz_redshift !== null || m.rvz_radvel !== null).length,
        nearest_main_id: nearest ? nearest.main_id : "",
      },
    };
    prev.simbad_check = outSb;
    prev.updated_at = now;
    await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
      .bind(JSON.stringify(prev), id)
      .run();
    const detail = await candidateDetailShape(env, alert, prev);
    return json({ ok: true, saved: true, alert_id: id, simbad_check: outSb, candidate: detail.candidate });
  }

  const sbf = path.match(/^\/api\/fink\/internal\/manual-simbad-fail\/(\d+)$/);
  if (sbf) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(sbf[1]);
    const alert = await finkAlertById(env, id);
    if (!alert) return bad("Fink 候选不存在", 404, "not_found");
    let body = {};
    try { body = (await request.json()) || {}; } catch { body = {}; }
    const now = new Date().toISOString();
    const prev = finkPayload(alert);
    const prevSb = prev.simbad_check && typeof prev.simbad_check === "object" ? prev.simbad_check : {};
    prev.simbad_check = {
      ...prevSb,
      manual_status: "failed",
      manual_error: cleanStr(body.error || "SIMBAD 查询失败", 400),
      manual_failed_at: now,
    };
    prev.updated_at = now;
    await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
      .bind(JSON.stringify(prev), id)
      .run();
    return json({ ok: true, alert_id: id });
  }

  return bad("接口不存在", 404, "not_found");
}

async function startFinkScan(env, userId, triggerKind = "manual") {
  const cfg = finkConfig(env);
  if (!cfg) return { ok: false, status: 503, error: "fink_not_configured", message: "Fink 凭据尚未配置（用户名 / 组名 / 流地址）" };
  const active = await env.DB.prepare(
    "SELECT id FROM fink_scans WHERE status IN ('queued', 'processing') ORDER BY id DESC LIMIT 1"
  ).first();
  if (active) {
    return { ok: false, status: 409, error: "fink_busy", message: `已有 Fink 查验任务 #${active.id} 正在进行，请等待完成` };
  }
  const kind = triggerKind === "auto" ? "auto" : "manual";
  const now = new Date().toISOString();
  const ins = await env.DB.prepare(
    "INSERT INTO fink_scans (requested_by, status, topic, trigger_kind, created_at) VALUES (?, 'queued', ?, ?, ?)"
  )
    .bind(userId, cfg.topic, kind, now)
    .run();
  const id = ins.meta.last_row_id;
  const trig = await triggerFinkWorkflow(env, id, cfg);
  if (!trig.ok) {
    await env.DB.prepare(
      "UPDATE fink_scans SET status = 'failed', error = ?, finished_at = ? WHERE id = ?"
    )
      .bind(`启动 Fink 查验失败：${trig.error}`.slice(0, 600), new Date().toISOString(), id)
      .run();
    const row = await env.DB.prepare("SELECT * FROM fink_scans WHERE id = ?").bind(id).first();
    return {
      ok: false,
      status: 502,
      error: "fink_trigger_failed",
      message: `启动 Fink 查验失败：${trig.error}`,
      scan: await finkScanShape(env, row),
    };
  }
  const row = await env.DB.prepare("SELECT * FROM fink_scans WHERE id = ?").bind(id).first();
  return {
    ok: true,
    scan: await finkScanShape(env, row),
    message: kind === "auto" ? "已自动启动每日 Fink 查验，正在拉取候选警报流" : "已启动 Fink 查验，正在拉取候选警报流",
  };
}

function pacificDateHour(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return { date: `${map.year}-${map.month}-${map.day}`, hour: Number(map.hour) };
}

async function maybeAutoFinkScan(env) {
  const auto = finkAutoConfig(env);
  if (!auto.enabled) return { skipped: "disabled" };
  const cfg = finkConfig(env);
  if (!cfg) return { skipped: "fink_not_configured" };
  const now = new Date();
  const pt = pacificDateHour(now);
  if (pt.hour !== auto.hourPt) return { skipped: "not_hour", pt_hour: pt.hour };
  try {
    const last = await env.DB.prepare(
      "SELECT id, created_at FROM fink_scans WHERE trigger_kind = 'auto' ORDER BY id DESC LIMIT 1"
    ).first();
    if (last) {
      const lastPt = pacificDateHour(new Date(last.created_at));
      if (lastPt.date === pt.date) return { skipped: "already_ran_today", scan_id: last.id };
    }
  } catch {}
  let sys = null;
  try {
    sys = await env.DB.prepare("SELECT id FROM users WHERE role = 'system' ORDER BY id ASC LIMIT 1").first();
  } catch {}
  if (!sys) {
    console.error("auto Fink scan skipped: no system user");
    return { skipped: "no_system_user" };
  }
  const res = await startFinkScan(env, sys.id, "auto");
  if (!res.ok) {
    console.error("auto Fink scan failed:", res.message || res.error);
    return { ok: false, error: res.error, message: res.message };
  }
  console.log(`auto Fink scan #${res.scan.id} triggered for PT ${pt.date} ${String(auto.hourPt).padStart(2, "0")}:00`);
  return { ok: true, scan_id: res.scan.id, date: pt.date };
}

async function handleFink(request, env, user, path) {
  if (!user || user.role !== "system") {
    return bad("仅超级管理员可以使用 Fink 超新星查验", 403, "forbidden");
  }

  const imgMatch = path.match(/^\/api\/fink\/alerts\/(\d+)\/image$/);
  if (imgMatch) {
    if (request.method !== "GET") return bad("方法不允许", 405, "method_not_allowed");
    const alert = await env.DB.prepare("SELECT image_png FROM fink_alerts WHERE id = ?")
      .bind(Number(imgMatch[1]))
      .first();
    if (!alert || !alert.image_png) return bad("三视图不存在", 404, "not_found");
    let bytes;
    try {
      const raw = atob(alert.image_png);
      bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    } catch {
      return bad("三视图数据损坏", 500, "bad_image");
    }
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": "image/png",
        "cache-control": "private, max-age=3600",
      },
    });
  }

  const archImgMatch = path.match(/^\/api\/fink\/archive\/(\d+)\/image$/);
  if (archImgMatch) {
    if (request.method !== "GET") return bad("方法不允许", 405, "method_not_allowed");
    const row = await env.DB.prepare("SELECT image_png FROM fink_archive WHERE id = ?")
      .bind(Number(archImgMatch[1]))
      .first();
    if (!row || !row.image_png) return bad("三视图不存在", 404, "not_found");
    let bytes;
    try {
      const raw = atob(row.image_png);
      bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    } catch {
      return bad("三视图数据损坏", 500, "bad_image");
    }
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": "image/png",
        "cache-control": "private, max-age=3600",
      },
    });
  }

  const cm = path.match(/^\/api\/fink\/candidates\/([A-Za-z0-9_-]+)$/);
  if (cm) {
    if (request.method !== "GET") return bad("方法不允许", 405, "method_not_allowed");
    let slug = decodeURIComponent(cm[1]).toLowerCase();
    if (slug.startsWith("psn-")) slug = slug.slice(4);
    if (!/^[a-z0-9][a-z0-9_-]{1,79}$/.test(slug)) return bad("候选页面地址无效", 400, "bad_slug");
    const url = new URL(request.url);
    const wantAlert = Number(url.searchParams.get("alert_id") || url.searchParams.get("alert") || 0);
    let primary = null;
    if (wantAlert > 0) {
      primary = await env.DB.prepare(
        `SELECT id, scan_id, object_id, candid, pred, score, payload, status, triaged_at, created_at,
                (image_png IS NOT NULL AND image_png != '') AS has_image
           FROM fink_alerts WHERE id = ? AND LOWER(object_id) = ?`
      ).bind(wantAlert, slug).first();
    } else {
      primary = await env.DB.prepare(
        `SELECT id, scan_id, object_id, candid, pred, score, payload, status, triaged_at, created_at,
                (image_png IS NOT NULL AND image_png != '') AS has_image
           FROM fink_alerts WHERE LOWER(object_id) = ?
          ORDER BY created_at DESC, id DESC LIMIT 1`
      ).bind(slug).first();
    }
    if (!primary) return bad("Fink 候选不存在或尚未回传", 404, "not_found");
    const detail = await candidateDetailShape(env, primary);
    return json({ ok: true, slug, ...detail });
  }

  const tm = path.match(/^\/api\/fink\/alerts\/(\d+)\/tns-check$/);
  if (tm) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(tm[1]);
    const alert = await finkAlertById(env, id);
    if (!alert) return bad("Fink 候选不存在", 404, "not_found");
    let body = {};
    try { body = (await request.json()) || {}; } catch { body = {}; }
    const meta = finkPayload(alert);
    try {
      const res = await manualTnsLookup(env, alert, meta, body.radius_arcsec);
      const now = new Date().toISOString();
      const prevTc = meta.tns_check && typeof meta.tns_check === "object" ? meta.tns_check : {};
      const nearest = res.nearest || null;
      const tnsCheck = {
        ...prevTc,
        known: !!res.known,
        nearest_name: nearest ? nearest.objname : "",
        nearest_type: nearest ? (nearest.object_type || nearest.prefix || "") : "",
        separation_arcsec: nearest ? nearest.separation_arcsec : null,
        radius_arcsec: res.radius_arcsec,
        manual: {
          checked_at: res.checked_at,
          source: res.source,
          radius_arcsec: res.radius_arcsec,
          known: !!res.known,
          matched_count: res.matched_count,
          matches: res.matches,
          internal_name_error: res.internal_name_error || "",
          internal_name_queried: cleanStr(meta.objectId, 80),
        },
      };
      meta.tns_check = tnsCheck;
      meta.updated_at = now;
      await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
        .bind(JSON.stringify(meta), id)
        .run();
      if (tnsCheck.known) {
        const info = finkKnownInfoFromMeta(meta);
        await saveFinkArchive(env, {
          ...meta,
          objectId: meta.objectId || alert.object_id,
          candid: alert.candid || meta.candid || "",
          pred: alert.pred || meta.pred || "",
          score: alert.score ?? meta.score,
        }, {
          source: "manual-known",
          knownKind: info.kind,
          knownName: info.name,
          knownType: info.type,
          separationArcsec: info.separation_arcsec,
          reason: info.reason,
          scanId: alert.scan_id,
          alertId: id,
          imagePng: await finkAlertImagePng(env, id),
          createdBy: user.id,
          now,
        });
        await syncFinkArchiveLabel(env, id, alert.pred || meta.pred || "", meta);
      }
      const detail = await candidateDetailShape(env, alert, meta);
      return json({ ok: true, saved: true, alert_id: id, tns_check: tnsCheck, candidate: detail.candidate });
    } catch (e) {
      return json({
        ok: false,
        error: "tns_api_error",
        message: cleanStr(e && e.message ? e.message : e, 300) || "TNS API 查询失败",
      }, 502);
    }
  }

  const gam = path.match(/^\/api\/fink\/alerts\/(\d+)\/(?:gaia|vsx)-check$/);
  if (gam) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(gam[1]);
    const alert = await finkAlertById(env, id);
    if (!alert) return bad("Fink 候选不存在", 404, "not_found");
    let body = {};
    try { body = (await request.json()) || {}; } catch { body = {}; }
    const meta = finkPayload(alert);
    const ra = finkNumOrNull(meta.ra);
    const dec = finkNumOrNull(meta.dec);
    if (ra === null || dec === null) return bad("该候选缺少 RA/Dec，无法查询 AAVSO VSX", 400, "bad_coords");
    const radius = Math.max(2, Math.min(Number(body.radius_arcsec) || 30, 120));
    const now = new Date().toISOString();
    const prevGc = meta.gaia_check && typeof meta.gaia_check === "object" ? meta.gaia_check : {};
    meta.gaia_check = {
      ...prevGc,
      manual_status: "pending",
      manual_requested_at: now,
      manual_requested_by: user.username,
      manual_radius_arcsec: radius,
      manual_error: "",
    };
    meta.updated_at = now;
    await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
      .bind(JSON.stringify(meta), id)
      .run();
    const trig = await dispatchGaiaWorkflow(env, id, meta, radius);
    if (!trig.ok) {
      meta.gaia_check.manual_status = "failed";
      meta.gaia_check.manual_error = cleanStr(`启动云端 VSX 查询失败：${trig.error}`, 400);
      meta.gaia_check.manual_failed_at = new Date().toISOString();
      await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
        .bind(JSON.stringify(meta), id)
        .run();
      const detail = await candidateDetailShape(env, alert, meta);
      return json({
        ok: false, error: "vsx_trigger_failed",
        message: meta.gaia_check.manual_error,
        candidate: detail.candidate,
      }, 502);
    }
    const detail = await candidateDetailShape(env, alert, meta);
    return json({
      ok: true, pending: true, alert_id: id,
      message: "已提交 AAVSO VSX 手动查询任务，等待 GitHub Action 返回结果…",
      candidate: detail.candidate,
    }, 202);
  }

  const scm = path.match(/^\/api\/fink\/alerts\/(\d+)\/sdss-check$/);
  if (scm) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(scm[1]);
    const alert = await finkAlertById(env, id);
    if (!alert) return bad("Fink 候选不存在", 404, "not_found");
    let body = {};
    try { body = (await request.json()) || {}; } catch { body = {}; }
    const meta = finkPayload(alert);
    const ra = finkNumOrNull(meta.ra);
    const dec = finkNumOrNull(meta.dec);
    if (ra === null || dec === null) return bad("该候选缺少 RA/Dec，无法查询 SDSS 星系", 400, "bad_coords");
    const radius = Math.max(5, Math.min(Number(body.radius_arcsec) || 30, 120));
    const now = new Date().toISOString();
    const prevSc = meta.sdss_check && typeof meta.sdss_check === "object" ? meta.sdss_check : {};
    meta.sdss_check = {
      ...prevSc,
      manual_status: "pending",
      manual_requested_at: now,
      manual_requested_by: user.username,
      manual_radius_arcsec: radius,
      manual_error: "",
    };
    meta.updated_at = now;
    await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
      .bind(JSON.stringify(meta), id)
      .run();
    const trig = await dispatchSdssWorkflow(env, id, meta, radius);
    if (!trig.ok) {
      meta.sdss_check.manual_status = "failed";
      meta.sdss_check.manual_error = cleanStr(`启动云端 SDSS 查询失败：${trig.error}`, 400);
      meta.sdss_check.manual_failed_at = new Date().toISOString();
      await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
        .bind(JSON.stringify(meta), id)
        .run();
      const detail = await candidateDetailShape(env, alert, meta);
      return json({
        ok: false, error: "sdss_trigger_failed",
        message: meta.sdss_check.manual_error,
        candidate: detail.candidate,
      }, 502);
    }
    const detail = await candidateDetailShape(env, alert, meta);
    return json({
      ok: true, pending: true, alert_id: id,
      message: "已提交 SDSS 最近星系查询任务，等待 GitHub Action 返回结果…",
      candidate: detail.candidate,
    }, 202);
  }

  const sbm = path.match(/^\/api\/fink\/alerts\/(\d+)\/simbad-check$/);
  if (sbm) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(sbm[1]);
    const alert = await finkAlertById(env, id);
    if (!alert) return bad("Fink 候选不存在", 404, "not_found");
    let body = {};
    try { body = (await request.json()) || {}; } catch { body = {}; }
    const meta = finkPayload(alert);
    const ra = finkNumOrNull(meta.ra);
    const dec = finkNumOrNull(meta.dec);
    if (ra === null || dec === null) return bad("该候选缺少 RA/Dec，无法查询 SIMBAD", 400, "bad_coords");
    const radius = Math.max(5, Math.min(Number(body.radius_arcsec) || 60, 300));
    const now = new Date().toISOString();
    const prevSb = meta.simbad_check && typeof meta.simbad_check === "object" ? meta.simbad_check : {};
    meta.simbad_check = {
      ...prevSb,
      manual_status: "pending",
      manual_requested_at: now,
      manual_requested_by: user.username,
      manual_radius_arcsec: radius,
      manual_error: "",
    };
    meta.updated_at = now;
    await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
      .bind(JSON.stringify(meta), id)
      .run();
    const trig = await dispatchSimbadWorkflow(env, id, meta, radius);
    if (!trig.ok) {
      meta.simbad_check.manual_status = "failed";
      meta.simbad_check.manual_error = cleanStr(`启动云端 SIMBAD 查询失败：${trig.error}`, 400);
      meta.simbad_check.manual_failed_at = new Date().toISOString();
      await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
        .bind(JSON.stringify(meta), id)
        .run();
      const detail = await candidateDetailShape(env, alert, meta);
      return json({
        ok: false, error: "simbad_trigger_failed",
        message: meta.simbad_check.manual_error,
        candidate: detail.candidate,
      }, 502);
    }
    const detail = await candidateDetailShape(env, alert, meta);
    return json({
      ok: true, pending: true, alert_id: id,
      message: "已提交 SIMBAD 手动查询任务，等待 GitHub Action 返回结果…",
      candidate: detail.candidate,
    }, 202);
  }

  const acm = path.match(/^\/api\/fink\/alerts\/(\d+)\/alerce-check$/);
  if (acm) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(acm[1]);
    const alert = await finkAlertById(env, id);
    if (!alert) return bad("Fink 候选不存在", 404, "not_found");
    let body = {};
    try { body = (await request.json()) || {}; } catch { body = {}; }
    const meta = finkPayload(alert);
    const objectId = cleanStr(meta.objectId || alert.object_id, 80);
    if (!objectId) return bad("该候选缺少 objectId，无法查询 ALeRCE", 400, "bad_object_id");
    const ra = finkNumOrNull(meta.ra);
    const dec = finkNumOrNull(meta.dec);
    if (ra === null || dec === null) return bad("该候选缺少 RA/Dec，无法查询 ALeRCE", 400, "bad_coords");
    const radius = Math.max(10, Math.min(Number(body.radius_arcsec) || 300, 1800));
    const now = new Date().toISOString();
    const prevAc = meta.alerce_check && typeof meta.alerce_check === "object" ? meta.alerce_check : {};
    meta.alerce_check = {
      ...prevAc,
      manual_status: "pending",
      manual_requested_at: now,
      manual_requested_by: user.username,
      manual_radius_arcsec: radius,
      manual_error: "",
    };
    meta.updated_at = now;
    await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
      .bind(JSON.stringify(meta), id)
      .run();
    try {
      const ac = await runAlerceCheck(objectId, ra, dec, radius);
      const checkedAt = new Date().toISOString();
      meta.alerce_check = {
        ...ac,
        checked: true,
        checked_at: checkedAt,
        manual_status: "done",
        manual_checked_at: checkedAt,
        manual_requested_at: now,
        manual_requested_by: user.username,
        manual_radius_arcsec: radius,
        manual_error: "",
        manual: {
          source: "ALeRCE 公共 API（Worker 服务端直接请求，无 API Key）",
          ztf_api: "https://api.alerce.online",
          lsst_api: "https://api-lsst.alerce.online",
          checked_at: checkedAt,
          elapsed_sec: ac.elapsed_sec,
          radius_arcsec: radius,
          object_id: objectId,
        },
      };
      meta.updated_at = checkedAt;
      await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
        .bind(JSON.stringify(meta), id)
        .run();
      const detail = await candidateDetailShape(env, alert, meta);
      const ztf = ac.ztf || {};
      const lsst = ac.lsst || {};
      const message = ztf.found
        ? `ALeRCE 查询完成：ZTF ${Number(ztf.n_detections) || 0} 条探测 / ${Number(ztf.n_non_detections) || 0} 条未探测 / ${Number(ztf.n_forced_photometry) || 0} 条强制测光；LSST 半径内 ${Number(lsst.n_objects) || 0} 个对象`
        : `ALeRCE 查询完成：未找到 ZTF 对象；LSST 半径内 ${Number(lsst.n_objects) || 0} 个对象`;
      return json({
        ok: true, saved: true, alert_id: id,
        message,
        alerce_check: meta.alerce_check,
        candidate: detail.candidate,
      });
    } catch (e) {
      const err = cleanStr(e && e.message ? e.message : e, 400) || "ALeRCE API 查询失败";
      meta.alerce_check = {
        ...prevAc,
        manual_status: "failed",
        manual_requested_at: now,
        manual_requested_by: user.username,
        manual_radius_arcsec: radius,
        manual_error: err,
        manual_failed_at: new Date().toISOString(),
      };
      meta.updated_at = new Date().toISOString();
      await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
        .bind(JSON.stringify(meta), id)
        .run();
      const detail = await candidateDetailShape(env, alert, meta);
      return json({
        ok: false, error: "alerce_query_failed",
        message: err,
        candidate: detail.candidate,
      }, 502);
    }
  }

  const fpm = path.match(/^\/api\/fink\/alerts\/(\d+)\/(?:false-positive|dismiss)$/);
  if (fpm) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(fpm[1]);
    const alert = await finkAlertById(env, id);
    if (!alert) return bad("Fink 候选不存在", 404, "not_found");
    let body = {};
    try { body = (await request.json()) || {}; } catch { body = {}; }
    const now = new Date().toISOString();
    const note = cleanStr(body.note, 300);
    await env.DB.prepare(
      `UPDATE fink_alerts SET status = 'false_positive', triaged_at = ?, triaged_by = ? WHERE id = ?`
    ).bind(now, user.id, id).run();
    if (note) {
      // 记录处置备注，便于后续审计（不改变 status）
      const meta = finkPayload(alert);
      meta.triage_note = note;
      await env.DB.prepare("UPDATE fink_alerts SET payload = ? WHERE id = ?")
        .bind(JSON.stringify(meta), id).run();
    }
    return json({ ok: true, alert_id: id, status: "false_positive", triaged_at: now });
  }

  const labelMatch = path.match(/^\/api\/fink\/alerts\/(\d+)\/label$/);
  if (labelMatch) {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const id = Number(labelMatch[1]);
    const alert = await finkAlertById(env, id);
    if (!alert) return bad("Fink 候选不存在", 404, "not_found");
    let body = {};
    try { body = (await request.json()) || {}; } catch { body = {}; }
    const pred = cleanStr(body.pred, 20);
    if (!FINK_ALLOWED_PRED.includes(pred)) {
      return bad("标签只能更正为 SN / variable / TDE", 400, "bad_label");
    }
    const meta = finkPayload(alert);
    const current = cleanStr(alert.pred || meta.pred, 20);
    if (pred === current) return bad("标签未发生变化", 400, "label_unchanged");
    const original = cleanStr(meta.pred_original || current, 20);
    const now = new Date().toISOString();
    const by = cleanStr(user.username || user.display_name || user.id, 60);
    const history = Array.isArray(meta.label_history) ? meta.label_history.slice(-19) : [];
    history.push({ from: current, to: pred, at: now, by });
    meta.pred_original = original;
    meta.label_history = history;
    if (pred === original) {
      delete meta.label_corrected_at;
      delete meta.label_corrected_by;
    } else {
      meta.label_corrected_at = now;
      meta.label_corrected_by = by;
    }
    meta.updated_at = now;
    await env.DB.prepare("UPDATE fink_alerts SET pred = ?, payload = ? WHERE id = ?")
      .bind(pred, JSON.stringify(meta), id)
      .run();
    await syncFinkArchiveLabel(env, id, pred, meta);
    const updated = await finkAlertById(env, id);
    const detail = await candidateDetailShape(env, updated, meta);
    return json({
      ok: true,
      alert_id: id,
      pred,
      pred_original: original,
      label_corrected: pred !== original,
      message: pred === original ? "已恢复原始 ASTER 标签" : "候选标签已更正",
      candidate: detail.candidate,
    });
  }

  if (path === "/api/fink/archive") {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    let body = {};
    try { body = (await request.json()) || {}; } catch { body = {}; }
    let alert = null;
    if (body.alert_id) {
      alert = await finkAlertById(env, Number(body.alert_id));
    } else if (body.object_id) {
      alert = await env.DB.prepare(
        `SELECT id, scan_id, object_id, candid, pred, score, payload, status, triaged_at, created_at,
                (image_png IS NOT NULL AND image_png != '') AS has_image
           FROM fink_alerts WHERE LOWER(object_id) = LOWER(?) ORDER BY created_at DESC, id DESC LIMIT 1`
      ).bind(cleanStr(body.object_id, 80)).first();
    }
    if (!alert) return bad("未找到要加入档案夹的候选", 404, "not_found");
    const existing = await env.DB.prepare("SELECT id FROM fink_archive WHERE object_id = ?")
      .bind(alert.object_id)
      .first();
    if (existing) {
      return json({ ok: true, already: true, archive_id: existing.id, message: "该目标已在档案夹中" });
    }
    const meta = finkPayload(alert);
    const info = finkKnownInfoFromMeta(meta);
    const now = new Date().toISOString();
    const saved = await saveFinkArchive(env, {
      ...meta,
      objectId: meta.objectId || alert.object_id,
      candid: alert.candid || meta.candid || "",
      pred: alert.pred || meta.pred || "",
      score: alert.score ?? meta.score,
    }, {
      source: "manual",
      knownKind: info.kind === "manual" ? "manual" : info.kind,
      knownName: info.name,
      knownType: info.type,
      separationArcsec: info.separation_arcsec,
      reason: "manual_add",
      scanId: alert.scan_id,
      alertId: alert.id,
      imagePng: await finkAlertImagePng(env, alert.id),
      createdBy: user.id,
      now,
    });
    if (!saved.saved) return bad(`加入档案夹失败${saved.error ? `：${saved.error}` : ""}`, 500, "archive_failed");
    return json({ ok: true, saved: true, archive_id: saved.id, message: "已加入档案夹" });
  }

  if (path === "/api/fink/archive/delete") {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    let body = {};
    try { body = (await request.json()) || {}; } catch { body = {}; }
    const ids = (Array.isArray(body.ids) ? body.ids : [])
      .map((x) => Number(x))
      .filter((x) => Number.isInteger(x) && x > 0)
      .slice(0, 500);
    if (!ids.length) return bad("请选择要删除的档案夹目标", 400, "bad_ids");
    const placeholders = ids.map(() => "?").join(",");
    const res = await env.DB.prepare(`DELETE FROM fink_archive WHERE id IN (${placeholders})`)
      .bind(...ids)
      .run();
    return json({ ok: true, deleted: (res.meta && res.meta.changes) || 0, ids });
  }

  if (path === "/api/fink/scans") {
    if (request.method !== "GET") return bad("方法不允许", 405, "method_not_allowed");
    const { results: scanRows } = await env.DB.prepare(
      "SELECT * FROM fink_scans ORDER BY id DESC LIMIT 20"
    ).all();
    const rows = scanRows || [];
    const alertMap = {};
    if (rows.length) {
      try {
        const ids = rows.map((r) => r.id);
        const placeholders = ids.map(() => "?").join(",");
        const { results: alertRows } = await env.DB.prepare(
          `SELECT id, scan_id, object_id, candid, pred, score, payload, status, triaged_at, created_at,
                  (image_png IS NOT NULL AND image_png != '') AS has_image
             FROM fink_alerts WHERE scan_id IN (${placeholders})
            ORDER BY score DESC, id ASC`
        )
          .bind(...ids)
          .all();
        for (const a of alertRows || []) {
          if (!alertMap[a.scan_id]) alertMap[a.scan_id] = [];
          alertMap[a.scan_id].push(a);
        }
      } catch {
        // Migration might not have run yet on a fresh database; legacy
        // results in fink_scans still render below.
      }
    }
    const scans = [];
    for (const row of rows) scans.push(await finkScanShape(env, row, alertMap[row.id] || []));
    let inbox = [];
    try {
      const ib = await env.DB.prepare(
        `SELECT id, scan_id, object_id, candid, pred, score, payload, status, triaged_at, created_at,
                (image_png IS NOT NULL AND image_png != '') AS has_image
           FROM fink_alerts
          WHERE status = 'open'
          ORDER BY scan_id DESC, score DESC, id ASC
          LIMIT 500`
      ).all();
      inbox = (ib.results || []).map(shapeFinkAlertRow);
    } catch {
      inbox = [];
    }
    let archive = [];
    try {
      const ar = await env.DB.prepare(
        `SELECT id, object_id, candid, pred, score, source, known_kind, known_name, known_type,
                separation_arcsec, reason, scan_id, alert_id, payload, created_by, created_at, updated_at,
                (image_png IS NOT NULL AND image_png != '') AS has_image
           FROM fink_archive
          ORDER BY updated_at DESC, id DESC
          LIMIT 300`
      ).all();
      archive = (ar.results || []).map(shapeFinkArchiveRow);
    } catch {
      archive = [];
    }
    return json({
      ok: true,
      scans,
      inbox,
      inbox_count: inbox.length,
      archive,
      archive_count: archive.length,
      auto: finkAutoInfo(env),
    });
  }

  if (path === "/api/fink/check") {
    if (request.method !== "POST") return bad("方法不允许", 405, "method_not_allowed");
    const res = await startFinkScan(env, user.id, "manual");
    if (!res.ok) {
      const payload = { ok: false, error: res.error, message: res.message };
      if (res.scan) payload.scan = res.scan;
      return json(payload, res.status || 500);
    }
    return json({ ok: true, scan: res.scan, message: res.message }, 201);
  }

  return bad("接口不存在", 404, "not_found");
}

// 定时清理：删除超过 15 天且未获长期保存批准的上传文件（B2 版本 / KV 分块 + D1 记录）
async function cleanupExpiredUploads(env) {
  const cutoff = new Date(Date.now() - UPLOAD_RETENTION_DAYS * 86400000).toISOString();
  const { results } = await env.DB.prepare(
    "SELECT id, user_id, object_key, filename, chunks, storage, remote_id FROM uploads WHERE keep = 0 AND created_at < ? ORDER BY id ASC LIMIT 12"
  )
    .bind(cutoff)
    .all();
  const cfg = getB2Config(env);
  let deleted = 0;
  for (const rec of results || []) {
    try {
      if (rec.storage === "b2" || rec.remote_id) {
        if (!cfg) {
          console.error("cleanupExpiredUploads skipped (B2 not configured)", rec.id);
          continue;
        }
        await b2PurgeKey(cfg, rec.object_key);
      } else if (env.UPLOADS) {
        for (let i = 0; i < (rec.chunks || 1); i++) {
          await env.UPLOADS.delete(`${rec.object_key}.part${i}`);
        }
      }
      await purgeChecksForUpload(env, rec);
      const now = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare("DELETE FROM uploads WHERE id = ?").bind(rec.id),
        env.DB.prepare(
          "UPDATE requests SET status='rejected', decision_note=?, decided_at=? WHERE kind='keep_upload' AND ref_id = ? AND status='pending'"
        ).bind("文件已到期自动删除", now, rec.id),
      ]);
      deleted += 1;
    } catch (e) {
      console.error("cleanupExpiredUploads failed", rec.id, e && e.message ? e.message : e);
    }
  }
  return deleted;
}

async function route(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/health" && method === "GET") {
    return json({ ok: true, time: new Date().toISOString() });
  }

  if (path === "/api/auth/register" && method === "POST") return handleRegister(request, env);
  if (path === "/api/auth/login" && method === "POST") return handleLogin(request, env);
  if (path === "/api/auth/logout" && method === "POST") return handleLogout(request, env);

  // 云端查验工作流回调（不需要用户登录，使用共享密钥校验）
  if (path.startsWith("/api/verify/internal/")) {
    return handleVerifyInternal(request, env, url);
  }
  if (path.startsWith("/api/fink/internal/")) {
    return handleFinkInternal(request, env, url);
  }

  const user = await getAuthUser(request, env);
  if (!user) return bad("请先登录", 401, "unauthorized");

  if (path === "/api/me") {
    if (method === "GET") return json({ ok: true, user: meShape(user) });
    if (method === "PUT") {
      let body;
      try {
        body = await request.json();
      } catch {
        return bad("请求格式错误");
      }
      const displayName = cleanStr(body?.display_name, 40) || user.username;
      await env.DB.prepare("UPDATE users SET display_name = ? WHERE id = ?")
        .bind(displayName, user.id)
        .run();
      return json({ ok: true, user: meShape({ ...user, display_name: displayName }) });
    }
    return bad("方法不允许", 405, "method_not_allowed");
  }

  if (path === "/api/members" && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT id, username, display_name, role, title, perms, created_at FROM users ORDER BY id ASC"
    ).all();
    const includePerms = can(user, "grant_perms");
    const members = (results || []).map((m) => {
      const base = {
        id: m.id,
        username: m.username,
        display_name: m.display_name,
        role: m.role,
        title: m.title,
        created_at: m.created_at,
      };
      if (includePerms) base.extra_perms = parsePerms(m.perms);
      return base;
    });
    return json({ ok: true, members });
  }

  if (path === "/api/devices" || path.startsWith("/api/devices/")) {
    return handleDevices(request, env, user, path);
  }
  if (path === "/api/uploads" || path.startsWith("/api/uploads/")) {
    return handleUploads(request, env, user, path);
  }
  if (path === "/api/verify" || path.startsWith("/api/verify/")) {
    return handleVerify(request, env, user, path, url);
  }
  if (path === "/api/fink" || path.startsWith("/api/fink/")) {
    return handleFink(request, env, user, path);
  }
  if (path === "/api/targets" || path.startsWith("/api/targets/")) {
    return handleTargets(request, env, user, path);
  }
  if (path === "/api/messages") {
    return handleMessages(request, env, user, path);
  }
  if (path === "/api/notices") {
    return handleNotices(request, env, user, path);
  }
  if (path === "/api/requests" || path.startsWith("/api/requests/")) {
    return handleRequests(request, env, user, path, url);
  }
  if (path === "/api/admin/news" || path.startsWith("/api/admin/news/")) {
    return handleNewsAdmin(request, env, user, path);
  }
  if (path === "/api/admin/users" || path.startsWith("/api/admin/users/")) {
    return handleAdmin(request, env, user, path);
  }
  if (path === "/api/settings" || path.startsWith("/api/system/")) {
    return handleSystem(request, env, user, path, url);
  }

  return bad("接口不存在", 404, "not_found");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      // 静态资源由 assets 处理；直接交给 ASSETS
      return env.ASSETS.fetch(request);
    }
    try {
      return await route(request, env, url);
    } catch (err) {
      console.error("API error:", err && err.stack ? err.stack : err);
      return json({ ok: false, error: "internal_error", message: "服务器内部错误" }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      cleanupExpiredUploads(env).catch((err) =>
        console.error("scheduled cleanup error:", err && err.stack ? err.stack : err)
      )
    );
    ctx.waitUntil(
      maybeAutoFinkScan(env).catch((err) =>
        console.error("scheduled auto Fink scan error:", err && err.stack ? err.stack : err)
      )
    );
  },
};