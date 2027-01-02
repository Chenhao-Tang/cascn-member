"use strict";

/* ============================================================
 * CASCN 成员中心 前端脚本（member.cascn.us.ci）
 * ============================================================ */

const PERM_LABELS = {
  manage_accounts: "账号管理（添加 / 删除账号、重置密码）",
  publish_low_notice: "发布低级通知",
  assign_low_target: "分配低级 / 紧急目标",
  request_high_target: "请示高级紧急目标",
  request_high_notice: "请示发布高级通知",
  edit_homepage: "修改首页描述与项目起止",
  appoint_roles: "任命管理员 / 研究员 / 自定义头衔",
  grant_perms: "赋予成员各种权限",
  review_data: "在线查验与审核上传数据",
};

const ROLE_LABELS = {
  system: "最高级用户",
  admin: "管理员",
  researcher: "研究员",
  member: "成员",
};

const PRIORITY_LABELS = {
  low: ["低优先级", "badge-low"],
  urgent: ["紧急", "badge-urgent"],
  high_urgent: ["高级紧急", "badge-high"],
  auto: ["自动分配", "badge-muted"],
};

const STATUS_LABELS = {
  pending: ["待分配", "badge-muted"],
  assigned: ["待拍摄", "badge-urgent"],
  done: ["已拍摄", "badge-ok"],
  approved: ["已批准", "badge-ok"],
  rejected: ["已驳回", "badge-muted"],
};

const REQUEST_KIND_LABELS = {
  high_target: "高级紧急目标请示",
  high_notice: "高级通知请示",
  keep_upload: "数据长期保存申请",
  suspicious_target: "可疑目标上报",
};

const VERIFY_STATUS_LABELS = {
  queued: ["待处理", "badge-muted"],
  processing: ["处理中", "badge-urgent"],
  ready: ["待审核", "badge-low"],
  failed: ["处理失败", "badge-high"],
  cleared: ["已清除（无可疑）", "badge-ok"],
  flagged: ["可疑目标（已上报）", "badge-high"],
};

const FINK_STATUS_LABELS = {
  queued: ["排队中", "badge-muted"],
  processing: ["拉流与分类中", "badge-urgent"],
  done: ["已完成", "badge-ok"],
  failed: ["处理失败", "badge-high"],
};

const FINK_PRED_LABELS = {
  SN: ["超新星 SN", "badge-high"],
  variable: ["变星 / AGN", "badge-urgent"],
  TDE: ["潮汐瓦解 TDE", "badge-low"],
};

const WPS_FORM_URL = "https://f.wps.cn/g/6UQjtXFt/";

const state = {
  user: null,
  view: "dashboard",
  editingDeviceId: null,
  autoAssignResult: null,
  candidate: null,
};

function isReviewer() {
  const u = state.user;
  if (!u) return false;
  return ["system", "admin", "researcher"].includes(u.role) || has("review_data");
}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function has(perm) {
  return !!(state.user && Array.isArray(state.user.perms) && state.user.perms.includes(perm));
}

function fmtTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatPeriod(s, withLabel = false) {
  const start = (s && s.project_start) || "";
  const end = (s && s.project_end) || "";
  if (!start && !end) return "";
  const text = `${start || "未定"} 至 ${end || "长期"}`;
  return withLabel ? `项目周期：${text}` : text;
}

let toastTimer = null;
function toast(message, type = "") {
  let el = $("#toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast";
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.className = "toast show " + type;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = "toast";
  }, 2800);
}

async function api(path, { method = "GET", body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    return { ok: false, status: 0, data: { message: "网络异常，请稍后重试" } };
  }
  let data = {};
  try {
    data = (await res.json()) || {};
  } catch (e) {
    data = {};
  }
  if (res.status === 401 && state.user) {
    state.user = null;
    showAuth();
    toast(data.message || "登录已过期，请重新登录", "err");
  }
  return { ok: res.ok && data.ok !== false, status: res.status, data };
}

/* ---------- 登录 / 注册 ---------- */

function setAuthHint(text, kind = "") {
  const hint = $("#auth-hint");
  hint.textContent = text || "";
  hint.className = "hint" + (kind ? " " + kind : "");
}

function showAuth() {
  stopChatPolling();
  stopVerifyPolling();
  stopFinkPolling();
  stopCandidatePolling();
  state.autoAssignResult = null;
  $("#app-view").hidden = true;
  $("#auth-view").hidden = false;
  $("#user-chip").hidden = true;
  $("#logout-btn").hidden = true;
  const navToggle = $("#nav-toggle");
  if (navToggle) navToggle.hidden = true;
  setNavDrawer(false);
}

function bindAuth() {
  const tabLogin = $("#tab-login");
  const tabRegister = $("#tab-register");
  const loginForm = $("#login-form");
  const registerForm = $("#register-form");

  tabLogin.addEventListener("click", () => {
    tabLogin.classList.add("active");
    tabRegister.classList.remove("active");
    loginForm.hidden = false;
    registerForm.hidden = true;
    setAuthHint("");
  });
  tabRegister.addEventListener("click", () => {
    tabRegister.classList.add("active");
    tabLogin.classList.remove("active");
    registerForm.hidden = false;
    loginForm.hidden = true;
    setAuthHint("");
  });

  loginForm.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(loginForm);
    const btn = loginForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    setAuthHint("登录中…");
    const { ok, data } = await api("/api/auth/login", {
      method: "POST",
      body: { username: fd.get("username"), password: fd.get("password") },
    });
    btn.disabled = false;
    if (!ok) {
      setAuthHint(data.message || "登录失败", "err");
      return;
    }
    state.user = data.user;
    state.view = "dashboard";
    loginForm.reset();
    setAuthHint("");
    await enterApp();
  });

  registerForm.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(registerForm);
    const agree = fd.get("agree") === "on";
    if (!agree) {
      setAuthHint("请先阅读并同意《中国业余巡天协作网络参与者共识声明》v1.0", "err");
      return;
    }
    const btn = registerForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    setAuthHint("注册中…");
    const { ok, data } = await api("/api/auth/register", {
      method: "POST",
      body: {
        username: fd.get("username"),
        password: fd.get("password"),
        display_name: fd.get("display_name"),
        agree: true,
      },
    });
    btn.disabled = false;
    if (!ok) {
      setAuthHint(data.message || "注册失败", "err");
      return;
    }
    state.user = data.user;
    state.view = "dashboard";
    registerForm.reset();
    setAuthHint("");
    toast("注册成功，欢迎加入 CASCN！", "ok");
    await enterApp();
  });

  $("#logout-btn").addEventListener("click", async () => {
    await api("/api/auth/logout", { method: "POST" });
    state.user = null;
    state.view = "dashboard";
    state.candidate = null;
    state.autoAssignResult = null;
    if (location.pathname !== "/") history.replaceState({}, "", "/");
    showAuth();
  });
}

/* ---------- 应用外壳 ---------- */

const NAV_ITEMS = [
  { id: "dashboard", label: "总览" },
  { id: "devices", label: "我的设备" },
  { id: "targets", label: "观测目标" },
  { id: "verify", label: "在线查验", visible: () => isReviewer() },
  { id: "fink", label: "Fink超新星查验", visible: () => state.user.role === "system" },
  { id: "messages", label: "消息" },
  { id: "notices", label: "通知" },
  { id: "news", label: "新闻管理", visible: () => state.user.role === "system" },
  {
    id: "accounts",
    label: "账号管理",
    visible: () => has("manage_accounts") || has("appoint_roles") || has("grant_perms"),
  },
  {
    id: "approvals",
    label: "审批",
    visible: () => state.user.role === "system" || state.user.role === "admin",
  },
  { id: "settings", label: "首页设置", visible: () => has("edit_homepage") },
];

function renderUserChip() {
  const u = state.user;
  const chip = $("#user-chip");
  chip.hidden = false;
  chip.innerHTML = `<span>${esc(u.display_name || u.username)}</span>
    <span class="badge badge-${esc(u.role)}">${esc(ROLE_LABELS[u.role] || u.role)}</span>
    ${u.title ? `<span class="badge badge-title">${esc(u.title)}</span>` : ""}`;
}

const NAV_GROUPS = [
  { label: "观测与查验", ids: ["dashboard", "devices", "targets", "verify", "fink"] },
  { label: "协作", ids: ["messages", "notices"] },
  { label: "系统管理", ids: ["news", "accounts", "approvals", "settings"] },
];

function setNavDrawer(open) {
  const isOpen = !!open;
  document.body.classList.toggle("nav-open", isOpen);
  const toggle = $("#nav-toggle");
  if (toggle) toggle.setAttribute("aria-expanded", isOpen ? "true" : "false");
  const backdrop = $("#nav-backdrop");
  if (backdrop) backdrop.hidden = !isOpen;
}

function bindNavDrawer() {
  const toggle = $("#nav-toggle");
  const backdrop = $("#nav-backdrop");
  if (toggle) toggle.addEventListener("click", () => setNavDrawer(!document.body.classList.contains("nav-open")));
  if (backdrop) backdrop.addEventListener("click", () => setNavDrawer(false));
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && document.body.classList.contains("nav-open")) setNavDrawer(false);
  });
  window.addEventListener("resize", () => {
    if (window.innerWidth > 900 && document.body.classList.contains("nav-open")) setNavDrawer(false);
  });
}

function buildNav() {
  const nav = $("#main-nav");
  const visibleItems = NAV_ITEMS.filter((n) => !n.visible || n.visible());
  const used = new Set();
  const chunks = [];
  for (const group of NAV_GROUPS) {
    const items = group.ids.map((id) => visibleItems.find((n) => n.id === id)).filter(Boolean);
    if (!items.length) continue;
    chunks.push(`<div class="main-nav-group-title">${esc(group.label)}</div>`);
    for (const n of items) {
      used.add(n.id);
      const active = n.id === state.view || (state.view === "finkCandidate" && n.id === "fink");
      chunks.push(`<button type="button" data-view="${n.id}" class="${active ? "active" : ""}"${active ? ' aria-current="page"' : ""}>${esc(n.label)}</button>`);
    }
  }
  for (const n of visibleItems) {
    if (used.has(n.id)) continue;
    const active = n.id === state.view || (state.view === "finkCandidate" && n.id === "fink");
    chunks.push(`<button type="button" data-view="${n.id}" class="${active ? "active" : ""}"${active ? ' aria-current="page"' : ""}>${esc(n.label)}</button>`);
  }
  nav.innerHTML = chunks.join("");
  $$("button", nav).forEach((b) => b.addEventListener("click", () => {
    setNavDrawer(false);
    switchView(b.dataset.view);
  }));
}

async function enterApp() {
  $("#auth-view").hidden = true;
  $("#app-view").hidden = false;
  $("#logout-btn").hidden = false;
  const navToggle = $("#nav-toggle");
  if (navToggle) navToggle.hidden = false;
  setNavDrawer(false);
  const route = parseCandidatePath();
  if (route && state.user && state.user.role === "system") {
    state.candidate = route;
    state.view = "finkCandidate";
  } else {
    state.candidate = null;
    if (route && location.pathname !== "/") history.replaceState({}, "", "/");
    if (state.view === "finkCandidate") state.view = "dashboard";
  }
  renderUserChip();
  buildNav();
  if (state.view === "finkCandidate" && state.candidate) {
    await renderCandidateView();
    return;
  }
  const fallback = NAV_ITEMS.find((n) => n.id === state.view && (!n.visible || n.visible()));
  await switchView(fallback ? state.view : "dashboard");
}

const VIEW_RENDERERS = {
  dashboard: renderDashboard,
  devices: renderDevices,
  targets: renderTargets,
  verify: renderVerify,
  fink: renderFinkVet,
  finkCandidate: renderFinkCandidate,
  messages: renderMessages,
  notices: renderNotices,
  news: renderNewsAdmin,
  accounts: renderAccounts,
  approvals: renderApprovals,
  settings: renderSettings,
};

async function switchView(view) {
  if (view !== "finkCandidate" && parseCandidatePath() && location.pathname !== "/") {
    history.pushState({}, "", "/");
  }
  stopChatPolling();
  stopVerifyPolling();
  stopFinkPolling();
  stopCandidatePolling();
  state.view = view;
  if (view !== "finkCandidate") state.candidate = null;
  setNavDrawer(false);
  $$("#main-nav button").forEach((b) => {
    const on = b.dataset.view === view || (view === "finkCandidate" && b.dataset.view === "fink");
    b.classList.toggle("active", on);
    if (on) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  const root = $("#view-root");
  root.innerHTML = '<div class="loading">加载中…</div>';
  try {
    await (VIEW_RENDERERS[view] || VIEW_RENDERERS.dashboard)(root);
  } catch (err) {
    console.error(err);
    root.innerHTML = '<div class="empty">加载失败，请刷新重试。</div>';
  }
}

/* ---------- 总览 ---------- */

function formatSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(2)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function putFileWithProgress(url, headers, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url, true);
    Object.entries(headers || {}).forEach(([k, v]) => xhr.setRequestHeader(k, v));
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && onProgress) onProgress(ev.loaded / ev.total);
    };
    xhr.onload = () => resolve(xhr.status);
    xhr.onerror = () => reject(new Error("网络错误，上传失败"));
    xhr.onabort = () => reject(new Error("上传已取消"));
    xhr.send(file);
  });
}

function uploadCard(u) {
  const keepStatus = u.keep ? "keep" : u.keep_request_status || "";
  let retention = "";
  if (u.keep) {
    retention = '<span class="badge badge-ok">已获长期保存</span>';
  } else if (u.expires_at) {
    retention = `<span class="badge badge-muted">保存至 ${esc(fmtTime(u.expires_at))}</span>`;
  }
  let keepHint = "";
  if (keepStatus === "pending") {
    keepHint = '<span class="badge badge-urgent">长期保存申请待审批</span>';
  } else if (keepStatus === "rejected" && !u.keep) {
    keepHint = '<span class="muted">长期保存申请被驳回，可重新申请</span>';
  }
  let verifyBadge = "";
  if (u.verify_status && VERIFY_STATUS_LABELS[u.verify_status]) {
    const vs = VERIFY_STATUS_LABELS[u.verify_status];
    verifyBadge = `<span class="badge ${vs[1]}">在线查验：${esc(vs[0])}</span>`;
  }
  const canApply = !u.keep && keepStatus !== "pending";
  return `<article class="item-card" style="margin-top:10px">
    <div class="item-head">
      <h4>${esc(u.filename)}</h4>
      <div class="member-actions">
        ${
          canApply
            ? `<button class="btn btn-small" type="button" data-keep-upload="${u.id}">申请长期保存</button>`
            : ""
        }
        <a class="btn btn-small" href="/api/uploads/${u.id}/download">下载</a>
        <button class="btn btn-small btn-danger" type="button" data-del-upload="${u.id}">删除</button>
      </div>
    </div>
    ${u.note ? `<p class="muted" style="margin-top:6px">备注：${esc(u.note)}</p>` : ""}
    <p class="meta">${formatSize(u.size)} · ${fmtTime(u.created_at)} ${retention} ${keepHint} ${verifyBadge}</p>
  </article>`;
}

async function renderDashboard(root) {
  const u = state.user;
  const [devRes, noticeRes, targetRes, settingsRes, reqRes, uploadRes, finkRes] = await Promise.all([
    api("/api/devices"),
    api("/api/notices"),
    api("/api/targets"),
    api("/api/settings"),
    u.role === "system" || u.role === "admin" ? api("/api/requests") : Promise.resolve({ ok: false, data: {} }),
    api("/api/uploads"),
    u.role === "system" ? api("/api/fink/scans") : Promise.resolve({ ok: false, data: {} }),
  ]);
  const devices = devRes.data.devices || [];
  const notices = noticeRes.data.notices || [];
  const targets = targetRes.data.targets || [];
  const settings = settingsRes.data.settings || {};
  const uploads = uploadRes.data.uploads || [];
  const finkScans = (finkRes.data && finkRes.data.scans) || [];
  const latestFink = finkScans[0] || null;
  const finkAlertCount = latestFink && latestFink.status === "done" ? (latestFink.results || []).length : 0;
  const myTargets = targets.filter((t) => t.assigned_to === u.id && t.status !== "done");
  const pendingReq = (reqRes.data.requests || []).filter(
    (r) => r.status === "pending" && (u.role === "system" || r.kind === "keep_upload")
  ).length;
  const period = formatPeriod(settings, true);

  root.innerHTML = `
    <section class="hero-card">
      <h2>你好，${esc(u.display_name || u.username)}</h2>
      <p class="muted">身份：${esc(ROLE_LABELS[u.role] || u.role)}${u.title ? ` · ${esc(u.title)}` : ""} · @${esc(u.username)}</p>
      ${period ? `<p class="muted">${esc(period)}</p>` : ""}
    </section>

    <div class="stat-grid">
      <div class="stat"><strong>${devices.length}</strong><span>我的设备</span></div>
      <div class="stat"><strong>${myTargets.length}</strong><span>分配给我的目标</span></div>
      <div class="stat"><strong>${uploads.length}</strong><span>我的上传</span></div>
      <div class="stat"><strong>${notices.length}</strong><span>通知公告</span></div>
      ${u.role === "system" || u.role === "admin" ? `<div class="stat"><strong>${pendingReq}</strong><span>待审批请示</span></div>` : ""}
      ${u.role === "system" ? `<div class="stat"><strong>${finkAlertCount}</strong><span>Fink 待查看警报</span></div>` : ""}
    </div>

    ${u.role === "system" ? `<section class="card highlight">
      <div class="news-admin-head">
        <div>
          <h3>Fink 超新星查验</h3>
          <p class="muted">${latestFink
            ? `最近查验 #${latestFink.id}：${esc((FINK_STATUS_LABELS[latestFink.status] || [latestFink.status])[0])}${latestFink.status === "done" ? `，回传 SN / 变星 / TDE 警报 ${(latestFink.results || []).length} 条` : ""}。`
            : "从 Fink 候选流拉取警报，使用 ASTER 模型分类并将 SN / 变星 / TDE 候选回传给超级管理员。"}</p>
        </div>
        <button class="btn btn-small" type="button" data-go="fink">进入 Fink 超新星查验</button>
      </div>
    </section>` : ""}

    <section class="card">
      <h3>通知公告${notices.length ? `（${notices.length}）` : ""}</h3>
      ${
        notices.length
          ? notices.slice(0, 5).map(noticeCard).join("") +
            (notices.length > 5
              ? '<div class="member-actions" style="margin-top:10px"><button class="btn btn-small" type="button" data-go="notices">查看全部通知</button></div>'
              : "")
          : '<p class="empty">暂无通知。</p>'
      }
    </section>

    <section class="card highlight">
      <h3>数据上传</h3>
      <p class="muted">直接把观测数据文件上传到成员中心；支持一次选择多个文件，单个文件最大 5 GB。大文件直传云端存储，上传期间请保持页面打开。数据默认只保存 15 天，到期自动删除；如需长期储存，请在下方文件列表中向管理员或超级管理员申请。</p>
      <form id="upload-form" class="stack" style="margin-top:8px">
        <label class="field"><span>选择文件</span><input id="upload-files" name="files" type="file" multiple /></label>
        <div class="form-row">
          <label class="field"><span>中心 RA（可选，J2000）</span><input name="ra" maxlength="40" placeholder="如：12h 34m 56s / 189.23" /></label>
          <label class="field"><span>中心 Dec（可选，J2000）</span><input name="dec" maxlength="40" placeholder="如：+02° 12′ 34″ / 2.21" /></label>
          <label class="field"><span>滤镜（在线查验用）</span><select name="band">
            <option value="">自动（读取 FITS 头 / 默认 r）</option>
            <option value="g">g</option>
            <option value="r">r（SDSS9 默认）</option>
            <option value="i">i</option>
          </select></label>
        </div>
        <label class="field"><span>备注（可选）</span><input name="note" maxlength="500" placeholder="如：目标名称、观测日期、使用设备" /></label>
        <p class="hint">上传完成后会自动加入「在线查验」：优先读取 FITS 内 WCS；没有 WCS 时会自动调用离线 astrometry.net 解算。中心 RA/Dec 为可选提示，也可在解算失败时作为后备坐标。</p>
        <div class="member-actions">
          <button class="btn btn-primary" type="submit" id="upload-btn">上传数据</button>
          <span id="upload-hint" class="hint" role="status"></span>
        </div>
      </form>
      <p class="muted" style="margin-top:8px">也可以通过 WPS 表单《CASCN观测数据智能收集系统》提交：<a href="${WPS_FORM_URL}" target="_blank" rel="noopener">打开收集表单</a></p>
    </section>

    <section class="card">
      <h3>我的上传（${uploads.length}）</h3>
      ${uploads.length ? uploads.map(uploadCard).join("") : '<p class="empty">还没有上传过数据。</p>'}
    </section>

    <section class="card">
      <h3>快捷入口</h3>
      <div class="quick-grid">
        <button class="quick" type="button" data-go="devices">📷 填写设备信息</button>
        <button class="quick" type="button" data-go="targets">🎯 查看观测目标</button>
        <button class="quick" type="button" data-go="messages">✉️ 成员消息</button>
        <button class="quick" type="button" data-go="notices">📢 通知公告</button>
      </div>
    </section>`;

  $$("[data-go]", root).forEach((b) =>
    b.addEventListener("click", () => switchView(b.dataset.go))
  );

  const uploadForm = $("#upload-form", root);
  if (uploadForm) {
    uploadForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const input = $("#upload-files", root);
      const hint = $("#upload-hint", root);
      const btn = $("#upload-btn", root);
      const files = input && input.files ? Array.from(input.files) : [];
      if (!files.length) {
        hint.textContent = "请先选择要上传的文件";
        hint.className = "hint err";
        return;
      }
      const noteInput = uploadForm.querySelector('input[name="note"]');
      const note = noteInput ? noteInput.value.trim() : "";
      const raInput = uploadForm.querySelector('input[name="ra"]');
      const decInput = uploadForm.querySelector('input[name="dec"]');
      const bandInput = uploadForm.querySelector('select[name="band"]');
      const ra = raInput ? raInput.value.trim() : "";
      const dec = decInput ? decInput.value.trim() : "";
      const band = bandInput ? bandInput.value : "";
      btn.disabled = true;
      let done = 0;
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        hint.className = "hint";
        hint.textContent = `准备上传 ${i + 1}/${files.length}：${f.name}`;
        try {
          const pRes = await fetch("/api/uploads/presign", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              filename: f.name,
              size: f.size,
              content_type: f.type || "application/octet-stream",
              note,
              ra,
              dec,
              band,
            }),
          });
          const pData = await pRes.json().catch(() => ({}));
          if (pRes.status === 401) {
            state.user = null;
            showAuth();
            return;
          }
          if (!pRes.ok || pData.ok === false) throw new Error(pData.message || "无法创建上传任务");
          const task = pData.upload;
          const status = await putFileWithProgress(task.url, task.headers, f, (ratio) => {
            hint.textContent = `正在上传 ${i + 1}/${files.length}：${f.name}（${Math.round(ratio * 100)}%）`;
          });
          if (status !== 200 && status !== 201) throw new Error(`上传失败（状态码 ${status}）`);
          hint.textContent = `正在保存 ${i + 1}/${files.length}：${f.name}`;
          const cRes = await fetch("/api/uploads/complete", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              key: task.key,
              filename: f.name,
              size: f.size,
              content_type: f.type || "application/octet-stream",
              note,
              ra,
              dec,
              band,
            }),
          });
          const cData = await cRes.json().catch(() => ({}));
          if (cRes.status === 401) {
            state.user = null;
            showAuth();
            return;
          }
          if (!cRes.ok || cData.ok === false) throw new Error(cData.message || "保存文件信息失败");
          done += 1;
        } catch (err) {
          btn.disabled = false;
          hint.textContent = `上传中断（已成功 ${done}/${files.length}）：${err.message || "请检查网络后重试"}`;
          hint.className = "hint err";
          if (done) {
            toast(`已上传 ${done} 个文件`, "ok");
            setTimeout(() => switchView("dashboard"), 1500);
          }
          return;
        }
      }
      btn.disabled = false;
      toast(`已上传 ${done} 个文件`, "ok");
      await switchView("dashboard");
    });
  }

  $$("[data-del-upload]", root).forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm("确定删除这个上传文件？")) return;
      const r = await api(`/api/uploads/${b.dataset.delUpload}`, { method: "DELETE" });
      if (!r.ok) {
        toast(r.data.message || "删除失败", "err");
        return;
      }
      toast("已删除", "ok");
      await switchView("dashboard");
    })
  );

  $$("[data-keep-upload]", root).forEach((b) =>
    b.addEventListener("click", async () => {
      const reason = prompt("请填写需要长期保存的理由（如：重要观测数据、需长期归档等）：", "");
      if (reason === null) return;
      if (!reason.trim()) {
        toast("请填写申请理由", "err");
        return;
      }
      const r = await api(`/api/uploads/${b.dataset.keepUpload}/keep-request`, {
        method: "POST",
        body: { reason: reason.trim() },
      });
      if (!r.ok) {
        toast(r.data.message || "申请失败", "err");
        return;
      }
      toast("长期保存申请已提交，等待管理员或超级管理员审批", "ok");
      await switchView("dashboard");
    })
  );
}

/* ---------- 我的设备 ---------- */

const DEVICE_TEMPLATES = {
  "12in": {
    label: "12 寸 f/4 + ASI533MC（模板）",
    name: "12 寸 f/4 + ASI533MC",
    telescope: "12 寸 f/4 反射镜",
    camera: "ZWO ASI533MC",
    values: {
      aperture_mm: 304.8,
      f_ratio: 4,
      sensor_w_mm: 11.31,
      sensor_h_mm: 11.31,
      pixel_um: 3.76,
      read_noise: 1.5,
      qe: 0.8,
      bortle: 4,
      dark_current: 0.01,
    },
  },
  "80apo": {
    label: "80mm f/6.25 + ASI533MC（模板）",
    name: "80mm f/6.25 + ASI533MC",
    telescope: "80mm 折射镜",
    camera: "ZWO ASI533MC",
    values: {
      aperture_mm: 80,
      f_ratio: 6.25,
      sensor_w_mm: 11.31,
      sensor_h_mm: 11.31,
      pixel_um: 3.76,
      read_noise: 1.5,
      qe: 0.8,
      bortle: 4,
      dark_current: 0.01,
    },
  },
  "s50": {
    label: "Seestar S50（模板）",
    name: "Seestar S50",
    telescope: "Seestar S50 智能望远镜",
    camera: "Seestar S50 内置相机",
    values: {
      aperture_mm: 50,
      f_ratio: 4.9,
      sensor_w_mm: 6.15,
      sensor_h_mm: 6.15,
      pixel_um: 2.9,
      read_noise: 3.0,
      qe: 0.5,
      bortle: 4,
      dark_current: 0.01,
    },
  },
};

function pad2Num(n) {
  return String(n).padStart(2, "0");
}

function beijingTodayStr() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${pad2Num(d.getUTCMonth() + 1)}-${pad2Num(d.getUTCDate())}`;
}

function deviceOpticsSummary(d) {
  const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
  const ap = num(d.aperture_mm);
  const fr = num(d.f_ratio);
  const sw = num(d.sensor_w_mm);
  const sh = num(d.sensor_h_mm);
  const px = num(d.pixel_um);
  if (![ap, fr, sw, sh, px].every((x) => Number.isFinite(x) && x > 0)) return "";
  const focal = ap * fr;
  const rad2deg = 180 / Math.PI;
  const fovW = 2 * Math.atan(sw / (2 * focal)) * rad2deg;
  const fovH = 2 * Math.atan(sh / (2 * focal)) * rad2deg;
  const scale = (px / 1000) * 206265 / focal;
  return `口径 ${ap} mm · f/${fr} · 焦距 ${Math.round(focal)} mm · 视场 ${fovW.toFixed(2)}°×${fovH.toFixed(2)}° · 像素尺度 ${scale.toFixed(2)}″/px`;
}

function deviceCard(d) {
  const rows = [
    ["望远镜", d.telescope],
    ["口径描述", d.aperture],
    ["相机", d.camera],
    ["赤道仪 / 支架", d.mount],
    ["滤镜", d.filters],
    ["观测地点", d.location],
    ["光害等级（Bortle）", d.bortle],
    ["可观测时段", d.availability],
  ].filter(([, val]) => val);
  const optics = deviceOpticsSummary(d);
  const coords =
    d.lat !== null && d.lat !== undefined && d.lon !== null && d.lon !== undefined && d.lat !== "" && d.lon !== ""
      ? `观测点坐标：${Number(d.lat).toFixed(3)}°, ${Number(d.lon).toFixed(3)}°`
      : "";

  return `<article class="item-card" style="margin-top:10px">
    <div class="item-head">
      <h4>${esc(d.name)}</h4>
      <div class="member-actions">
        <button class="btn btn-small" type="button" data-edit-device="${d.id}">编辑</button>
        <button class="btn btn-small btn-danger" type="button" data-del-device="${d.id}">删除</button>
      </div>
    </div>
    ${optics ? `<p class="device-optics">${esc(optics)}</p>` : '<p class="hint err">未填写完整的光学/相机参数，暂时无法用于自动分配目标</p>'}
    ${coords ? `<p class="muted" style="margin-top:4px">${esc(coords)}</p>` : ""}
    ${rows.length ? `<p class="muted" style="margin-top:8px">${rows.map(([k, val]) => `${esc(k)}：${esc(val)}`).join(" · ")}</p>` : ""}
    ${d.notes ? `<p>${esc(d.notes).replace(/\n/g, "<br>")}</p>` : ""}
    <p class="meta">更新于 ${fmtTime(d.updated_at)}</p>
  </article>`;
}

async function renderDevices(root) {
  const { data } = await api("/api/devices");
  const devices = data.devices || [];
  const editing = state.editingDeviceId ? devices.find((d) => d.id === state.editingDeviceId) : null;
  const v = (k) => (editing ? esc(editing[k] ?? "") : "");
  const vNum = (k) => {
    if (!editing) return "";
    const val = editing[k];
    return val === null || val === undefined || val === "" ? "" : esc(val);
  };
  const editBortle = editing ? (String(editing.bortle ?? "").match(/[1-9]/) || [""])[0] : "";

  root.innerHTML = `
    <section class="card">
      <h3>${editing ? "编辑设备" : "添加设备"}</h3>
      <p class="muted">填写你的观测设备信息与光学参数，用于自动匹配观测目标。带 * 的为自动分配必需参数。</p>
      <label class="field" style="max-width:360px;margin-top:10px">
        <span>载入设备模板（自动填入光学/相机参数）</span>
        <select id="device-template">
          <option value="">自定义设备（手动填写）</option>
          ${Object.entries(DEVICE_TEMPLATES).map(([key, t]) => `<option value="${key}">${esc(t.label)}</option>`).join("")}
        </select>
      </label>
      <form id="device-form" class="stack" style="margin-top:10px">
        <h4 class="form-section-title">基本信息</h4>
        <div class="form-row">
          <label class="field"><span>设备名称 *</span><input name="name" required maxlength="120" value="${v("name")}" placeholder="如：C8 + ASI533MC" /></label>
          <label class="field"><span>望远镜</span><input name="telescope" maxlength="120" value="${v("telescope")}" placeholder="如：Celestron C8 EdgeHD" /></label>
          <label class="field"><span>口径描述（可选）</span><input name="aperture" maxlength="120" value="${v("aperture")}" placeholder="如：203 mm / f/10" /></label>
          <label class="field"><span>相机</span><input name="camera" maxlength="120" value="${v("camera")}" placeholder="如：ZWO ASI533MC Pro" /></label>
          <label class="field"><span>赤道仪 / 支架</span><input name="mount" maxlength="120" value="${v("mount")}" placeholder="如：AM5 谐波赤道仪" /></label>
          <label class="field"><span>滤镜</span><input name="filters" maxlength="120" value="${v("filters")}" placeholder="如：L / R / G / B / Ha / OIII" /></label>
          <label class="field"><span>观测地点</span><input name="location" maxlength="120" value="${v("location")}" placeholder="城市 / 区域" /></label>
          <label class="field"><span>可观测时段</span><input name="availability" maxlength="120" value="${v("availability")}" placeholder="如：晴朗夜晚 20:00–24:00" /></label>
        </div>

        <h4 class="form-section-title">光学与相机参数（自动分配必需）</h4>
        <p class="muted">目标分配器会用这些参数计算焦距、视场、像素尺度、极限星等、面亮度与推荐曝光。</p>
        <div class="form-row">
          <label class="field"><span>口径（mm）*</span><input name="aperture_mm" type="number" required min="10" max="2000" step="0.1" value="${vNum("aperture_mm")}" placeholder="如：304.8" /></label>
          <label class="field"><span>焦比 f/ *</span><input name="f_ratio" type="number" required min="0.5" max="30" step="0.01" value="${vNum("f_ratio")}" placeholder="如：4" /></label>
          <label class="field"><span>传感器宽（mm）*</span><input name="sensor_w_mm" type="number" required min="1" max="200" step="0.01" value="${vNum("sensor_w_mm")}" placeholder="如：11.31" /></label>
          <label class="field"><span>传感器高（mm）*</span><input name="sensor_h_mm" type="number" required min="1" max="200" step="0.01" value="${vNum("sensor_h_mm")}" placeholder="如：11.31" /></label>
          <label class="field"><span>像元尺寸（μm）*</span><input name="pixel_um" type="number" required min="0.5" max="50" step="0.01" value="${vNum("pixel_um")}" placeholder="如：3.76" /></label>
          <label class="field"><span>读出噪声（e-）*</span><input name="read_noise" type="number" required min="0" max="50" step="0.1" value="${vNum("read_noise")}" placeholder="如：1.5" /></label>
          <label class="field"><span>量子效率 QE（0–1）*</span><input name="qe" type="number" required min="0.01" max="1" step="0.01" value="${vNum("qe")}" placeholder="如：0.8" /></label>
          <label class="field"><span>光害等级 Bortle（1–9）*</span><input name="bortle" type="number" required min="1" max="9" step="1" value="${editing ? esc(editBortle) : ""}" placeholder="如：4" /></label>
          <label class="field"><span>暗电流（e-/s/px）</span><input name="dark_current" type="number" min="0" max="10" step="0.001" value="${vNum("dark_current")}" placeholder="默认 0.01" /></label>
          <label class="field"><span>观测点纬度（°）*</span><input name="lat" type="number" required min="-90" max="90" step="0.0001" value="${vNum("lat")}" placeholder="北纬为正，如：40.2" /></label>
          <label class="field"><span>观测点经度（°）*</span><input name="lon" type="number" required min="-180" max="180" step="0.0001" value="${vNum("lon")}" placeholder="东经为正，如：114.2" /></label>
        </div>
        <div id="device-optics-preview" class="hint" role="status"></div>

        <label class="field"><span>备注</span><textarea name="notes" maxlength="500" placeholder="导星、使用经验等">${v("notes")}</textarea></label>
        <div class="member-actions">
          <button class="btn btn-primary" type="submit">${editing ? "保存修改" : "添加设备"}</button>
          ${editing ? '<button class="btn" type="button" id="cancel-edit-device">取消编辑</button>' : ""}
        </div>
      </form>
    </section>

    <section class="card">
      <h3>我的设备（${devices.length}）</h3>
      ${devices.length ? devices.map(deviceCard).join("") : '<p class="empty">还没有填写设备信息。</p>'}
    </section>`;

  const form = $("#device-form", root);
  const preview = $("#device-optics-preview", root);
  const templateSelect = $("#device-template", root);

  function updatePreview() {
    const val = (n) => Number(form.elements[n].value);
    const ap = val("aperture_mm");
    const fr = val("f_ratio");
    const sw = val("sensor_w_mm");
    const sh = val("sensor_h_mm");
    const px = val("pixel_um");
    if (![ap, fr, sw, sh, px].every((x) => Number.isFinite(x) && x > 0)) {
      preview.textContent = "填写口径、焦比、传感器尺寸和像元尺寸后，将实时计算焦距、视场与像素尺度。";
      preview.className = "hint";
      return;
    }
    const focal = ap * fr;
    const fovW = 2 * Math.atan(sw / (2 * focal)) * 180 / Math.PI;
    const fovH = 2 * Math.atan(sh / (2 * focal)) * 180 / Math.PI;
    const scale = (px / 1000) * 206265 / focal;
    preview.textContent = `实时计算：焦距 ${Math.round(focal)} mm · 视场 ${fovW.toFixed(2)}° × ${fovH.toFixed(2)}° · 像素尺度 ${scale.toFixed(2)}″/px`;
    preview.className = "hint ok";
  }
  updatePreview();
  form.addEventListener("input", updatePreview);

  templateSelect.addEventListener("change", () => {
    const t = DEVICE_TEMPLATES[templateSelect.value];
    if (!t) return;
    for (const [k, val] of Object.entries(t.values)) {
      if (form.elements[k]) form.elements[k].value = val;
    }
    const fillIfBlank = (name, value) => {
      if (form.elements[name] && !form.elements[name].value.trim()) form.elements[name].value = value;
    };
    fillIfBlank("name", t.name);
    fillIfBlank("telescope", t.telescope);
    fillIfBlank("camera", t.camera);
    updatePreview();
    toast("已填入模板参数，可按实际设备修改", "ok");
  });

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const body = Object.fromEntries(new FormData(form).entries());
    const res = editing
      ? await api(`/api/devices/${editing.id}`, { method: "PUT", body })
      : await api("/api/devices", { method: "POST", body });
    if (!res.ok) {
      toast(res.data.message || "保存失败", "err");
      return;
    }
    state.editingDeviceId = null;
    toast(editing ? "设备已更新" : "设备已添加", "ok");
    await switchView("devices");
  });

  const cancel = $("#cancel-edit-device", root);
  if (cancel) {
    cancel.addEventListener("click", () => {
      state.editingDeviceId = null;
      switchView("devices");
    });
  }
  $$("[data-edit-device]", root).forEach((b) =>
    b.addEventListener("click", () => {
      state.editingDeviceId = Number(b.dataset.editDevice);
      switchView("devices");
      window.scrollTo({ top: 0, behavior: "smooth" });
    })
  );
  $$("[data-del-device]", root).forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm("确定删除这台设备？")) return;
      const r = await api(`/api/devices/${b.dataset.delDevice}`, { method: "DELETE" });
      if (!r.ok) {
        toast(r.data.message || "删除失败", "err");
        return;
      }
      toast("已删除", "ok");
      await switchView("devices");
    })
  );
}

/* ---------- 观测目标 ---------- */

function targetCard(t) {
  const isAuto = t.priority === "auto";
  const pr = PRIORITY_LABELS[t.priority] || [t.priority, "badge-muted"];
  const st = STATUS_LABELS[t.status] || [t.status, "badge-muted"];
  const assigned =
    t.assigned_name || t.assigned_username
      ? `${esc(t.assigned_name || t.assigned_username)} (@${esc(t.assigned_username || "")})`
      : "未分配";
  const canMarkShot =
    state.user && t.assigned_to === state.user.id && t.status !== "done";
  const canUnshot =
    state.user && (t.assigned_to === state.user.id || state.user.role === "system") && t.status === "done";
  return `<article class="item-card" style="margin-top:10px">
    <div class="item-head">
      <h4>${esc(t.name)}</h4>
      <div class="member-actions" style="align-items:center">
        <div class="badges">${
          isAuto
            ? '<span class="badge badge-muted">自动分配</span>'
            : `<span class="badge ${pr[1]}">${esc(pr[0])}</span>`
        }<span class="badge ${st[1]}">${esc(st[0])}</span></div>
        ${
          canMarkShot
            ? `<button class="btn btn-small btn-primary" type="button" data-shot-target="${t.id}">已拍摄</button>`
            : ""
        }
        ${
          canUnshot
            ? `<button class="btn btn-small" type="button" data-unshot-target="${t.id}">撤销已拍摄</button>`
            : ""
        }
      </div>
    </div>
    ${t.ra || t.dec ? `<p class="mono muted">RA ${esc(t.ra || "—")} · Dec ${esc(t.dec || "—")}</p>` : ""}
    ${t.description ? `<p>${esc(t.description).replace(/\n/g, "<br>")}</p>` : ""}
    <p class="meta">分配给：${assigned} · 由 ${esc(t.creator_name || t.creator_username || "—")} 创建 · ${fmtTime(t.created_at)}${t.shot_at ? ` · 已拍摄于 ${fmtTime(t.shot_at)}` : ""}</p>
  </article>`;
}

function requestCard(r) {
  const kind = REQUEST_KIND_LABELS[r.kind] || r.kind;
  const st = STATUS_LABELS[r.status] || [r.status, "badge-muted"];
  const p = r.payload || {};
  const details = [];
  if (r.body) details.push(esc(r.body).replace(/\n/g, "<br>"));
  if (r.kind === "high_target" && (p.ra || p.dec)) {
    details.push(`<span class="mono">RA ${esc(p.ra || "—")} · Dec ${esc(p.dec || "—")}</span>`);
  }
  return `<article class="item-card" style="margin-top:10px">
    <div class="item-head">
      <h4>${esc(r.title)}</h4>
      <div class="badges"><span class="badge badge-high">${esc(kind)}</span><span class="badge ${st[1]}">${esc(st[0])}</span></div>
    </div>
    ${details.length ? `<p>${details.join("<br>")}</p>` : ""}
    <p class="meta">请示人：${esc(r.requester_name || r.requester_username || "—")} · ${fmtTime(r.created_at)}${r.decision_note ? ` · 审批备注：${esc(r.decision_note)}` : ""}</p>
  </article>`;
}

function autoResultCard(r) {
  const meta = r.device && r.device.meta ? r.device.meta : {};
  const items = r.items || [];
  const metaLine = [
    r.window?.label,
    r.device?.name,
    meta.focal_len_mm ? `焦距 ${Number(meta.focal_len_mm).toFixed(0)} mm` : "",
    meta.fov_w_deg ? `视场 ${Number(meta.fov_w_deg).toFixed(2)}°×${Number(meta.fov_h_deg).toFixed(2)}°` : "",
    meta.limiting_mag ? `极限 ${Number(meta.limiting_mag).toFixed(1)} 等` : "",
  ].filter(Boolean).join(" · ");
  return `<section class="card highlight" id="auto-result-card">
    <div class="item-head">
      <h3>本次自动分配结果</h3>
      <button class="btn btn-small" type="button" id="clear-auto-result">收起</button>
    </div>
    <p class="muted" style="margin-top:6px">${esc(r.message || "")}</p>
    <p class="meta">${esc(metaLine)}</p>
    ${
      items.length
        ? items
            .map((it, idx) => {
              const done = it.status === "done";
              return `<article class="item-card" style="margin-top:8px">
          <div class="item-head">
            <h4>${idx + 1}. ${esc(it.name)}</h4>
            <div class="member-actions" style="align-items:center">
              <div class="badges">
                <span class="badge ${done ? "badge-ok" : "badge-urgent"}">${done ? "已拍摄" : "待拍摄"}</span>
                <span class="badge badge-ok">综合 ${Number(it.score).toFixed(1)}</span>
              </div>
              ${
                it.id
                  ? done
                    ? `<button class="btn btn-small" type="button" data-unshot-target="${it.id}">撤销已拍摄</button>`
                    : `<button class="btn btn-small btn-primary" type="button" data-shot-target="${it.id}">已拍摄</button>`
                  : ""
              }
            </div>
          </div>
          <p class="mono muted">RA ${esc(it.ra)} · Dec ${esc(it.dec)}</p>
          <p>PGC ${it.pgc} · 星等 ${it.mag === null || it.mag === undefined ? "未知" : Number(it.mag).toFixed(1)} · 大小 ${Number(it.size).toFixed(1)}′ · 高度 ${Number(it.alt).toFixed(1)}°（${esc(it.dir)}）· 设备分 ${Number(it.dev_score) >= 0 ? "+" : ""}${Number(it.dev_score).toFixed(1)} · 推荐曝光 ${Math.round(it.exposure_sec)} 秒</p>
          ${it.warnings && it.warnings.length ? `<p class="hint">提示：${esc(it.warnings.join("；"))}</p>` : ""}
        </article>`;
            })
            .join("")
        : '<p class="empty">本次没有新增目标。</p>'
    }
  </section>`;
}

async function renderTargets(root) {
  const u = state.user;
  const [tRes, rRes, mRes, dRes] = await Promise.all([
    api("/api/targets"),
    api("/api/requests"),
    api("/api/members"),
    api("/api/devices"),
  ]);
  const targets = tRes.data.targets || [];
  const requests = rRes.data.requests || [];
  const members = mRes.data.members || [];
  const devices = dRes.data.devices || [];
  const memberOptions = members
    .map((m) => `<option value="${esc(m.username)}">${esc(m.display_name || m.username)} (@${esc(m.username)})</option>`)
    .join("");
  const priorityOptions = ["low", "urgent", ...(u.role === "system" ? ["high_urgent"] : [])]
    .map((p) => `<option value="${p}">${PRIORITY_LABELS[p][0]}</option>`)
    .join("");
  const deviceOptions = devices
    .map((d) => {
      const optics = deviceOpticsSummary(d);
      const short = d.aperture_mm && d.f_ratio ? `（${d.aperture_mm} mm f/${d.f_ratio}）` : "（参数未补全）";
      return `<option value="${d.id}">${esc(d.name)}${esc(short)}${optics ? "" : " · 需补全参数"}</option>`;
    })
    .join("");
  const defaultDate = beijingTodayStr();
  const autoResultHtml = state.autoAssignResult ? autoResultCard(state.autoAssignResult) : "";

  root.innerHTML = `
    <section class="card highlight">
      <h3>自动分配目标</h3>
      <p class="muted">基于目标分配器 v2.7.3 内置的 208,050 个星系，按观测窗口的可见高度、太阳距离与设备极限星等筛选，再综合星系参数、月距、设备视场/面亮度/曝光/采样与同视场聚类评分，自动将推荐目标分配给你。</p>
      ${
        devices.length
          ? `<form id="auto-assign-form" class="stack" style="margin-top:10px">
        <div class="form-row">
          <label class="field"><span>使用设备</span><select name="device_id" required>${deviceOptions}</select></label>
          <label class="field"><span>观测日期（北京时间）</span><input type="date" name="date" required value="${defaultDate}" /></label>
          <label class="field"><span>开始时间（24 小时制）</span><input type="time" name="start_time" required value="20:00" /></label>
          <label class="field"><span>观测时长（小时）</span><input type="number" name="duration_hours" required min="0.25" max="12" step="0.25" value="4" /></label>
          <label class="field"><span>最低高度（°）</span><input type="number" name="min_alt" required min="0" max="90" step="1" value="30" /></label>
          <label class="field"><span>分配数量</span><input type="number" name="n" required min="1" max="50" step="1" value="20" /></label>
          <label class="field"><span>近邻星系加权</span><select name="near_weight">
            <option value="1" selected>标准（1）</option>
            <option value="0">关闭（0）</option>
            <option value="2">加强（2）</option>
          </select></label>
        </div>
        <p class="hint">每次自动分配前会清理你名下尚未点击「已拍摄」的旧自动目标；已拍摄和手动添加的目标会保留。自动分配的目标不计入优先级。观测窗口开始时间按北京时间（UTC+8）换算。</p>
        <div class="member-actions">
          <button id="auto-assign-btn" class="btn btn-primary" type="submit">自动分配目标</button>
        </div>
        <p id="auto-assign-msg" class="hint" role="status"></p>
      </form>`
          : `<p class="muted" style="margin-top:8px">你还没有填写可用于自动分配的观测设备。请先到「我的设备」填写光学与相机参数。</p>
        <div class="member-actions"><button id="go-devices-btn" class="btn btn-primary" type="button" style="margin-top:8px">去填写设备</button></div>`
      }
    </section>

    ${autoResultHtml}

    ${has("assign_low_target") ? `<section class="card">
      <h3>分配目标</h3>
      <p class="muted">管理员可分配低级 / 紧急目标${u.role === "system" ? "；最高级用户可直接分配高级紧急目标" : "；高级紧急目标需向最高级用户请示"}。</p>
      <form id="target-form" class="stack" style="margin-top:10px">
        <div class="form-row">
          <label class="field"><span>目标名称 *</span><input name="name" required maxlength="120" placeholder="如：SN 候选 / 小行星候选" /></label>
          <label class="field"><span>级别</span><select name="priority">${priorityOptions}</select></label>
          <label class="field"><span>RA（J2000）</span><input name="ra" maxlength="40" placeholder="如：12h 34m 56s" /></label>
          <label class="field"><span>Dec（J2000）</span><input name="dec" maxlength="40" placeholder="如：+56° 12′ 34″" /></label>
          <label class="field"><span>分配给</span><select name="assigned_to"><option value="">暂不分配</option>${memberOptions}</select></label>
        </div>
        <label class="field"><span>说明 / 观测要求</span><textarea name="description" maxlength="1000"></textarea></label>
        <button class="btn btn-primary" type="submit">发布目标</button>
      </form>
    </section>` : ""}

    ${has("request_high_target") && u.role !== "system" ? `<section class="card">
      <h3>请示最高级用户分配高级紧急目标</h3>
      <form id="high-target-request-form" class="stack" style="margin-top:8px">
        <div class="form-row">
          <label class="field"><span>目标名称 *</span><input name="title" required maxlength="120" /></label>
          <label class="field"><span>RA（J2000）</span><input name="ra" maxlength="40" /></label>
          <label class="field"><span>Dec（J2000）</span><input name="dec" maxlength="40" /></label>
          <label class="field"><span>建议分配成员</span><select name="suggested_username"><option value="">不指定</option>${memberOptions}</select></label>
        </div>
        <label class="field"><span>说明 / 紧急理由</span><textarea name="description" maxlength="1000"></textarea></label>
        <button class="btn btn-primary" type="submit">提交请示</button>
      </form>
      <p class="hint">提交后由最高级用户（system）审批，批准后自动生成高级紧急目标。</p>
    </section>` : ""}

    <section class="card">
      <h3>观测目标（${targets.length}）</h3>
      ${targets.length ? targets.map(targetCard).join("") : '<p class="empty">暂无观测目标。</p>'}
    </section>

    <section class="card">
      <h3>${u.role === "system" || u.role === "admin" ? "请示记录" : "我的请示"}</h3>
      ${requests.length ? requests.map(requestCard).join("") : '<p class="empty">暂无请示记录。</p>'}
    </section>`;

  const goDevices = $("#go-devices-btn", root);
  if (goDevices) goDevices.addEventListener("click", () => switchView("devices"));

  const clearAuto = $("#clear-auto-result", root);
  if (clearAuto) {
    clearAuto.addEventListener("click", async () => {
      state.autoAssignResult = null;
      await switchView("targets");
    });
  }

  async function changeTargetShot(id, action) {
    const r = await api(`/api/targets/${id}/${action}`, { method: "POST" });
    if (!r.ok) {
      toast(r.data.message || (action === "shot" ? "标记失败" : "撤销失败"), "err");
      return;
    }
    toast(r.data.message || (action === "shot" ? "已标记为已拍摄" : "已撤销已拍摄状态"), "ok");
    if (state.autoAssignResult && Array.isArray(state.autoAssignResult.items)) {
      const updated = r.data.target || {};
      for (const it of state.autoAssignResult.items) {
        if (Number(it.id) === Number(id)) {
          it.status = updated.status || (action === "shot" ? "done" : "assigned");
          it.shot_at = updated.shot_at || null;
        }
      }
    }
  }

  $$("[data-shot-target]", root).forEach((btn) =>
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      await changeTargetShot(btn.dataset.shotTarget, "shot");
      await switchView("targets");
    })
  );

  $$("[data-unshot-target]", root).forEach((btn) =>
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      await changeTargetShot(btn.dataset.unshotTarget, "unshot");
      await switchView("targets");
    })
  );

  const autoForm = $("#auto-assign-form", root);
  if (autoForm) {
    autoForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const btn = $("#auto-assign-btn", root);
      const msg = $("#auto-assign-msg", root);
      const fd = new FormData(autoForm);
      const body = {
        device_id: Number(fd.get("device_id")),
        date: fd.get("date"),
        start_time: fd.get("start_time"),
        duration_hours: Number(fd.get("duration_hours")),
        min_alt: Number(fd.get("min_alt")),
        n: Number(fd.get("n")),
        near_weight: Number(fd.get("near_weight")),
      };
      btn.disabled = true;
      btn.textContent = "计算中…";
      msg.textContent = "正在对 208,050 个星系进行可见性筛选与综合评分，请稍候…";
      msg.className = "hint";
      const r = await api("/api/targets/auto", { method: "POST", body });
      btn.disabled = false;
      btn.textContent = "自动分配目标";
      if (!r.ok) {
        msg.textContent = r.data.message || "自动分配失败";
        msg.className = "hint err";
        return;
      }
      state.autoAssignResult = r.data;
      toast(r.data.message || "自动分配完成", (r.data.items || []).length ? "ok" : "");
      await switchView("targets");
    });
  }

  const targetForm = $("#target-form", root);
  if (targetForm) {
    targetForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const body = Object.fromEntries(new FormData(targetForm).entries());
      const r = await api("/api/targets", { method: "POST", body });
      if (!r.ok) {
        toast(r.data.message || "发布失败", "err");
        return;
      }
      toast("目标已发布", "ok");
      await switchView("targets");
    });
  }

  const highTargetForm = $("#high-target-request-form", root);
  if (highTargetForm) {
    highTargetForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const body = Object.fromEntries(new FormData(highTargetForm).entries());
      const r = await api("/api/requests/target", { method: "POST", body });
      if (!r.ok) {
        toast(r.data.message || "提交失败", "err");
        return;
      }
      toast("已提交请示，等待最高级用户审批", "ok");
      await switchView("targets");
    });
  }
}

/* ---------- 在线查验（管理员 / 研究员 / 超级管理员） ---------- */

let verifyPollTimer = null;

function stopVerifyPolling() {
  if (verifyPollTimer) {
    clearTimeout(verifyPollTimer);
    verifyPollTimer = null;
  }
}

function scheduleVerifyPolling() {
  stopVerifyPolling();
  verifyPollTimer = setTimeout(() => {
    if (state.view === "verify") switchView("verify");
  }, 8000);
}

function verifyMetaSummary(c) {
  const meta = c.result_meta || {};
  const parts = [];
  const tpl = meta.template || {};
  if (tpl.label) parts.push(`模板：${esc(tpl.label)}`);
  else if (meta.hips_source) parts.push(`模板：${esc(meta.hips_source)}`);
  if (meta.shape && meta.shape.length === 2) parts.push(`尺寸 ${meta.shape[1]}×${meta.shape[0]}`);
  if (meta.fwhm) {
    const a = meta.fwhm.science_px;
    const b = meta.fwhm.template_px !== undefined ? meta.fwhm.template_px : meta.fwhm.sdss_px;
    parts.push(`FWHM 科学 ${a !== undefined ? Number(a).toFixed(2) : "—"} px / 模板 ${b !== undefined ? Number(b).toFixed(2) : "—"} px`);
  }
  if (meta.shift) parts.push(`对齐偏移 dx=${Number(meta.shift.dx || 0).toFixed(2)} dy=${Number(meta.shift.dy || 0).toFixed(2)} px`);
  if (meta.flux_ratio !== undefined && meta.flux_ratio !== null) parts.push(`流量比 ${Number(meta.flux_ratio).toFixed(3)}`);
  if (meta.gaia_count !== undefined) {
    const src = meta.gaia_source || "DR4";
    let g = `Gaia ${esc(src)} 已知星 ${Number(meta.gaia_count)} 颗`;
    if (meta.gaia_variable_count !== undefined) g += `（变星 ${Number(meta.gaia_variable_count)} 颗，紫圈）`;
    parts.push(g);
  }
  if (Array.isArray(meta.candidates)) parts.push(`差分候选 ${meta.candidates.length} 个${meta.candidates[0] && meta.candidates[0].snr ? `（最高 ${Number(meta.candidates[0].snr).toFixed(1)}σ）` : ""}`);
  return parts;
}

function verifyCard(c) {
  const vs = VERIFY_STATUS_LABELS[c.status] || [c.status, "badge-muted"];
  const owner = c.owner_name || c.owner_username
    ? `${esc(c.owner_name || c.owner_username)} (@${esc(c.owner_username || "")})`
    : "未知上传者";
  const summary = verifyMetaSummary(c).map((x) => `<span>${x}</span>`).join("");
  const canRetry = ["queued", "processing", "failed", "ready"].includes(c.status);
  const retryLabel = c.status === "failed" ? "重试" : c.status === "ready" ? "重新查验" : "重新提交云端处理";
  const showImage = c.has_image && c.image_url && ["ready", "flagged"].includes(c.status);
  const p = c.products || {};
  const hasProducts = !!(p.science && p.template && p.difference);
  let body = "";
  if (showImage) {
    body += `<div class="verify-image-wrap"><a href="${esc(c.image_url)}" target="_blank" rel="noopener" title="点击查看原图"><img class="verify-triplet" src="${esc(c.image_url)}" loading="lazy" alt="科学图 / 巡天模板 / ZOGY 差分三联图" /></a></div>`;
    if (hasProducts) {
      body += `<div class="verify-products">
        <a class="btn btn-small" href="${esc(p.science)}" download>下载科学图 FITS（带 WCS）</a>
        <a class="btn btn-small" href="${esc(p.template)}" download>下载模板图 FITS（带 WCS）</a>
        <a class="btn btn-small" href="${esc(p.difference)}" download>下载差分图 FITS（带 WCS）</a>
      </div>`;
    } else if (c.status === "ready") {
      body += `<p class="hint">该提交暂无 FITS 产物（由旧版流水线生成），点击下方「重新查验」可生成带 WCS 的科学图、模板图与差分图。</p>`;
    }
  }
  if (c.status === "ready") {
    body += `<div class="verify-actions">
      <input class="verify-note" type="text" maxlength="500" data-verify-note="${c.id}" placeholder="审核备注（可选）" />
      <button class="btn btn-small btn-danger" type="button" data-verify-review="no_target" data-verify-id="${c.id}">这份数据不包含可疑目标</button>
      <button class="btn btn-small btn-primary" type="button" data-verify-review="suspicious" data-verify-id="${c.id}">这是可疑目标</button>
    </div>
    <p class="hint">选择「不包含可疑目标」将自动删除桶内原始数据、三联图与全部 FITS 产物；选择「这是可疑目标」将保留数据与产物并上报超级管理员。</p>`;
  } else if (c.status === "queued" || c.status === "processing") {
    body += `<p class="hint">${c.status === "processing" ? "正在下载数据、匹配 SDSS / Pan-STARRS / DSS 模板、对齐与 ZOGY 差分并标注 Gaia 已知星/变星，请稍候（约 1–4 分钟）…" : "已进入云端查验队列，等待处理…"}</p>`;
  } else if (c.status === "failed") {
    body += `<p class="hint err">处理失败：${esc(c.error || "未知错误")}</p>`;
  } else if (c.status === "cleared") {
    body += `<p class="hint ok">已确认不包含可疑目标，原数据与产物已自动删除。</p>`;
  } else if (c.status === "flagged") {
    body += `<p class="hint">已标记为可疑目标，数据与产物已保留并上报超级管理员（请示 #${esc(c.report_request_id || "—")}）。</p>`;
  }
  if (c.error && c.status !== "failed") {
    body += `<p class="hint err">${esc(c.error)}</p>`;
  }
  const reviewed = c.reviewed_at
    ? `审核人：${esc(c.reviewer_name || c.reviewer_username || "—")} · ${fmtTime(c.reviewed_at)}${c.review_note ? ` · 备注：${esc(c.review_note)}` : ""}`
    : "";
  const metaBits = [
    c.band ? `滤镜 ${esc(c.band)}` : "",
    c.ra || c.dec ? `RA ${esc(c.ra || "—")} Dec ${esc(c.dec || "—")}` : "",
    formatSize(c.size),
  ].filter(Boolean).join(" · ");
  return `<article class="item-card verify-card" data-check-id="${c.id}">
    <div class="item-head">
      <div>
        <h4>#${c.id} · ${esc(c.filename)}</h4>
        <p class="meta" style="margin-top:4px">上传者：${owner} · ${fmtTime(c.created_at)} · ${metaBits}</p>
      </div>
      <div class="badges"><span class="badge ${vs[1]}">${esc(vs[0])}</span></div>
    </div>
    ${c.note ? `<p class="muted" style="margin-top:6px">上传备注：${esc(c.note)}</p>` : ""}
    ${summary ? `<p class="verify-meta mono">${summary}</p>` : ""}
    ${body}
    <div class="item-head" style="margin-top:8px">
      <p class="meta" style="margin:0">${reviewed}</p>
      ${canRetry ? `<button class="btn btn-small" type="button" data-verify-retry="${c.id}">${retryLabel}</button>` : ""}
    </div>
  </article>`;
}

async function renderVerify(root) {
  const r = await api("/api/verify");
  if (!r.ok) {
    root.innerHTML = `<section class="card"><p class="hint err">${esc(r.data.message || "读取查验列表失败")}</p></section>`;
    return;
  }
  const checks = r.data.checks || [];
  root.innerHTML = `
    <section class="card highlight">
      <div class="news-admin-head">
        <div>
          <h3>在线查验</h3>
          <p class="muted">对上传到存储桶的 FITS 数据自动执行：读取 WCS → 获取 SDSS DR9 历史模板 → 对齐 + ZOGY 差分 → Gaia DR4 锥形搜索并标注已知星 → 生成三联图。管理员、研究员和超级管理员可在线判断。</p>
        </div>
        <button id="verify-refresh" class="btn btn-small" type="button">扫描存储桶</button>
      </div>
      <p class="hint">「这份数据不包含可疑目标」：自动删除桶内原始数据与三联图；「这是可疑目标」：保留数据、上报超级管理员并在审批中生成请示。</p>
    </section>
    <section class="card">
      <h3>查验队列（${checks.length}）</h3>
      ${checks.length ? checks.map(verifyCard).join("") : '<p class="empty">暂无待查验数据。上传数据或点击「扫描存储桶」后会出现在这里。</p>'}
    </section>`;

  const refreshBtn = $("#verify-refresh", root);
  if (refreshBtn) {
    refreshBtn.addEventListener("click", async () => {
      refreshBtn.disabled = true;
      refreshBtn.textContent = "扫描中…";
      const res = await api("/api/verify/refresh", { method: "POST" });
      refreshBtn.disabled = false;
      refreshBtn.textContent = "扫描存储桶";
      if (!res.ok) {
        toast(res.data.message || "扫描失败", "err");
        return;
      }
      toast(
        `扫描完成：新增 ${res.data.added || 0} 个查验任务${res.data.trigger_errors ? `，${res.data.trigger_errors} 个启动失败可重试` : ""}`,
        (res.data.added || 0) ? "ok" : ""
      );
      await switchView("verify");
    });
  }

  $$("[data-verify-retry]", root).forEach((btn) =>
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      const res = await api(`/api/verify/${btn.dataset.verifyRetry}/retry`, { method: "POST" });
      if (!res.ok) toast(res.data.message || "提交失败", "err");
      else toast(res.data.message || "已重新提交云端查验", "ok");
      await switchView("verify");
    })
  );

  $$("[data-verify-review]", root).forEach((btn) =>
    btn.addEventListener("click", async () => {
      const id = btn.dataset.verifyId;
      const decision = btn.dataset.verifyReview;
      const noteEl = root.querySelector(`[data-verify-note="${id}"]`);
      const note = noteEl ? noteEl.value.trim() : "";
      if (decision === "no_target") {
        if (!confirm("确认这份数据不包含可疑目标？确认后会自动删除桶内数据和三联图，且不可恢复。")) return;
      } else {
        if (!confirm("确认这是可疑目标？数据将被保留并上报超级管理员。")) return;
      }
      btn.disabled = true;
      const res = await api(`/api/verify/${id}/review`, { method: "POST", body: { decision, note } });
      if (!res.ok) {
        toast(res.data.message || "提交审核失败", "err");
        btn.disabled = false;
        return;
      }
      toast(res.data.message || "审核结果已保存", "ok");
      await switchView("verify");
    })
  );

  if (checks.some((c) => ["queued", "processing"].includes(c.status))) scheduleVerifyPolling();
}

/* ---------- Fink 超新星查验（仅超级管理员，候选流 -> ASTER -> SN / variable / TDE） ---------- */

let finkPollTimer = null;
let finkVetCache = null;
let finkRenderSeq = 0;
const FINK_POLL_MS = 6000;
const FINK_SECTION_SELECTORS = {
  summary: "#fink-summary-card",
  inbox: "#fink-inbox-card",
  archive: "#fink-archive-card",
  latest: "#fink-latest-card",
  history: "#fink-history-card",
};

function stopFinkPolling() {
  if (finkPollTimer) {
    clearTimeout(finkPollTimer);
    finkPollTimer = null;
  }
}

function scheduleFinkPolling() {
  stopFinkPolling();
  finkPollTimer = setTimeout(async () => {
    finkPollTimer = null;
    if (state.view !== "fink") return;
    const root = $("#view-root");
    if (!root || !root.querySelector(".fink-vet-page")) return;
    try {
      await renderFinkVet(root, { silent: true });
    } catch (err) {
      console.error(err);
      if (state.view === "fink" && finkVetCache && finkVetCache.active) scheduleFinkPolling();
    }
  }, FINK_POLL_MS);
}

function fmtNum(v, digits = 3) {
  if (v === null || v === undefined || v === "") return "—";
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(digits) : "—";
}

function finkPredShort(pred) {
  const pl = FINK_PRED_LABELS[pred];
  return pl ? pl[0] : (pred || "未知");
}

function finkPredOptionsHtml(current) {
  return ["SN", "variable", "TDE"].map((k) => {
    const pl = FINK_PRED_LABELS[k] || [k];
    return `<option value="${k}"${k === current ? " selected" : ""}>${esc(pl[0])}</option>`;
  }).join("");
}

function finkLabelEditHtml(a) {
  if (!a || !a.alert_id) return "";
  const orig = a.pred_original || a.pred || "";
  const corrected = !!a.label_corrected;
  return `<div class="fink-label-edit">
    <label>更正标签 <select class="fink-label-select" data-fink-label-select="${esc(a.alert_id)}">${finkPredOptionsHtml(a.pred || "")}</select></label>
    <button type="button" class="btn btn-small" data-fink-label-save="${esc(a.alert_id)}">保存标签</button>
    ${corrected ? `<span class="hint">原 ASTER：${esc(finkPredShort(orig))}${a.label_corrected_by ? ` · 由 ${esc(a.label_corrected_by)} 更正` : ""}</span>` : ""}
  </div>`;
}

function finkAlertCard(a, showTriage = false) {
  const pl = FINK_PRED_LABELS[a.pred] || [a.pred || "未知", "badge-muted"];
  const p = a.probabilities || {};
  const url = a.fink_url && /^https?:\/\//.test(a.fink_url)
    ? a.fink_url
    : (a.objectId ? `https://fink-portal.org/${encodeURIComponent(a.objectId)}` : "");
  const coords = (a.ra !== null && a.ra !== undefined) || (a.dec !== null && a.dec !== undefined)
    ? `RA ${fmtNum(a.ra, 5)}° · Dec ${fmtNum(a.dec, 5)}°`
    : "";
  const tc = a.tns_check && typeof a.tns_check === "object" ? a.tns_check : null;
  const tnsKnown = !!(tc && (tc.known || (tc.manual && tc.manual.known)));
  const tnsMeta = tc
    ? (tnsKnown ? `TNS 已知${tc.nearest_name ? `（${esc(tc.nearest_name)}）` : ""}` : `TNS 未见已知${tc.nearest_name ? `（最近 ${esc(tc.nearest_name)} 距 ${fmtNum(tc.separation_arcsec, 1)}″）` : ""}`)
    : "";
  const gc = a.gaia_check && typeof a.gaia_check === "object" ? a.gaia_check : null;
  const varLabel = gc && !(gc.is_vsx || /vsx/i.test(gc.catalog || "")) && /gaiadr4/i.test(gc.catalog || "") ? "Gaia DR4" : "VSX";
  const gaiaMeta = gc && gc.checked
    ? (gc.variable
      ? `${varLabel} 已知变星（${fmtNum(gc.radius_arcsec, 0)}″ 内 ${Number(gc.n_sources) || 0} 源）`
      : `${varLabel} 未见已知变星（${fmtNum(gc.radius_arcsec, 0)}″ 内 ${Number(gc.n_sources) || 0} 源${gc.nearest_separation_arcsec !== null && gc.nearest_separation_arcsec !== undefined ? `，最近 ${esc(gc.nearest_best_class || gc.nearest_flag || gc.nearest_source_id || "")} 距 ${fmtNum(gc.nearest_separation_arcsec, 2)}″` : ""}）`)
    : "";
  const href = a.objectId
    ? `/psn-${finkSlugJs(a.objectId)}${a.alert_id ? `?alert=${a.alert_id}` : ""}`
    : "";
  const metaBits = [
    a.scan_id ? `来自查验 #${esc(a.scan_id)}` : "",
    coords,
    a.magpsf !== null && a.magpsf !== undefined ? `mag ${fmtNum(a.magpsf, 2)} ± ${fmtNum(a.sigmapsf, 3)}` : "",
    a.jd !== null && a.jd !== undefined ? `JD ${fmtNum(a.jd, 4)}` : "",
    a.fink_classification ? `Fink 分类：${esc(a.fink_classification)}` : "",
    tnsMeta,
    gaiaMeta,
  ].filter(Boolean).join(" · ");
  const origLabel = a.pred_original || a.pred || "";
  const labelCorrected = !!a.label_corrected;
  return `<article class="item-card fink-alert-card" data-fink-alert-id="${esc(a.alert_id || "")}">
    <div class="item-head">
      <div>
        <h4>${href ? `<a class="fink-candidate-title" href="${esc(href)}" data-candidate-link data-object-id="${esc(a.objectId || "")}" data-alert-id="${esc(a.alert_id || "")}">${esc(a.objectId || "未知天体")} <span class="fink-open-hint">查看详情 →</span></a>` : esc(a.objectId || "未知天体")} <span class="badge ${pl[1]}">${esc(pl[0])}</span> ${labelCorrected ? `<span class="badge badge-muted">已人工更正（原 ${esc(finkPredShort(origLabel))}）</span>` : ""} ${tc ? (tnsKnown ? '<span class="badge badge-high">TNS 已知</span>' : '<span class="badge badge-ok">TNS 非已知</span>') : ""} ${gc && gc.checked ? (gc.variable ? `<span class="badge badge-high">${esc(varLabel)} 已知变星</span>` : `<span class="badge badge-ok">${esc(varLabel)} 非已知</span>`) : ""}</h4>
        <p class="meta" style="margin-top:4px">${metaBits}</p>
      </div>
      <div class="badges"><span class="badge badge-muted">ASTER 置信度 ${fmtNum(a.score, 3)}</span></div>
    </div>
    ${a.image_url ? `<div class="fink-triplet-wrap"><img class="fink-triplet" src="${esc(a.image_url)}" alt="${esc(a.objectId || "")} 三视图：Science / Template / Difference" loading="lazy" /></div>` : ""}
    <div class="fink-prob-grid">
      <div class="fink-prob"><span>bogus</span><strong>${fmtNum(p.bogus, 3)}</strong></div>
      <div class="fink-prob"><span>SN</span><strong>${fmtNum(p.SN, 3)}</strong></div>
      <div class="fink-prob"><span>variable</span><strong>${fmtNum(p.variable, 3)}</strong></div>
      <div class="fink-prob"><span>TDE</span><strong>${fmtNum(p.TDE, 3)}</strong></div>
    </div>
    <div class="fink-card-links">
      ${href ? `<a class="btn btn-primary fink-detail-btn" href="${esc(href)}" data-candidate-link data-object-id="${esc(a.objectId || "")}" data-alert-id="${esc(a.alert_id || "")}">查看完整候选详情页 →</a>` : ""}
      ${url ? `<a class="fink-portal-link" href="${esc(url)}" target="_blank" rel="noopener">在 Fink Portal 查看 ${esc(a.objectId || "")} ↗</a>` : ""}
    </div>
    ${showTriage && a.alert_id ? `<div class="fink-triage-row">
      <button type="button" class="btn btn-danger fink-false-btn" data-false-positive="${esc(a.alert_id)}" data-object-id="${esc(a.objectId || "")}">标记为假目标并删除</button>
      <span class="hint">标记后不再显示在待处理警报中（保留审计记录）</span>
    </div>
    <div class="fink-triage-row fink-label-row">
      <button type="button" class="btn btn-small fink-archive-add-btn" data-fink-archive="${esc(a.alert_id)}" data-object-id="${esc(a.objectId || "")}">加入档案夹</button>
      ${finkLabelEditHtml(a)}
    </div>` : ""}
  </article>`;
}

function finkArchiveCard(a) {
  const pl = FINK_PRED_LABELS[a.pred] || [a.pred || "未知", "badge-muted"];
  const orig = a.pred_original || a.pred || "";
  const corrected = !!a.label_corrected;
  const kk = String(a.known_kind || "").toUpperCase();
  const knownLabel = kk === "TNS" ? "TNS 已归档" : (kk === "VSX" ? "VSX 已归档" : "已归档");
  const sourceLabel = a.source === "auto" ? "自动核查" : (a.source === "manual-known" ? "核查命中" : "手动加入");
  const knownBits = [
    knownLabel,
    a.known_name ? `对象：${a.known_name}` : "",
    a.known_type ? `类型：${a.known_type}` : "",
    a.separation_arcsec !== null && a.separation_arcsec !== undefined ? `角距 ${fmtNum(a.separation_arcsec, 2)}″` : "",
  ].filter(Boolean).join(" · ");
  const coords = (a.ra !== null && a.ra !== undefined) || (a.dec !== null && a.dec !== undefined)
    ? `RA ${fmtNum(a.ra, 5)}° · Dec ${fmtNum(a.dec, 5)}°`
    : "";
  const metaBits = [
    `归档：${fmtTime(a.updated_at || a.created_at)}`,
    sourceLabel,
    a.scan_id ? `查验 #${esc(a.scan_id)}` : "",
    coords,
    a.magpsf !== null && a.magpsf !== undefined ? `mag ${fmtNum(a.magpsf, 2)} ± ${fmtNum(a.sigmapsf, 3)}` : "",
  ].filter(Boolean).join(" · ");
  const href = a.page_url || (a.objectId && a.alert_id ? `/psn-${finkSlugJs(a.objectId)}?alert=${a.alert_id}` : "");
  const url = a.fink_url && /^https?:\/\//.test(a.fink_url)
    ? a.fink_url
    : (a.objectId ? `https://fink-portal.org/${encodeURIComponent(a.objectId)}` : "");
  return `<article class="item-card fink-archive-card" data-fink-archive-id="${esc(a.archive_id || "")}">
    <div class="fink-archive-head">
      <input type="checkbox" class="fink-archive-check" data-fink-archive-check value="${esc(a.archive_id || "")}" aria-label="选择 ${esc(a.objectId || "")}" />
      <div class="fink-archive-main">
        <div class="item-head">
          <div>
            <h4>${href ? `<a class="fink-candidate-title" href="${esc(href)}" data-candidate-link data-object-id="${esc(a.objectId || "")}" data-alert-id="${esc(a.alert_id || "")}">${esc(a.objectId || "未知天体")}</a>` : esc(a.objectId || "未知天体")} <span class="badge ${pl[1]}">${esc(pl[0])}</span>${corrected ? ` <span class="badge badge-muted">已人工更正（原 ${esc(finkPredShort(orig))}）</span>` : ""} <span class="badge badge-high">${esc(knownLabel)}</span></h4>
            <p class="meta" style="margin-top:4px">${esc(knownBits)}</p>
            <p class="meta">${esc(metaBits)}</p>
          </div>
          <div class="badges">
            <button type="button" class="btn btn-danger btn-small" data-fink-archive-delete="${esc(a.archive_id || "")}">删除</button>
          </div>
        </div>
        ${a.image_url ? `<div class="fink-triplet-wrap"><img class="fink-triplet" src="${esc(a.image_url)}" alt="${esc(a.objectId || "")} 三视图：Science / Template / Difference" loading="lazy" /></div>` : ""}
        <div class="fink-card-links">
          ${href ? `<a class="btn btn-small btn-primary" href="${esc(href)}" data-candidate-link data-object-id="${esc(a.objectId || "")}" data-alert-id="${esc(a.alert_id || "")}">查看候选详情 →</a>` : ""}
          ${url ? `<a class="fink-portal-link" href="${esc(url)}" target="_blank" rel="noopener">在 Fink Portal 查看 ${esc(a.objectId || "")} ↗</a>` : ""}
        </div>
      </div>
    </div>
  </article>`;
}

function finkSummaryBits(s) {
  const sum = s.summary || {};
  const c = sum.class_counts || {};
  const bits = [];
  if (sum.alerts_seen !== undefined) bits.push(`收到警报 ${Number(sum.alerts_seen) || 0} 条`);
  if (sum.alerts_classified !== undefined) bits.push(`ASTER 分类 ${Number(sum.alerts_classified) || 0} 条`);
  bits.push(`SN ${Number(c.SN) || 0} · 变星 ${Number(c.variable) || 0} · TDE ${Number(c.TDE) || 0} · bogus ${Number(c.bogus) || 0}`);
  if (sum.model_candidates !== undefined) bits.push(`ASTER 候选 ${Number(sum.model_candidates) || 0} 条`);
  if (sum.tns_excluded !== undefined) {
    const ec = sum.tns_excluded_classes || {};
    bits.push(`TNS 已知剔除 ${Number(sum.tns_excluded) || 0} 条（SN ${Number(ec.SN) || 0} · 变星 ${Number(ec.variable) || 0} · TDE ${Number(ec.TDE) || 0}）`);
  }
  if (sum.tns_radius_arcsec !== undefined) bits.push(`TNS 匹配半径 ${fmtNum(sum.tns_radius_arcsec, 0)}″${sum.tns_csv_date ? ` · CSV ${esc(sum.tns_csv_date)}` : ""}`);
  const varSumLabel = /vsx/i.test(sum.gaia_catalog || "") || !sum.gaia_catalog ? "VSX" : "Gaia DR4";
  if (sum.gaia_checked !== undefined) bits.push(`${varSumLabel} 已核验 ${Number(sum.gaia_checked) || 0} 条${sum.gaia_radius_arcsec !== undefined ? `（半径 ${fmtNum(sum.gaia_radius_arcsec, 0)}″）` : ""}`);
  if (sum.gaia_excluded !== undefined) {
    const gc = sum.gaia_excluded_classes || {};
    bits.push(`${varSumLabel} 已知变星剔除 ${Number(sum.gaia_excluded) || 0} 条（SN ${Number(gc.SN) || 0} · 变星 ${Number(gc.variable) || 0} · TDE ${Number(gc.TDE) || 0}）`);
  }
  if (sum.gaia_excluded_objects && sum.gaia_excluded_objects.length) {
    bits.push(`${varSumLabel} 剔除：${sum.gaia_excluded_objects.map((x) => `${esc(x.objectId || "")}${x.source_id ? `→${esc(x.source_id)}` : ""}${x.variability_type ? `（${esc(x.variability_type)}）` : ""}`).join("、")}`);
  }
  if (sum.returned !== undefined) bits.push(`非已知回传 ${Number(sum.returned) || 0} 条`);
  if (sum.known_returned !== undefined) bits.push(`已知命中原样回传 ${Number(sum.known_returned) || 0} 条`);
  if (sum.known_saved !== undefined) bits.push(`自动归档 ${Number(sum.known_saved) || 0} 条`);
  if (sum.new_alerts !== undefined) bits.push(`新增待处理 ${Number(sum.new_alerts) || 0} 条`);
  if (sum.duplicates_skipped) bits.push(`已在警报库跳过 ${Number(sum.duplicates_skipped) || 0} 条`);
  if (sum.render_errors) bits.push(`三视图渲染失败 ${Number(sum.render_errors)} 条`);
  if (sum.decode_errors) bits.push(`解码失败 ${Number(sum.decode_errors)} 条`);
  if (sum.elapsed_sec !== undefined) bits.push(`耗时 ${fmtNum(sum.elapsed_sec, 1)} s`);
  if (sum.model) bits.push(`ASTER${sum.model === "ASTER" ? "" : `（旧记录 ${esc(sum.model)}）`}${sum.model_epoch !== null && sum.model_epoch !== undefined ? `（epoch ${esc(sum.model_epoch)}）` : ""}`);
  return bits;
}

function finkScanBrief(s) {
  if (s.status === "queued") return "排队中…";
  if (s.status === "processing") return "处理中…";
  if (s.status === "failed") return "查看失败原因";
  const sum = s.summary || {};
  const bits = [];
  if (sum.alerts_seen !== undefined) bits.push(`警报 ${Number(sum.alerts_seen) || 0}`);
  if (sum.model_candidates !== undefined) bits.push(`ASTER 候选 ${Number(sum.model_candidates) || 0}`);
  if (sum.returned !== undefined) bits.push(`回传 ${Number(sum.returned) || 0}`);
  if (sum.new_alerts !== undefined) bits.push(`新增待处理 ${Number(sum.new_alerts) || 0}`);
  return bits.join(" · ") || "查看汇总";
}

function finkScanCard(s, detailed = true, opts = {}) {
  const st = FINK_STATUS_LABELS[s.status] || [s.status, "badge-muted"];
  const results = Array.isArray(s.results) ? s.results : [];
  const bitsHtml = finkSummaryBits(s).map((x) => `<span>${x}</span>`).join("");
  let body = "";
  if (s.status === "queued" || s.status === "processing") {
    body = `<p class="hint">${s.status === "processing" ? "GitHub Action 正在拉取 Fink 候选警报流并用 ASTER 模型分类，完成后只把 SN / 变星 / TDE 回传给超级管理员。页面会自动更新进度，无需手动刷新。" : "已进入云端 Fink 查验队列，等待 GitHub Action 启动…"}</p>`;
  } else if (s.status === "failed") {
    body = `<p class="hint err">Fink 查验失败：${esc(s.error || "未知错误")}</p>`;
  } else if (s.status === "done") {
    if (detailed) {
      body = `${bitsHtml ? `<p class="verify-meta mono">${bitsHtml}</p>` : ""}
        ${results.length
          ? `<div class="fink-results">${results.map(finkAlertCard).join("")}</div>`
          : '<p class="hint">本轮没有非已知的 SN / 变星 / TDE 候选（TNS 已知、VSX 已知变星、bogus 或未收到候选警报）。</p>'}`;
    } else {
      body = bitsHtml ? `<p class="verify-meta mono">${bitsHtml}</p>` : "";
    }
  }
  return `<details class="item-card fink-scan-card" data-fink-scan-id="${s.id}"${opts.open ? " open" : ""}>
    <summary class="fink-scan-summary" title="展开或收起本次查验">
      <div class="fink-scan-summary-main">
        <h4>Fink 查验 #${s.id}${s.trigger_kind === "auto" ? ' <span class="badge badge-ok">自动</span>' : ""}${s.topic ? ` · <span class="mono">${esc(s.topic)}</span>` : ""}</h4>
        <p class="meta">发起时间：${fmtTime(s.created_at)}${s.finished_at ? ` · 完成：${fmtTime(s.finished_at)}` : ""}</p>
      </div>
      <div class="fink-scan-summary-side">
        <span class="fink-scan-brief">${esc(finkScanBrief(s))}</span>
        <span class="badge ${st[1]}">${esc(st[0])}</span>
        <span class="fink-scan-chevron" aria-hidden="true">▸</span>
      </div>
    </summary>
    <div class="fink-scan-body">${body || '<p class="hint">暂无更多详情。</p>'}</div>
  </details>`;
}

function finkVetSectionsHtml({ inbox, archive, latest, active, history, auto }) {
  const topic = esc((latest && latest.topic) || "fink_sn_candidates_ztf");
  const autoInfo = auto || { enabled: true, label: "每日 05:00（Palomar 当地时间）" };
  const autoLine = autoInfo.enabled
    ? `系统会${esc(autoInfo.label || "每日 05:00（Palomar 当地时间）")}自动发起一次查验`
    : "每日自动查验当前已关闭";
  const summary = `<section class="card highlight" id="fink-summary-card">
      <div class="news-admin-head">
        <div>
          <h3>Fink 超新星查验</h3>
          <p class="muted">仅超级管理员可用。从 Fink 候选警报流（<span class="mono">${topic}</span>）拉取 ZTF 候选警报，用 ASTER 模型做四分类（bogus / SN / variable / TDE）；再下载 TNS 每日公开 CSV 在本地交叉比对（内部名精确匹配 + 30″ 坐标匹配），并对剩余候选做 AAVSO VSX 已知变星锥形搜索（HEASARC <span class="mono">aavsovsx</span> VO 服务，默认 10″ 内命中 VSX 变星）。TNS 与 VSX 均未知的 SN / 变星 / TDE 候选回传到「待处理警报」；核查中命中的已知目标自动进入「档案夹」。</p>
        </div>
        <button id="fink-check" class="btn btn-primary" type="button" ${active ? "disabled" : ""}>${active ? "查验进行中…" : "查验警报"}</button>
      </div>
      <p class="hint">自动查验：${autoLine}（在 ZTF 每夜观测末段、大规模上报前处理当天的警报流，结果同样回传本页；若已有查验在进行则跳过）。手动点击「查验警报」仍可随时启动，每次约需 2–4 分钟。可在待处理警报中更正候选标签，或把指定目标加入档案夹。</p>
    </section>`;
  const inboxHtml = `<section class="card" id="fink-inbox-card">
      <h3>待处理警报（${inbox.length}）</h3>
      <p class="hint">所有查验中尚未处理的未知候选都会保留在这里；新查验只会把新对象加入，已在警报库里的对象不会重复入箱。确认是假目标后，点击「标记为假目标并删除」；也可更正 ASTER 标签，或手动把指定目标加入档案夹。</p>
      ${inbox.length
        ? `<div class="fink-results fink-inbox-list">${inbox.map((a) => finkAlertCard(a, true)).join("")}</div>`
        : '<p class="empty">目前没有待处理的警报。</p>'}
    </section>`;
  const archiveHtml = `<section class="card" id="fink-archive-card">
      <div class="news-admin-head">
        <div>
          <h3>档案夹（${archive.length}）</h3>
          <p class="hint">自动核查命中的 TNS / VSX 已知目标会进入档案夹；也可在待处理警报或候选详情页手动把指定目标加入。勾选后可选择性删除。</p>
        </div>
        <div class="fink-archive-actions">
          <label class="fink-archive-all"><input type="checkbox" id="fink-archive-select-all" /> 全选</label>
          <button id="fink-archive-delete-selected" class="btn btn-danger btn-small" type="button" disabled>删除所选</button>
        </div>
      </div>
      ${archive.length
        ? `<div class="fink-archive-list">${archive.map(finkArchiveCard).join("")}</div>`
        : '<p class="empty">档案夹为空。</p>'}
    </section>`;
  const latestHtml = `<section class="card" id="fink-latest-card">
      <h3>${latest ? `最近一次查验（#${latest.id}${latest.trigger_kind === "auto" ? " · 自动" : ""}）` : "查验结果"}</h3>
      ${latest ? finkScanCard(latest, false, { open: true }) : '<p class="empty">还没有执行过 Fink 查验。点击上方「查验警报」开始。</p>'}
      ${latest && latest.status === "done" ? '<p class="hint">本轮回传的未知候选已并入上方「待处理警报」，命中的已知目标已自动归入「档案夹」。</p>' : ""}
    </section>`;
  const historyHtml = history.length ? `<details class="card fink-history-details" id="fink-history-card">
      <summary class="fink-history-summary" title="展开或收起历史查验记录">
        <div>
          <h3>历史记录（最近 ${history.length} 次）</h3>
          <p class="hint"><span class="fink-history-hint-closed">已收起，点击展开查看每次查验汇总与失败原因</span><span class="fink-history-hint-open">点击任一条查验可展开汇总或失败原因</span></p>
        </div>
        <span class="fink-scan-chevron" aria-hidden="true">▸</span>
      </summary>
      <div class="fink-history-list">
        ${history.map((s) => finkScanCard(s, false)).join("")}
      </div>
    </details>` : "";
  return { summary, inbox: inboxHtml, archive: archiveHtml, latest: latestHtml, history: historyHtml };
}

function updateFinkArchiveSelection(root) {
  const boxes = $$("[data-fink-archive-check]", root);
  const checked = $$("[data-fink-archive-check]:checked", root);
  const all = $("#fink-archive-select-all", root);
  if (all) {
    all.checked = boxes.length > 0 && checked.length === boxes.length;
    all.indeterminate = checked.length > 0 && checked.length < boxes.length;
    all.disabled = boxes.length === 0;
  }
  const del = $("#fink-archive-delete-selected", root);
  if (del) del.disabled = checked.length === 0;
}

async function deleteFinkArchive(ids, root) {
  const clean = (ids || []).map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0);
  if (!clean.length) return;
  if (!window.confirm(`确认从档案夹删除选中的 ${clean.length} 个目标？\n\n删除后不可恢复，但以后再次核查命中已知目标时仍可重新归档。`)) return;
  const res = await api("/api/fink/archive/delete", { method: "POST", body: { ids: clean } });
  if (!res.ok) {
    toast(res.data.message || "删除档案失败，请重试", "err");
    return;
  }
  toast(`已从档案夹删除 ${res.data.deleted || clean.length} 个目标`, "ok");
  await renderFinkVet(root, { silent: true });
}

function patchFinkVetSections(root, sections) {
  const wrapper = root.querySelector(".fink-vet-page");
  if (!wrapper) return false;
  const prev = (finkVetCache && finkVetCache.sections) || {};
  const order = Object.keys(FINK_SECTION_SELECTORS);
  for (const key of order) {
    const html = sections[key] || "";
    const cur = wrapper.querySelector(FINK_SECTION_SELECTORS[key]);
    if (prev[key] === html && (cur || !html)) continue;
    if (!html) {
      if (cur) cur.remove();
      continue;
    }
    const holder = document.createElement("template");
    holder.innerHTML = html.trim();
    const nextEl = holder.content.firstElementChild;
    if (cur) {
      const prevOpen = new Map();
      if (cur.tagName === "DETAILS") prevOpen.set("__root__", cur.open);
      cur.querySelectorAll("details.fink-scan-card[data-fink-scan-id]").forEach((d) => {
        prevOpen.set(d.dataset.finkScanId, d.open);
      });
      const checkedArchive = new Set(
        Array.from(cur.querySelectorAll("[data-fink-archive-check]:checked")).map((cb) => cb.value)
      );
      if (nextEl.tagName === "DETAILS" && prevOpen.has("__root__")) nextEl.open = prevOpen.get("__root__");
      nextEl.querySelectorAll("details.fink-scan-card[data-fink-scan-id]").forEach((d) => {
        if (prevOpen.has(d.dataset.finkScanId)) d.open = prevOpen.get(d.dataset.finkScanId);
      });
      nextEl.querySelectorAll("[data-fink-archive-check]").forEach((cb) => {
        if (checkedArchive.has(cb.value)) cb.checked = true;
      });
      cur.replaceWith(nextEl);
    } else {
      const idx = order.indexOf(key);
      let anchor = null;
      for (let i = idx + 1; i < order.length; i++) {
        anchor = wrapper.querySelector(FINK_SECTION_SELECTORS[order[i]]);
        if (anchor) break;
      }
      if (anchor) wrapper.insertBefore(nextEl, anchor);
      else wrapper.appendChild(nextEl);
    }
  }
  return true;
}

function bindFinkVetButtons(root) {
  $$(".fink-false-btn", root).forEach((btn) => {
    if (btn.dataset.finkBound === "1") return;
    btn.dataset.finkBound = "1";
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.falsePositive);
      const oid = btn.dataset.objectId || `#${id}`;
      if (!window.confirm(`确认把 ${oid} 标记为假目标并删除？\n\n删除后该警报不会再显示在待处理警报中。`)) return;
      stopFinkPolling();
      btn.disabled = true;
      btn.textContent = "删除中…";
      const res = await api(`/api/fink/alerts/${id}/false-positive`, { method: "POST", body: {} });
      if (!res.ok) {
        toast(res.data.message || "标记失败，请重试", "err");
        btn.disabled = false;
        btn.textContent = "标记为假目标并删除";
        if (finkVetCache && finkVetCache.active) scheduleFinkPolling();
        return;
      }
      toast(`已将 ${oid} 标记为假目标并删除`, "ok");
      await renderFinkVet(root, { silent: true });
    });
  });

  $$("[data-fink-label-save]", root).forEach((btn) => {
    if (btn.dataset.finkBound === "1") return;
    btn.dataset.finkBound = "1";
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.finkLabelSave);
      const select = root.querySelector(`[data-fink-label-select="${id}"]`);
      const pred = select ? select.value : "";
      if (!id || !pred) return;
      btn.disabled = true;
      const res = await api(`/api/fink/alerts/${id}/label`, { method: "POST", body: { pred } });
      if (!res.ok) {
        toast(res.data.message || "更正标签失败，请重试", "err");
        btn.disabled = false;
        return;
      }
      toast(res.data.message || `已更正标签为 ${finkPredShort(pred)}`, "ok");
      await renderFinkVet(root, { silent: true });
    });
  });

  $$("[data-fink-archive]", root).forEach((btn) => {
    if (btn.dataset.finkBound === "1") return;
    btn.dataset.finkBound = "1";
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.finkArchive);
      const oid = btn.dataset.objectId || `#${id}`;
      if (!id) return;
      btn.disabled = true;
      btn.textContent = "加入中…";
      const res = await api("/api/fink/archive", { method: "POST", body: { alert_id: id } });
      if (!res.ok) {
        toast(res.data.message || "加入档案夹失败，请重试", "err");
        btn.disabled = false;
        btn.textContent = "加入档案夹";
        return;
      }
      toast(res.data.already ? `${oid} 已在档案夹中` : `已将 ${oid} 加入档案夹`, "ok");
      await renderFinkVet(root, { silent: true });
    });
  });

  const selectAll = $("#fink-archive-select-all", root);
  if (selectAll && selectAll.dataset.finkBound !== "1") {
    selectAll.dataset.finkBound = "1";
    selectAll.addEventListener("change", () => {
      $$("[data-fink-archive-check]", root).forEach((cb) => { cb.checked = selectAll.checked; });
      updateFinkArchiveSelection(root);
    });
  }
  const deleteSelected = $("#fink-archive-delete-selected", root);
  if (deleteSelected && deleteSelected.dataset.finkBound !== "1") {
    deleteSelected.dataset.finkBound = "1";
    deleteSelected.addEventListener("click", async () => {
      const ids = $$("[data-fink-archive-check]:checked", root).map((cb) => cb.value);
      deleteSelected.disabled = true;
      await deleteFinkArchive(ids, root);
      updateFinkArchiveSelection(root);
    });
  }

  if (root.dataset.finkArchiveDelegated !== "1") {
    root.dataset.finkArchiveDelegated = "1";
    root.addEventListener("change", (ev) => {
      const t = ev.target;
      if (t && t.matches && t.matches("[data-fink-archive-check]")) updateFinkArchiveSelection(root);
    });
    root.addEventListener("click", async (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest("[data-fink-archive-delete]") : null;
      if (!btn) return;
      btn.disabled = true;
      await deleteFinkArchive([btn.dataset.finkArchiveDelete], root);
    });
  }

  const checkBtn = $("#fink-check", root);
  if (checkBtn && checkBtn.dataset.finkBound !== "1") {
    checkBtn.dataset.finkBound = "1";
    checkBtn.addEventListener("click", async () => {
      checkBtn.disabled = true;
      checkBtn.textContent = "正在启动…";
      const res = await api("/api/fink/check", { method: "POST" });
      if (!res.ok) {
        toast(res.data.message || "启动 Fink 查验失败", "err");
        checkBtn.disabled = false;
        checkBtn.textContent = "查验警报";
        return;
      }
      toast(res.data.message || "已启动 Fink 查验", "ok");
      await renderFinkVet(root, { silent: true });
    });
  }
}

async function renderFinkVet(root, opts = {}) {
  const silent = !!opts.silent && !!finkVetCache && !!root.querySelector(".fink-vet-page");
  const seq = ++finkRenderSeq;
  stopFinkPolling();
  const r = await api("/api/fink/scans");
  if (seq !== finkRenderSeq || state.view !== "fink") return;
  if (!r.ok) {
    if (!silent) {
      finkVetCache = null;
      root.innerHTML = `<section class="card"><p class="hint err">${esc(r.data.message || "读取 Fink 查验记录失败")}</p></section>`;
    } else if (finkVetCache && finkVetCache.active) {
      scheduleFinkPolling();
    }
    return;
  }
  const scans = r.data.scans || [];
  const inbox = Array.isArray(r.data.inbox) ? r.data.inbox : [];
  const archive = Array.isArray(r.data.archive) ? r.data.archive : [];
  const auto = r.data.auto || null;
  const latest = scans[0] || null;
  const active = scans.some((s) => ["queued", "processing"].includes(s.status));
  const history = scans.slice(1, 11);
  const key = JSON.stringify({ scans, inbox, archive, auto });
  if (silent && finkVetCache && finkVetCache.key === key) {
    finkVetCache.active = active;
    if (active) scheduleFinkPolling();
    return;
  }
  const sections = finkVetSectionsHtml({ inbox, archive, latest, active, history, auto });
  const patched = silent ? patchFinkVetSections(root, sections) : false;
  if (!patched) {
    root.innerHTML = `<div class="fink-vet-page">${sections.summary}${sections.inbox}${sections.archive}${sections.latest}${sections.history}</div>`;
  }
  finkVetCache = { key, sections, active };
  bindFinkVetButtons(root);
  updateFinkArchiveSelection(root);
  if (active) scheduleFinkPolling();
}

/* ---------- Fink 候选详情页（/psn-<objectId>） ---------- */

let candidatePollTimer = null;
let candNavScrollHandler = null;

function stopCandidateNavSpy() {
  if (candNavScrollHandler) {
    window.removeEventListener("scroll", candNavScrollHandler);
    candNavScrollHandler = null;
  }
}

function finkSlugJs(objectId) {
  return String(objectId || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

function parseCandidatePath(pathname = location.pathname) {
  const m = String(pathname || "").match(/^\/psn-([A-Za-z0-9][A-Za-z0-9_-]*)\/?$/);
  if (!m) return null;
  let slug = m[1].toLowerCase();
  try { slug = decodeURIComponent(slug).toLowerCase(); } catch {}
  const params = new URLSearchParams(location.search || "");
  const aid = Number(params.get("alert") || params.get("alert_id") || 0);
  return { slug, alertId: Number.isFinite(aid) && aid > 0 ? Math.floor(aid) : 0 };
}

function stopCandidatePolling() {
  if (candidatePollTimer) {
    clearTimeout(candidatePollTimer);
    candidatePollTimer = null;
  }
}

function navigateCandidate(objectId, alertId) {
  const slug = finkSlugJs(objectId);
  if (!slug) return;
  const aid = Number(alertId) > 0 ? Math.floor(Number(alertId)) : 0;
  const url = `/psn-${slug}${aid ? `?alert=${aid}` : ""}`;
  if ((location.pathname + location.search) !== url) history.pushState({ candidate: true }, "", url);
  state.candidate = { slug, alertId: aid };
  state.view = "finkCandidate";
  renderCandidateView();
}

async function renderCandidateView() {
  stopChatPolling();
  stopVerifyPolling();
  stopFinkPolling();
  stopCandidatePolling();
  $$("#main-nav button").forEach((b) => {
    const on = b.dataset.view === "fink";
    b.classList.toggle("active", on);
    if (on) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  const root = $("#view-root");
  root.innerHTML = '<div class="loading">加载候选详情中…</div>';
  try {
    await renderFinkCandidate(root);
  } catch (err) {
    console.error(err);
    root.innerHTML = '<div class="empty">加载失败，请刷新重试。</div>';
  }
}

function scheduleCandidatePolling(slug, alertId, gaiaPendingInit = false, sdssPendingInit = false, simbadPendingInit = false, alercePendingInit = false) {
  stopCandidatePolling();
  const started = Date.now();
  const maxMs = 5 * 60 * 1000;
  const path = `/api/fink/candidates/${encodeURIComponent(slug)}${alertId ? `?alert=${alertId}` : ""}`;
  // Only toast for checks that were pending when polling started.
  let gaiaNotified = !gaiaPendingInit;
  let sdssNotified = !sdssPendingInit;
  let simbadNotified = !simbadPendingInit;
  let alerceNotified = !alercePendingInit;
  const tick = async () => {
    const cur = state.candidate;
    if (state.view !== "finkCandidate" || !cur || cur.slug !== slug) return;
    const r = await api(path);
    if (state.view !== "finkCandidate" || !state.candidate || state.candidate.slug !== slug) return;
    const cand = r.ok && r.data && r.data.candidate ? r.data.candidate : {};
    const gc = cand.gaia_check && typeof cand.gaia_check === "object" ? cand.gaia_check : {};
    const sc = cand.sdss_check && typeof cand.sdss_check === "object" ? cand.sdss_check : {};
    const sb = cand.simbad_check && typeof cand.simbad_check === "object" ? cand.simbad_check : {};
    const ac = cand.alerce_check && typeof cand.alerce_check === "object" ? cand.alerce_check : {};
    const gStatus = gc.manual_status || "";
    const sStatus = sc.manual_status || "";
    const bStatus = sb.manual_status || "";
    const aStatus = ac.manual_status || "";
    const gPending = gStatus === "pending";
    const sPending = sStatus === "pending";
    const bPending = bStatus === "pending";
    const aPending = aStatus === "pending";
    if (r.ok && (gPending || sPending || bPending || aPending) && Date.now() - started < maxMs) {
      candidatePollTimer = setTimeout(tick, 4000);
      return;
    }
    const timedOut = Date.now() - started >= maxMs;
    if (!gaiaNotified) {
      if (gStatus === "done") { toast("VSX 变星手动查询完成", "ok"); gaiaNotified = true; }
      else if (gStatus === "failed") { toast(gc.manual_error || "VSX 变星手动查询失败", "err"); gaiaNotified = true; }
      else if (gPending && timedOut) { toast("VSX 变星查询较慢，请稍后刷新页面查看结果", "err"); gaiaNotified = true; }
    }
    if (!sdssNotified) {
      if (sStatus === "done") { toast("多星表宿主星系查询完成", "ok"); sdssNotified = true; }
      else if (sStatus === "failed") { toast(sc.manual_error || "多星表宿主星系查询失败", "err"); sdssNotified = true; }
      else if (sPending && timedOut) { toast("星系星表查询较慢，请稍后刷新页面查看结果", "err"); sdssNotified = true; }
    }
    if (!simbadNotified) {
      if (bStatus === "done") { toast("SIMBAD 查询完成", "ok"); simbadNotified = true; }
      else if (bStatus === "failed") { toast(sb.manual_error || "SIMBAD 查询失败", "err"); simbadNotified = true; }
      else if (bPending && timedOut) { toast("SIMBAD 查询较慢，请稍后刷新页面查看结果", "err"); simbadNotified = true; }
    }
    if (!alerceNotified) {
      if (aStatus === "done") { toast("ALeRCE 查询完成", "ok"); alerceNotified = true; }
      else if (aStatus === "failed") { toast(ac.manual_error || "ALeRCE 查询失败", "err"); alerceNotified = true; }
      else if (aPending && timedOut) { toast("ALeRCE 查询较慢，请稍后刷新页面查看结果", "err"); alerceNotified = true; }
    }
    const root = $("#view-root");
    if (root && state.view === "finkCandidate") await renderFinkCandidate(root);
  };
  candidatePollTimer = setTimeout(tick, 4000);
}

function candVal(v) {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return v ? "是" : "否";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return "—";
    if (Number.isInteger(v)) return String(v);
    return String(Math.round(v * 10000) / 10000);
  }
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function candCoordText(ra, dec) {
  const rn = Number(ra), dn = Number(dec);
  if (!Number.isFinite(rn) || !Number.isFinite(dn)) return "";
  const raH = ((((rn % 360) + 360) % 360) / 15);
  const h = Math.floor(raH);
  const m = Math.floor((raH - h) * 60);
  const s = (((raH - h) * 60) - m) * 60;
  const ad = Math.abs(dn);
  const dd = Math.floor(ad);
  const dm = Math.floor((ad - dd) * 60);
  const ds = (((ad - dd) * 60) - dm) * 60;
  return `赤经 ${String(h).padStart(2, "0")}h ${String(m).padStart(2, "0")}m ${s.toFixed(2)}s · 赤纬 ${dn < 0 ? "-" : "+"}${String(dd).padStart(2, "0")}° ${String(dm).padStart(2, "0")}′ ${ds.toFixed(1)}″（ICRS）`;
}

function candJdUtc(jd) {
  const n = Number(jd);
  if (!Number.isFinite(n)) return "";
  const d = new Date((n - 2440587.5) * 86400000);
  if (isNaN(d.getTime())) return "";
  return d.toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

function candMjdUtc(mjd) {
  const n = Number(mjd);
  if (!Number.isFinite(n)) return "";
  return candJdUtc(n + 2400000.5);
}


const ALERCE_LC_BAND_COLORS = {
  g: "#4fd16a",
  r: "#ff6b6b",
  i: "#ffb454",
  other: "#9fb3d1",
};

function alerceLcNum(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function alerceLcBandFromFid(fid) {
  const n = Number(fid);
  if (n === 1) return "g";
  if (n === 2) return "r";
  if (n === 3) return "i";
  return "other";
}

function alerceLcBandLabel(p) {
  return p.band === "other"
    ? (p.fid !== null && p.fid !== undefined ? `filter ${p.fid}` : "未知滤光片")
    : p.band;
}

function alerceLcBandColor(band) {
  return ALERCE_LC_BAND_COLORS[band] || ALERCE_LC_BAND_COLORS.other;
}

function alerceLcPoints(ztf, opts = {}) {
  const mode = opts.mode === "corr" ? "corr" : "mag";
  const showFp = opts.showFp !== false;
  const showNdet = opts.showNdet !== false;
  const bands = opts.bands && typeof opts.bands === "object" ? opts.bands : {};
  const bandOk = (band) => band === "other" || bands[band] !== false;
  const det = [];
  const fps = [];
  const ndets = [];

  for (const d of Array.isArray(ztf && ztf.detections) ? ztf.detections : []) {
    const mjd = alerceLcNum(d.mjd);
    if (mjd === null) continue;
    let mag = mode === "corr" ? alerceLcNum(d.magpsf_corr) : alerceLcNum(d.magpsf);
    let err = mode === "corr" ? alerceLcNum(d.sigmapsf_corr) : alerceLcNum(d.sigmapsf);
    if (mag === null) {
      mag = alerceLcNum(d.magpsf);
      err = alerceLcNum(d.sigmapsf);
    }
    if (mag === null || mag < 0 || mag > 35) continue;
    if (err !== null && (err <= 0 || err > 10)) err = null;
    const fid = alerceLcNum(d.fid);
    const band = alerceLcBandFromFid(fid);
    if (!bandOk(band)) continue;
    det.push({
      kind: "det",
      mjd,
      mag,
      err,
      fid,
      band,
      dubious: !!d.dubious,
      candid: d.candid || "",
    });
  }

  if (showFp) {
    for (const p of Array.isArray(ztf && ztf.forced_photometry) ? ztf.forced_photometry : []) {
      const mjd = alerceLcNum(p.mjd);
      if (mjd === null) continue;
      let mag = mode === "corr" ? alerceLcNum(p.mag_corr) : alerceLcNum(p.mag);
      let err = null;
      if (mode === "corr") {
        const ec = alerceLcNum(p.e_mag_corr);
        const ex = alerceLcNum(p.e_mag_corr_ext);
        err = ec !== null && ec > 0 && ec <= 10 ? ec : (ex !== null && ex > 0 && ex <= 10 ? ex : null);
      } else {
        const em = alerceLcNum(p.e_mag);
        err = em !== null && em > 0 && em <= 10 ? em : null;
      }
      if (mag === null) {
        mag = mode === "corr" ? alerceLcNum(p.mag) : alerceLcNum(p.mag_corr);
      }
      if (mag === null || mag < 0 || mag > 35) continue;
      const fid = alerceLcNum(p.fid);
      const band = alerceLcBandFromFid(fid);
      if (!bandOk(band)) continue;
      fps.push({
        kind: "fp",
        mjd,
        mag,
        err,
        fid,
        band,
        dubious: !!p.dubious,
        candid: p.candid || "",
      });
    }
  }

  if (showNdet) {
    for (const n of Array.isArray(ztf && ztf.non_detections) ? ztf.non_detections : []) {
      const mjd = alerceLcNum(n.mjd);
      const lim = alerceLcNum(n.diffmaglim);
      if (mjd === null || lim === null || lim < 5 || lim > 35) continue;
      const fid = alerceLcNum(n.fid);
      const band = alerceLcBandFromFid(fid);
      if (!bandOk(band)) continue;
      ndets.push({
        kind: "ndet",
        mjd,
        mag: lim,
        err: null,
        fid,
        band,
        dubious: false,
        candid: "",
      });
    }
  }

  const byMjd = (a, b) => a.mjd - b.mjd;
  det.sort(byMjd);
  fps.sort(byMjd);
  ndets.sort(byMjd);
  return { mode, det, fp: fps, ndet: ndets };
}

function alerceLcNiceTicks(min, max, target = 6) {
  const span = max - min;
  if (!(span > 0)) return { ticks: [min], step: 1 };
  const raw = span / Math.max(1, target);
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / pow;
  let step;
  if (norm <= 1) step = 1 * pow;
  else if (norm <= 2) step = 2 * pow;
  else if (norm <= 2.5) step = 2.5 * pow;
  else if (norm <= 5) step = 5 * pow;
  else step = 10 * pow;
  const start = Math.ceil(min / step) * step;
  const ticks = [];
  for (let v = start; v <= max + step * 1e-6; v += step) ticks.push(v);
  return { ticks, step };
}

function alerceLcTip(p, mode) {
  const band = alerceLcBandLabel(p);
  const time = candMjdUtc(p.mjd) || "—";
  const mjd = fmtNum(p.mjd, 5);
  if (p.kind === "ndet") {
    return `ZTF ${band} 未探测上限\n${time}\nMJD ${mjd}\nlimit ${fmtNum(p.mag, 2)} mag`;
  }
  const errText = p.err !== null && p.err !== undefined ? ` ± ${fmtNum(p.err, 3)}` : "";
  const kindText = p.kind === "fp" ? "强制测光" : "探测";
  const corrText = mode === "corr" ? "（校正星等）" : "（观测星等）";
  return `ZTF ${band} ${kindText}${corrText}\n${time}\nMJD ${mjd}\nmag ${fmtNum(p.mag, 3)}${errText}${p.dubious ? "\ndubious" : ""}`;
}

function alerceLcSvg(ztf, state = {}) {
  const pts = alerceLcPoints(ztf, state);
  const all = [...pts.det, ...pts.fp, ...pts.ndet];
  if (!all.length) {
    return '<div class="alerce-lc-empty">当前波段 / 图层筛选下没有可绘制的光变点。</div>';
  }
  const W = 860, H = 350;
  const L = 58, R = 18, T = 20, B = 48;
  const plotW = W - L - R;
  const plotH = H - T - B;

  let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
  for (const p of all) {
    xmin = Math.min(xmin, p.mjd);
    xmax = Math.max(xmax, p.mjd);
    ymin = Math.min(ymin, p.mag);
    ymax = Math.max(ymax, p.mag);
  }
  const xSpan = xmax - xmin;
  const xPad = xSpan > 0 ? Math.max(0.5, xSpan * 0.04) : 3;
  xmin -= xPad;
  xmax += xPad;
  const ySpan = ymax - ymin;
  const yPad = Math.max(0.25, (ySpan > 0 ? ySpan : 1) * 0.12);
  ymin -= yPad;
  ymax += yPad;
  if (ymax - ymin < 1) {
    const mid = (ymin + ymax) / 2;
    ymin = mid - 0.5;
    ymax = mid + 0.5;
  }

  const sx = (mjd) => L + ((mjd - xmin) / (xmax - xmin)) * plotW;
  // 星等轴反向：数值越小（越亮）越靠上
  const sy = (mag) => T + ((mag - ymin) / (ymax - ymin)) * plotH;
  const xAxis = alerceLcNiceTicks(xmin, xmax, 6);
  const yAxis = alerceLcNiceTicks(ymin, ymax, 6);
  const xFmt = (v) => xAxis.step >= 1 ? v.toFixed(0) : v.toFixed(1);
  const yFmt = (v) => yAxis.step >= 0.1 ? v.toFixed(1) : v.toFixed(2);

  let grid = "";
  for (const t of xAxis.ticks) {
    if (t < xmin || t > xmax) continue;
    const x = sx(t);
    grid += `<line x1="${x.toFixed(2)}" y1="${T}" x2="${x.toFixed(2)}" y2="${T + plotH}" stroke="rgba(160,190,255,.10)" stroke-width="1"/>`;
    grid += `<text x="${x.toFixed(2)}" y="${T + plotH + 19}" text-anchor="middle" class="alerce-lc-tick">${xFmt(t)}</text>`;
  }
  for (const t of yAxis.ticks) {
    if (t < ymin || t > ymax) continue;
    const y = sy(t);
    grid += `<line x1="${L}" y1="${y.toFixed(2)}" x2="${L + plotW}" y2="${y.toFixed(2)}" stroke="rgba(160,190,255,.10)" stroke-width="1"/>`;
    grid += `<text x="${L - 8}" y="${(y + 4).toFixed(2)}" text-anchor="end" class="alerce-lc-tick">${yFmt(t)}</text>`;
  }

  const markGroup = (p) => {
    const x = sx(p.mjd), y = sy(p.mag);
    const color = alerceLcBandColor(p.band);
    const tip = alerceLcTip(p, pts.mode);
    const tipAttr = esc(tip).replace(/\n/g, "&#10;");
    let shape = "";
    if (p.kind === "ndet") {
      shape = `<path d="M ${(x - 4.6).toFixed(2)} ${(y - 4.2).toFixed(2)} L ${(x + 4.6).toFixed(2)} ${(y - 4.2).toFixed(2)} L ${x.toFixed(2)} ${(y + 4.4).toFixed(2)} Z" fill="${color}" opacity=".62"/>`;
    } else {
      let errBar = "";
      if (p.err !== null && p.err !== undefined && p.err > 0 && p.err <= 1.0) {
        const y1 = sy(p.mag - p.err), y2 = sy(p.mag + p.err);
        errBar = `<line x1="${x.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x.toFixed(2)}" y2="${y2.toFixed(2)}" stroke="${color}" stroke-width="1.2" opacity=".62"/>`;
        if (p.kind === "det") {
          errBar += `<line x1="${(x - 2.5).toFixed(2)}" y1="${y1.toFixed(2)}" x2="${(x + 2.5).toFixed(2)}" y2="${y1.toFixed(2)}" stroke="${color}" stroke-width="1.2" opacity=".62"/>`;
          errBar += `<line x1="${(x - 2.5).toFixed(2)}" y1="${y2.toFixed(2)}" x2="${(x + 2.5).toFixed(2)}" y2="${y2.toFixed(2)}" stroke="${color}" stroke-width="1.2" opacity=".62"/>`;
        }
      }
      if (p.kind === "fp") {
        shape = `${errBar}<circle cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="3.2" fill="${color}" fill-opacity=".55" stroke="${color}" stroke-width="1.2"${p.dubious ? ' stroke-dasharray="2 2"' : ""}/>`;
      } else {
        shape = `${errBar}<circle cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="4.1" fill="${color}" stroke="#0a1020" stroke-width="1.1"${p.dubious ? ' opacity=".7"' : ""}/>`;
      }
    }
    return `<g class="alerce-lc-mark alerce-lc-${p.kind}" data-tip="${tipAttr}" tabindex="0"><title>${esc(tip)}</title>${shape}</g>`;
  };

  let marks = "";
  for (const p of pts.ndet) marks += markGroup(p);
  for (const p of pts.fp) marks += markGroup(p);
  for (const p of pts.det) marks += markGroup(p);

  const countText = `绘制：探测 ${pts.det.length} · 强制测光 ${pts.fp.length} · 未探测上限 ${pts.ndet.length}`;
  return `<div class="alerce-lc-chart-note">${esc(countText)}</div>
    <svg class="alerce-lc-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="ALeRCE ZTF 历史光变曲线">
      <defs><clipPath id="alerce-lc-clip"><rect x="${L}" y="${T}" width="${plotW}" height="${plotH}"/></clipPath></defs>
      <g class="alerce-lc-grid">${grid}</g>
      <line x1="${L}" y1="${T + plotH}" x2="${L + plotW}" y2="${T + plotH}" stroke="rgba(160,190,255,.28)" stroke-width="1"/>
      <line x1="${L}" y1="${T}" x2="${L}" y2="${T + plotH}" stroke="rgba(160,190,255,.28)" stroke-width="1"/>
      <text x="${L + plotW / 2}" y="${H - 8}" text-anchor="middle" class="alerce-lc-axis-label">MJD</text>
      <text x="16" y="${T + plotH / 2}" text-anchor="middle" transform="rotate(-90 16 ${T + plotH / 2})" class="alerce-lc-axis-label">视星等（越亮越靠上）</text>
      <g clip-path="url(#alerce-lc-clip)">${marks}</g>
    </svg>`;
}

function alerceLightcurveShell(ztf) {
  const detN = Array.isArray(ztf && ztf.detections) ? ztf.detections.length : 0;
  const ndetN = Array.isArray(ztf && ztf.non_detections) ? ztf.non_detections.length : 0;
  const fpN = Array.isArray(ztf && ztf.forced_photometry) ? ztf.forced_photometry.length : 0;
  if (!detN && !ndetN && !fpN) return "";
  return `<div class="alerce-lc-panel" data-alerce-lc>
    <div class="alerce-lc-head">
      <div>
        <h4 class="cand-subhead">ALeRCE ZTF 历史光变图</h4>
        <p class="hint">按 ALeRCE 返回数据绘制，已保存 ${detN} 条探测 / ${ndetN} 条未探测 / ${fpN} 条强制测光；g / r / i 波段分色，纵轴为反向星等轴（越亮越靠上），横轴为 MJD。</p>
      </div>
      <div class="alerce-lc-legend" aria-label="图例">
        <span><i class="alerce-lc-symbol alerce-lc-symbol-det"></i>探测</span>
        <span><i class="alerce-lc-symbol alerce-lc-symbol-ndet"></i>未探测上限</span>
        <span><i class="alerce-lc-symbol alerce-lc-symbol-fp"></i>强制测光</span>
      </div>
    </div>
    <div class="alerce-lc-toolbar">
      <div class="alerce-lc-seg" role="group" aria-label="星等类型">
        <button type="button" data-alerce-lc-mode="mag">观测星等</button>
        <button type="button" data-alerce-lc-mode="corr" class="is-active">校正星等</button>
      </div>
      <div class="alerce-lc-bands" role="group" aria-label="波段">
        <label class="alerce-lc-check"><input type="checkbox" data-alerce-lc-band="g" checked><i class="alerce-lc-band" style="background:${ALERCE_LC_BAND_COLORS.g}"></i>g</label>
        <label class="alerce-lc-check"><input type="checkbox" data-alerce-lc-band="r" checked><i class="alerce-lc-band" style="background:${ALERCE_LC_BAND_COLORS.r}"></i>r</label>
        <label class="alerce-lc-check"><input type="checkbox" data-alerce-lc-band="i" checked><i class="alerce-lc-band" style="background:${ALERCE_LC_BAND_COLORS.i}"></i>i</label>
      </div>
      <span class="alerce-lc-sep" aria-hidden="true"></span>
      <label class="alerce-lc-check"><input type="checkbox" data-alerce-lc-layer="fp" checked> 强制测光</label>
      <label class="alerce-lc-check"><input type="checkbox" data-alerce-lc-layer="ndet" checked> 未探测上限</label>
    </div>
    <div class="alerce-lc-scroll-hint">左右滑动图表可查看完整时间范围</div>
    <div class="alerce-lc-chart"></div>
    <div class="alerce-lc-tooltip" hidden></div>
  </div>`;
}

function bindAlerceLightcurve(root, ztf) {
  const panel = root.querySelector("[data-alerce-lc]");
  if (!panel) return;
  const chart = panel.querySelector(".alerce-lc-chart");
  const tipEl = panel.querySelector(".alerce-lc-tooltip");
  if (!chart) return;
  const state = { mode: "corr", showFp: true, showNdet: true, bands: { g: true, r: true, i: true } };
  const draw = () => { chart.innerHTML = alerceLcSvg(ztf, state); };

  panel.querySelectorAll("[data-alerce-lc-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.mode = btn.dataset.alerceLcMode === "corr" ? "corr" : "mag";
      panel.querySelectorAll("[data-alerce-lc-mode]").forEach((b) => b.classList.toggle("is-active", b === btn));
      draw();
    });
  });
  panel.querySelectorAll("[data-alerce-lc-layer]").forEach((cb) => {
    cb.addEventListener("change", () => {
      if (cb.dataset.alerceLcLayer === "fp") state.showFp = cb.checked;
      if (cb.dataset.alerceLcLayer === "ndet") state.showNdet = cb.checked;
      draw();
    });
  });
  panel.querySelectorAll("[data-alerce-lc-band]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const band = cb.dataset.alerceLcBand;
      if (band === "g" || band === "r" || band === "i") state.bands[band] = cb.checked;
      draw();
    });
  });

  const hideTip = () => { if (tipEl) tipEl.hidden = true; };
  const showTip = (ev) => {
    if (!tipEl) return;
    const mark = ev.target && ev.target.closest ? ev.target.closest(".alerce-lc-mark") : null;
    if (!mark) { hideTip(); return; }
    const text = mark.getAttribute("data-tip") || "";
    if (!text) { hideTip(); return; }
    tipEl.textContent = text;
    tipEl.hidden = false;
    const rect = panel.getBoundingClientRect();
    let left = ev.clientX - rect.left + 14;
    let top = ev.clientY - rect.top + 14;
    const tw = tipEl.offsetWidth || 220;
    const th = tipEl.offsetHeight || 96;
    if (left + tw > rect.width - 8) left = Math.max(8, ev.clientX - rect.left - tw - 14);
    if (top + th > rect.height - 8) top = Math.max(8, ev.clientY - rect.top - th - 14);
    tipEl.style.left = `${left}px`;
    tipEl.style.top = `${top}px`;
  };
  chart.addEventListener("pointermove", showTip);
  chart.addEventListener("pointerover", showTip);
  chart.addEventListener("pointerleave", hideTip);
  chart.addEventListener("focusin", (ev) => {
    const mark = ev.target && ev.target.closest ? ev.target.closest(".alerce-lc-mark") : null;
    if (!mark || !tipEl) return;
    tipEl.textContent = mark.getAttribute("data-tip") || "";
    tipEl.hidden = false;
    tipEl.style.left = "12px";
    tipEl.style.top = "12px";
  });
  chart.addEventListener("focusout", hideTip);

  draw();
}

function candKvRows(rows) {
  const list = (rows || []).filter(Boolean);
  if (!list.length) return '<p class="hint">暂无数据。</p>';
  return `<div class="cand-kv-grid">${list.map(([label, value]) => `<div class="cand-kv"><span class="cand-kv-label">${esc(label)}</span><div class="cand-kv-value">${value}</div></div>`).join("")}</div>`;
}

function candProbGrid(p) {
  p = p && typeof p === "object" ? p : {};
  return `<div class="fink-prob-grid">
    <div class="fink-prob"><span>bogus</span><strong>${fmtNum(p.bogus, 3)}</strong></div>
    <div class="fink-prob"><span>SN</span><strong>${fmtNum(p.SN, 3)}</strong></div>
    <div class="fink-prob"><span>variable</span><strong>${fmtNum(p.variable, 3)}</strong></div>
    <div class="fink-prob"><span>TDE</span><strong>${fmtNum(p.TDE, 3)}</strong></div>
  </div>`;
}

const FINK_CAND_FIELD_LABELS = {
  rb: "RB 分数", drb: "DRB 分数", rbversion: "RB 版本", drbversion: "DRB 版本",
  fid: "滤光片 ID（1=g / 2=r / 3=i）", field: "ZTF 场号", rcid: "RCID", pid: "PID",
  programid: "巡天项目 ID", programpi: "项目 PI", ndethist: "历史探测次数",
  ncovhist: "历史覆盖次数", distpsnr1: "距 PS1 最近源 1 (″)", distpsnr2: "距 PS1 最近源 2 (″)",
  distpsnr3: "距 PS1 最近源 3 (″)", sgscore1: "PS1 星系评分 1", sgscore2: "PS1 星系评分 2",
  sgscore3: "PS1 星系评分 3", sgmag1: "PS1 g 星等 1", sgmag2: "PS1 g 星等 2",
  sgmag3: "PS1 g 星等 3", srmag1: "PS1 r 星等 1", srmag2: "PS1 r 星等 2",
  srmag3: "PS1 r 星等 3", simag1: "PS1 i 星等 1", simag2: "PS1 i 星等 2",
  simag3: "PS1 i 星等 3", szmag1: "PS1 z 星等 1", szmag2: "PS1 z 星等 2",
  szmag3: "PS1 z 星等 3", chipsf: "chipsf", chinr: "chinr", sharpnr: "sharpnr",
  sky: "天光背景", classtar: "星/星系分类评分", fwhm: "FWHM（像素）", elong: "伸长率",
  aimage: "半长轴（像素）", bimage: "半短轴（像素）", aimagerat: "半长轴比",
  bimagerat: "半短轴比", nneg: "负像像素数", nbad: "坏像素数", nmatches: "交叉匹配数",
  nmtchps: "PS1 匹配数", seeratio: "seeratio", diffmaglim: "差分极限星等",
  magap: "孔径星等", sigmagap: "孔径星等误差", magapbig: "大孔径星等",
  sigmagapbig: "大孔径星等误差", magdiff: "差分星等", magfromlim: "距极限星等",
  isdiffpos: "差分极性", ranr: "最近参考源 RA (deg)", decnr: "最近参考源 Dec (deg)",
  magnr: "参考源星等", sigmagnr: "参考源星等误差", neargaia: "最近 Gaia 源角距 (″)",
  neargaiabright: "最近亮 Gaia 源角距 (″)", maggaia: "最近 Gaia 源 G 星等",
  maggaiabright: "最近亮 Gaia 源 G 星等", ssdistnr: "距太阳系天体 (″)",
  ssmagnr: "太阳系天体星等", ssnamenr: "太阳系天体名称", jdstarthist: "历史起始 JD",
  jdendhist: "历史结束 JD", jdstartref: "参考起始 JD", jdendref: "参考结束 JD",
  nframesref: "参考帧数", exptime: "曝光时间 (s)", tooflag: "TOO 标记",
  objectidps1: "PS1 对象 ID 1", objectidps2: "PS1 对象 ID 2", objectidps3: "PS1 对象 ID 3",
  xpos: "CCD x 位置", ypos: "CCD y 位置", zpmed: "零点中位数",
  zpclrcov: "零点颜色覆盖", clrcoeff: "颜色系数", clrcounc: "颜色系数不确定度",
  magzpsci: "零点星等", magzpscirms: "零点 RMS", magzpsciunc: "零点不确定度",
  mindtoedge: "距边缘最小距离（像素）", dsdiff: "dsdiff", dsnrms: "dsnrms",
  scorr: "scorr", sumrat: "sumrat",
};

function candTnsMatchesHtml(matches) {
  const list = Array.isArray(matches) ? matches : [];
  if (!list.length) return '<p class="hint">半径与内部名检索范围内没有匹配到 TNS 对象。</p>';
  const rows = list.map((m) => {
    const objType = [m.prefix, m.object_type].filter(Boolean).join(" · ");
    const matchedBy = Array.isArray(m.matched_by)
      ? m.matched_by.map((x) => (x === "coordinate" ? "坐标" : x === "internal_name" ? "内部名" : x)).join("、")
      : "";
    const mag = m.discoverymag !== null && m.discoverymag !== undefined
      ? `${fmtNum(m.discoverymag, 2)}${m.discmagfilter ? " " + m.discmagfilter : ""}`
      : "—";
    const rs = m.redshift !== null && m.redshift !== undefined && m.redshift !== "" ? String(m.redshift) : "—";
    return `<tr>
      <td><strong>${esc(m.objname || "—")}</strong> ${m.in_radius ? '<span class="badge badge-high">半径内</span>' : ""}${m.error ? `<div class="hint err">${esc(m.error)}</div>` : ""}</td>
      <td>${esc(objType || "—")}</td>
      <td class="mono">${fmtNum(m.separation_arcsec, 2)}″</td>
      <td>${esc(rs)}</td>
      <td>${esc(m.discoverydate || "—")}</td>
      <td>${esc(mag)}</td>
      <td class="mono cand-internal-names">${esc(m.internal_names || "—")}</td>
      <td>${esc(matchedBy || "—")}</td>
    </tr>`;
  }).join("");
  return `<div class="cand-table-wrap"><table class="cand-table">
    <thead><tr><th>TNS 名称</th><th>前缀 / 类型</th><th>角距</th><th>红移</th><th>发现日期</th><th>发现星等</th><th>内部名</th><th>匹配方式</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function candGaiaMatchesHtml(matches) {
  const list = Array.isArray(matches) ? matches : [];
  if (!list.length) return '<p class="hint">该半径内没有 Gaia DR4 源。</p>';
  const rows = list.map((m) => {
    const flag = String(m.phot_variable_flag || "").toUpperCase();
    const flagCls = flag === "VARIABLE" ? "badge-high" : flag === "POSSIBLE" ? "badge-urgent" : "badge-muted";
    return `<tr>
      <td class="mono">${esc(m.source_id || "—")}</td>
      <td class="mono">${fmtNum(m.separation_arcsec, 3)}″</td>
      <td class="mono">${fmtNum(m.ra, 6)}</td>
      <td class="mono">${fmtNum(m.dec, 6)}</td>
      <td>${flag ? `<span class="badge ${flagCls}">${esc(flag)}</span>` : "—"}</td>
      <td>${esc(m.phot_variable_best_class || "—")}</td>
      <td class="mono">${fmtNum(m.phot_variable_score, 4)}</td>
      <td class="mono">${fmtNum(m.phot_g_mean_mag, 3)}</td>
    </tr>`;
  }).join("");
  return `<div class="cand-table-wrap"><table class="cand-table">
    <thead><tr><th>source_id</th><th>角距</th><th>RA (deg)</th><th>Dec (deg)</th><th>变星标记</th><th>最佳变星分类</th><th>变星分数</th><th>G 星等</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function candVsxMatchesHtml(matches) {
  const list = Array.isArray(matches) ? matches : [];
  if (!list.length) return '<p class="hint">该半径内没有 AAVSO VSX 变星。</p>';
  const rows = list.map((m) => `<tr>
      <td class="mono">${esc(m.name || m.source_id || "—")}</td>
      <td class="mono">${m.separation_arcsec !== null && m.separation_arcsec !== undefined ? `${fmtNum(m.separation_arcsec, 3)}″` : "—"}</td>
      <td>${esc(m.variability_type || "—")}</td>
      <td class="mono">${m.max_mag !== null && m.max_mag !== undefined ? `${fmtNum(m.max_mag, 2)}${m.max_mag_system ? ` ${esc(m.max_mag_system)}` : ""}` : "—"}</td>
      <td class="mono">${m.period !== null && m.period !== undefined ? `${fmtNum(m.period, 5)}${m.period_flag ? ` ${esc(m.period_flag)}` : ""}` : "—"}</td>
      <td>${esc(m.spect_type || "—")}</td>
      <td class="mono">${esc(m.ref_bibcode_1 || "—")}</td>
    </tr>`).join("");
  return `<div class="cand-table-wrap"><table class="cand-table">
    <thead><tr><th>VSX 名称</th><th>角距</th><th>变星类型</th><th>最大亮度星等</th><th>周期</th><th>光谱型</th><th>参考文献</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function candGalaxyNum(v, d = 2) {
  return v !== null && v !== undefined && Number.isFinite(Number(v)) ? fmtNum(v, d) : "—";
}

function candGalaxyMagLine(g, bands) {
  return bands.map((b) => `${b}=${candGalaxyNum(g[b], 3)}`).join(" · ");
}

function candGalaxyCatalogRows(cat) {
  const n = cat.nearest || {};
  const id = String(cat.id || "").toLowerCase();
  const rows = [
    ["最近星系", `<strong>${esc(n.name || n.objID || "—")}</strong>`],
    ["到候选体角距", `<strong>${candGalaxyNum(n.separation_arcsec, 3)}″</strong>（${candGalaxyNum(n.separation_arcmin, 4)}′）`],
    ["坐标（J2000）", `RA ${candGalaxyNum(n.ra, 6)}° · Dec ${candGalaxyNum(n.dec, 6)}°`],
  ];
  if (id === "sdss") {
    rows.push(
      ["SDSS objID", `<span class="mono">${esc(n.objID || "—")}</span>`],
      ["type / clean / flags", `type=${esc(candVal(n.type))} · clean=${esc(candVal(n.clean))} · flags=${esc(candVal(n.flags))}`],
      ["模型星等（modelMag）", candGalaxyMagLine(n, ["u", "g", "r", "i", "z"])],
      ["模型星等误差", candGalaxyMagLine(n, ["err_u", "err_g", "err_r", "err_i", "err_z"])],
      ["消光改正星等（dered）", candGalaxyMagLine(n, ["dered_u", "dered_g", "dered_r", "dered_i", "dered_z"])],
      ["Petrosian 半径 R50 / R90 / Rad", `${candGalaxyNum(n.petroR50_r, 3)}″ / ${candGalaxyNum(n.petroR90_r, 3)}″ / ${candGalaxyNum(n.petroRad_r, 3)}″`],
      ["指数盘 / deVaucouleurs 尺度半径", `expRad_r=${candGalaxyNum(n.expRad_r, 3)}″ · deVRad_r=${candGalaxyNum(n.deVRad_r, 3)}″ · fracDeV_r=${candGalaxyNum(n.fracDeV_r, 3)}`],
      ["轴比 / 位置角", `expAB_r=${candGalaxyNum(n.expAB_r, 3)} · expPhi_r=${candGalaxyNum(n.expPhi_r, 2)}° · deVAB_r=${candGalaxyNum(n.deVAB_r, 3)} · deVPhi_r=${candGalaxyNum(n.deVPhi_r, 2)}°`],
      ["自适应形状", `mE1_r=${candGalaxyNum(n.mE1_r, 4)} · mE2_r=${candGalaxyNum(n.mE2_r, 4)} · mRrCc_r=${candGalaxyNum(n.mRrCc_r, 3)}`],
      ["光谱红移 SpecObj", n.spec_z !== null && n.spec_z !== undefined
        ? `z = ${candGalaxyNum(n.spec_z, 5)} ± ${candGalaxyNum(n.spec_z_err, 5)}${n.spec_class ? ` · ${esc(n.spec_class)}${n.spec_subClass ? `/${esc(n.spec_subClass)}` : ""}` : ""}${n.spec_warning ? ` · zWarning=${esc(n.spec_warning)}` : ""}`
        : (n.spec_z_error ? `<span class="hint err">${esc(n.spec_z_error)}</span>` : "—")],
      ["光度红移 Photoz", n.photo_z !== null && n.photo_z !== undefined
        ? `z_phot = ${candGalaxyNum(n.photo_z, 5)} ± ${candGalaxyNum(n.photo_z_err, 5)}${n.photo_nnCount !== null && n.photo_nnCount !== undefined ? ` · nnCount=${candGalaxyNum(n.photo_nnCount, 0)}` : ""}${n.photo_nnSpecz !== null && n.photo_nnSpecz !== undefined ? ` · nnSpecz=${candGalaxyNum(n.photo_nnSpecz, 4)}` : ""}`
        : (n.photo_z_error ? `<span class="hint err">${esc(n.photo_z_error)}</span>` : "—")],
      ["红移估算光度距离", n.distance_mpc !== null && n.distance_mpc !== undefined ? `${candGalaxyNum(n.distance_mpc, 1)} Mpc` : "—"],
      ["specObjID", `<span class="mono">${esc(n.specObjID || "—")}</span>`],
    );
  } else if (id === "ned") {
    rows.push(
      ["NED 类型", esc(n.type || "—")],
      ["红移 z", n.z !== null && n.z !== undefined ? `${candGalaxyNum(n.z, 6)}${n.z_unc !== null && n.z_unc !== undefined ? ` ± ${candGalaxyNum(n.z_unc, 6)}` : ""}${n.z_flag ? ` · ${esc(n.z_flag)}` : ""}` : "—"],
      ["红移参考文献", `<span class="mono">${esc(n.z_bibcode || "—")}</span>`],
      ["红移估算光度距离", n.distance_mpc !== null && n.distance_mpc !== undefined ? `${candGalaxyNum(n.distance_mpc, 1)} Mpc（约 ${candGalaxyNum(n.distance_mpc * 3261563.8, 0)} 光年，平直 ΛCDM H0=70）` : "—"],
      ["NED 记录数（红移/距离/分类）", `${candGalaxyNum(n.z_df_count, 0)} / ${candGalaxyNum(n.distance_count, 0)} / ${candGalaxyNum(n.class_count, 0)}`],
      ["位置不确定度（长/短/PA）", `${candGalaxyNum(n.unc_major_arcsec, 2)}″ / ${candGalaxyNum(n.unc_minor_arcsec, 2)}″ / ${candGalaxyNum(n.unc_pa_deg, 1)}°`],
      ["位置参考文献", `<span class="mono">${esc(n.pos_bibcode || "—")}</span>`],
      ["NED objid", `<span class="mono">${esc(n.objid || "—")}</span>`],
    );
  } else if (id === "panstarrs") {
    rows.push(
      ["PS1 objName / objID", `${esc(n.name || "—")} / <span class="mono">${esc(n.objID || "—")}</span>`],
      ["形态", esc(n.type || "extended source")],
      ["qualityFlag / objInfoFlag", `<span class="mono">${esc(n.qualityFlag || "—")}</span> / <span class="mono">${esc(n.objInfoFlag || "—")}</span>`],
      ["单历元 / stack 探测次数", `${candGalaxyNum(n.nDetections, 0)} / ${candGalaxyNum(n.nStackDetections, 0)}`],
      ["各波段探测计数 g/r/i/z/y", ["g", "r", "i", "z", "y"].map((b) => `${b}=${candGalaxyNum(n["n" + b], 0)}`).join(" · ")],
      ["Kron 星等 g/r/i/z/y", candGalaxyMagLine(n, ["mag_g", "mag_r", "mag_i", "mag_z", "mag_y"])],
      ["PSF 星等 g/r/i/z/y", candGalaxyMagLine(n, ["psf_g", "psf_r", "psf_i", "psf_z", "psf_y"])],
      ["位置误差 RA / Dec", `${candGalaxyNum(n.ra_err, 4)}″ / ${candGalaxyNum(n.dec_err, 4)}″`],
    );
  } else if (id === "2mass") {
    rows.push(
      ["2MASS designation", `<span class="mono">${esc(n.name || "—")}</span>`],
      ["形态", esc(n.type || "extended source")],
      ["Ks 等照度半径 r_k20fe / r_3sig", `${candGalaxyNum(n.r_k20fe, 2)}″ / ${candGalaxyNum(n.r_3sig, 2)}″`],
      ["星等 J/H/Ks（k20fe）", `J=${candGalaxyNum(n.j_m_k20fe, 3)} · H=${candGalaxyNum(n.h_m_k20fe, 3)} · Ks=${candGalaxyNum(n.k_m_k20fe, 3)}`],
      ["星等误差 J/H/Ks", `σJ=${candGalaxyNum(n.j_msig_k20fe, 3)} · σH=${candGalaxyNum(n.h_msig_k20fe, 3)} · σKs=${candGalaxyNum(n.k_msig_k20fe, 3)}`],
      ["轴比 k_ba / 位置角 k_phi", `${candGalaxyNum(n.k_ba, 3)} / ${candGalaxyNum(n.k_phi, 2)}°`],
      ["sup_gal", esc(n.sup_gal || "—")],
    );
  } else {
    rows.push(["说明", esc(cat.source || cat.name || "—")]);
  }
  return rows;
}

function candGalaxyCatalogBlockHtml(cat) {
  const id = String(cat.id || "").toLowerCase();
  let badge = '<span class="badge badge-muted">无命中</span>';
  if (!cat.ok) badge = '<span class="badge badge-high">查询失败</span>';
  else if (cat.coverage === false) badge = '<span class="badge badge-muted">不覆盖</span>';
  else if (cat.nearest) badge = `<span class="badge badge-ok">最近 ${candGalaxyNum(cat.nearest.separation_arcsec, 2)}″</span>`;
  let body = "";
  if (!cat.ok) {
    body = `<p class="hint err" style="margin-top:8px">${esc(cat.error || "查询失败")}</p>`;
  } else if (!cat.nearest) {
    if (id === "sdss" && cat.coverage_checked && cat.coverage === false) {
      body = `<p class="hint" style="margin-top:8px">查询成功，但该位置不在 SDSS 成像覆盖范围内：附近 ${candGalaxyNum((Number(cat.coverage_radius_arcsec) || 120) / 60, 1)}′ 内没有任何 SDSS PhotoObj 记录（SDSS 星表计数为 0）。</p>`;
    } else if (id === "sdss" && cat.coverage_checked && cat.coverage === true) {
      body = '<p class="hint" style="margin-top:8px">该位置在 SDSS 覆盖范围内，但搜索半径内没有 SDSS Galaxy 表中的星系。</p>';
    } else if (cat.note) {
      body = `<p class="hint" style="margin-top:8px">${esc(cat.note)}</p>`;
    } else {
      body = '<p class="hint" style="margin-top:8px">搜索半径内没有找到该星表中的星系。</p>';
    }
  } else {
    body = `<div style="margin-top:8px">${candKvRows(candGalaxyCatalogRows(cat))}</div>`;
    const ms = Array.isArray(cat.matches) ? cat.matches : [];
    if (ms.length > 1) {
      const rows = ms.slice(0, 10).map((g, i) => `<tr class="${i === 0 ? "is-current" : ""}">
        <td class="mono">${esc(g.name || g.objID || "—")}${i === 0 ? ' <span class="badge badge-ok">最近</span>' : ""}</td>
        <td class="mono">${candGalaxyNum(g.separation_arcsec, 2)}″</td>
        <td class="mono">${candGalaxyNum(g.ra, 6)}</td>
        <td class="mono">${candGalaxyNum(g.dec, 6)}</td>
        <td>${esc(g.type || g.variability_type || "—")}</td>
      </tr>`).join("");
      body += `<p class="hint" style="margin-top:8px">半径内共 ${Number(cat.n_galaxies) || ms.length} 个候选（最多列出前 10 个）。</p>
        <div class="cand-table-wrap"><table class="cand-table">
          <thead><tr><th>名称</th><th>角距</th><th>RA (°)</th><th>Dec (°)</th><th>类型</th></tr></thead>
          <tbody>${rows}</tbody>
        </table></div>`;
    }
  }
  return `<div class="cand-galaxy-catalog" style="margin-top:14px;padding-top:12px;border-top:1px solid rgba(255,255,255,.08)">
    <div class="cand-section-head" style="margin-bottom:4px">
      <div><h4 class="cand-subhead" style="margin:0">${esc(cat.short_name || cat.name || cat.id)} ${badge}</h4>
      <p class="hint" style="margin:4px 0 0">${esc(cat.source || "")}${cat.elapsed_sec !== null && cat.elapsed_sec !== undefined ? ` · 耗时 ${candGalaxyNum(cat.elapsed_sec, 1)} s` : ""}${cat.ok ? ` · 半径 ${candGalaxyNum(cat.radius_arcsec, 0)}″ · 命中 ${Number(cat.n_galaxies) || 0} 个` : ""}</p></div>
    </div>
    ${body}
  </div>`;
}

function candGalaxySummaryHtml(catalogs) {
  const cats = Array.isArray(catalogs) ? catalogs : [];
  if (!cats.length) return "";
  const rows = cats.map((c) => {
    const nm = esc(c.short_name || c.name || c.id || "—");
    if (!c.ok) return `<tr><td>${nm}</td><td colspan="4"><span class="badge badge-high">查询失败</span> <span class="hint err">${esc(c.error || "")}</span></td></tr>`;
    const n = c.nearest;
    if (!n) {
      const why = c.coverage === false ? "不覆盖此天区" : (c.note || "半径内无星系");
      return `<tr><td>${nm}</td><td colspan="4"><span class="hint">${esc(why)}</span></td></tr>`;
    }
    let zdist = "—";
    if (n.z !== null && n.z !== undefined) zdist = `z=${fmtNum(n.z, 4)}${n.distance_mpc !== null && n.distance_mpc !== undefined ? ` · ${fmtNum(n.distance_mpc, 1)} Mpc` : ""}`;
    else if (n.spec_z !== null && n.spec_z !== undefined) zdist = `z_spec=${fmtNum(n.spec_z, 4)}${n.distance_mpc !== null && n.distance_mpc !== undefined ? ` · ${fmtNum(n.distance_mpc, 1)} Mpc` : ""}`;
    else if (n.photo_z !== null && n.photo_z !== undefined) zdist = `z_phot=${fmtNum(n.photo_z, 4)}${n.distance_mpc !== null && n.distance_mpc !== undefined ? ` · ${fmtNum(n.distance_mpc, 1)} Mpc` : ""}`;
    let mag = "—";
    if (c.id === "sdss") mag = n.r !== null && n.r !== undefined ? `r=${fmtNum(n.r, 2)}` : "—";
    else if (c.id === "panstarrs") mag = n.mag_r !== null && n.mag_r !== undefined ? `r=${fmtNum(n.mag_r, 2)}` : "—";
    else if (c.id === "2mass") mag = n.k_m_k20fe !== null && n.k_m_k20fe !== undefined ? `Ks=${fmtNum(n.k_m_k20fe, 2)}` : "—";
    return `<tr><td>${nm}</td><td class="mono">${esc(n.name || n.objID || "—")}</td><td class="mono">${fmtNum(n.separation_arcsec, 2)}″</td><td class="mono">${zdist}</td><td class="mono">${mag}</td></tr>`;
  }).join("");
  return `<div class="cand-table-wrap"><table class="cand-table">
    <thead><tr><th>星表</th><th>最近星系</th><th>角距</th><th>红移 / 距离</th><th>星等</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function candSimbadFluxText(fluxes) {
  if (!Array.isArray(fluxes) || !fluxes.length) return "—";
  return fluxes.slice(0, 12).map((f) => {
    const mag = f && f.flux !== null && f.flux !== undefined && Number.isFinite(Number(f.flux)) ? fmtNum(f.flux, 3) : "—";
    const err = f && f.flux_err !== null && f.flux_err !== undefined && Number.isFinite(Number(f.flux_err)) ? `±${fmtNum(f.flux_err, 3)}` : "";
    const sys = f && f.system ? `(${f.system})` : "";
    return `${esc((f && f.filter) || "?")}=${mag}${err}${sys}`;
  }).join(" · ");
}

function candSimbadMatchesHtml(matches, nearest) {
  const list = Array.isArray(matches) ? matches.filter((m) => m && typeof m === "object") : [];
  if (!list.length) return '<p class="hint">搜索半径内没有 SIMBAD 对象。</p>';
  const rows = list.slice(0, 20).map((m) => {
    const isNearest = nearest && nearest.main_id && m.main_id === nearest.main_id;
    const ids = Array.isArray(m.identifiers) ? m.identifiers.slice(0, 3).join(" · ") : "";
    const z = m.rvz_redshift !== null && m.rvz_redshift !== undefined && Number.isFinite(Number(m.rvz_redshift))
      ? `z=${fmtNum(m.rvz_redshift, 5)}` : "";
    const rv = m.rvz_radvel !== null && m.rvz_radvel !== undefined && Number.isFinite(Number(m.rvz_radvel))
      ? `v=${fmtNum(m.rvz_radvel, 1)} km/s` : "";
    const zrv = [z, rv].filter(Boolean).join(" · ") || "—";
    return `<tr class="${isNearest ? "is-current" : ""}">
      <td class="mono">${esc(m.main_id || "—")}${isNearest ? ' <span class="badge badge-ok">最近</span>' : ""}</td>
      <td>${esc(m.otype_txt || m.otype || "—")}${m.otype && m.otype_txt && m.otype_txt !== m.otype ? ` <span class="hint">(${esc(m.otype)})</span>` : ""}</td>
      <td class="mono">${m.separation_arcsec !== null && m.separation_arcsec !== undefined ? `${fmtNum(m.separation_arcsec, 2)}″` : "—"}</td>
      <td class="mono">${esc(zrv)}</td>
      <td class="mono">${esc(ids || "—")}</td>
    </tr>`;
  }).join("");
  return `<p class="hint">半径内共 ${list.length} 个 SIMBAD 对象（按角距排序，最多列出前 20 个）。</p>
    <div class="cand-table-wrap"><table class="cand-table">
      <thead><tr><th>SIMBAD 主名</th><th>类型</th><th>角距</th><th>红移 / 视向速度</th><th>别名（前 3 个）</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
}

async function renderFinkCandidate(root) {
  stopCandidatePolling();
  stopCandidateNavSpy();
  const cur = state.candidate || parseCandidatePath();
  if (!cur) {
    root.innerHTML = '<section class="card"><button class="btn btn-ghost cand-back" type="button">← 返回 Fink 查验</button><p class="hint err" style="margin-top:10px">候选页面地址无效。</p></section>';
    $$(".cand-back", root).forEach((b) => b.addEventListener("click", () => switchView("fink")));
    return;
  }
  const q = cur.alertId ? `?alert=${cur.alertId}` : "";
  const r = await api(`/api/fink/candidates/${encodeURIComponent(cur.slug)}${q}`);
  if (!r.ok) {
    root.innerHTML = `<section class="card"><button class="btn btn-ghost cand-back" type="button">← 返回 Fink 查验</button><p class="hint err" style="margin-top:10px">${esc(r.data.message || "读取候选详情失败")}</p></section>`;
    $$(".cand-back", root).forEach((b) => b.addEventListener("click", () => switchView("fink")));
    return;
  }
  const a = r.data.candidate || {};
  const scan = r.data.scan || null;
  const related = Array.isArray(r.data.related) ? r.data.related : [];
  const objectId = a.objectId || cur.slug;
  const slug = finkSlugJs(objectId || cur.slug);
  const alertId = Number(a.alert_id || cur.alertId || 0);
  const alertStatus = a.status || "open";
  const pl = FINK_PRED_LABELS[a.pred] || [a.pred || "未知", "badge-muted"];
  const origPl = FINK_PRED_LABELS[a.pred_original] || [a.pred_original || a.pred || "未知", "badge-muted"];
  const labelCorrected = !!a.label_corrected;
  const archived = !!(r.data.archive && r.data.archive.id);
  const p = a.probabilities && typeof a.probabilities === "object" ? a.probabilities : {};
  const tc = a.tns_check && typeof a.tns_check === "object" ? a.tns_check : null;
  const tm = tc && tc.manual && typeof tc.manual === "object" ? tc.manual : null;
  const gc = a.gaia_check && typeof a.gaia_check === "object" ? a.gaia_check : null;
  const gcIsVsx = !!(gc && (gc.is_vsx || /vsx/i.test(gc.catalog || "")));
  const varLabel = gc && !gcIsVsx && /gaiadr4/i.test(gc.catalog || "") ? "Gaia DR4" : "VSX";
  const gm = gc && gc.manual && typeof gc.manual === "object" ? gc.manual : null;
  const gStatus = gc && gc.manual_status ? String(gc.manual_status) : "";
  const sc = a.sdss_check && typeof a.sdss_check === "object" ? a.sdss_check : null;
  const sm = sc && sc.manual && typeof sc.manual === "object" ? sc.manual : null;
  const sStatus = sc && sc.manual_status ? String(sc.manual_status) : "";
  const sdssNearest = sc && sc.nearest && typeof sc.nearest === "object" ? sc.nearest : null;
  const sCoverage = sc && typeof sc.sdss_coverage === "boolean" ? sc.sdss_coverage : null;
  const sCoverageChecked = !!(sc && sc.coverage_checked);
  const sPhotoobjCount = sc && sc.photoobj_count_2arcmin !== null && sc.photoobj_count_2arcmin !== undefined && Number.isFinite(Number(sc.photoobj_count_2arcmin)) ? Number(sc.photoobj_count_2arcmin) : null;
  const sCoverageRadius = sc && sc.coverage_radius_arcsec !== null && sc.coverage_radius_arcsec !== undefined && Number.isFinite(Number(sc.coverage_radius_arcsec)) ? Number(sc.coverage_radius_arcsec) : 120;
  const sb = a.simbad_check && typeof a.simbad_check === "object" ? a.simbad_check : null;
  const bm = sb && sb.manual && typeof sb.manual === "object" ? sb.manual : null;
  const bStatus = sb && sb.manual_status ? String(sb.manual_status) : "";
  const ac = a.alerce_check && typeof a.alerce_check === "object" ? a.alerce_check : null;
  const alm = ac && ac.manual && typeof ac.manual === "object" ? ac.manual : null;
  const alStatus = ac && ac.manual_status ? String(ac.manual_status) : "";
  const alZtf = ac && ac.ztf && typeof ac.ztf === "object" ? ac.ztf : null;
  const alLsst = ac && ac.lsst && typeof ac.lsst === "object" ? ac.lsst : null;
  const simbadMatches = Array.isArray(sb && sb.matches) ? sb.matches.filter((m) => m && typeof m === "object") : [];
  const simbadNearest = sb && sb.nearest && typeof sb.nearest === "object" ? sb.nearest : null;
  const catalogsRaw = Array.isArray(sc && sc.catalogs) ? sc.catalogs.filter((c) => c && typeof c === "object") : [];
  const legacyGalaxyCat = (sdssNearest || sCoverage !== null) ? {
    id: "sdss",
    short_name: "SDSS DR18",
    name: (sc && sc.catalog) || "SDSS DR18 Galaxy (SkyServer, cumulative SDSS DR9+ imaging)",
    source: (sm && sm.source) || "SDSS SkyServer DR18 SQL Search",
    ok: true,
    error: "",
    note: "",
    coverage: sCoverage,
    coverage_checked: sCoverageChecked,
    photoobj_count_2arcmin: sPhotoobjCount,
    coverage_radius_arcsec: sCoverageRadius,
    radius_arcsec: (sc && sc.radius_arcsec) || 30,
    elapsed_sec: sm && sm.elapsed_sec !== undefined ? sm.elapsed_sec : null,
    n_galaxies: sc && sc.n_galaxies !== undefined ? sc.n_galaxies : (Array.isArray(sc && sc.matches) ? sc.matches.length : 0),
    nearest: sdssNearest,
    matches: Array.isArray(sc && sc.matches) ? sc.matches : [],
  } : null;
  const galaxyCats = catalogsRaw.length ? catalogsRaw : (legacyGalaxyCat ? [legacyGalaxyCat] : []);
  const url = a.fink_url && /^https?:\/\//.test(a.fink_url)
    ? a.fink_url
    : (objectId ? `https://fink-portal.org/${encodeURIComponent(objectId)}` : "");
  const tnsBadge = tm
    ? (tc.known ? '<span class="badge badge-high">TNS 已知（手动核查）</span>' : '<span class="badge badge-ok">TNS 非已知（手动核查）</span>')
    : tc
      ? (tc.known ? '<span class="badge badge-high">TNS 已知（自动核查）</span>' : '<span class="badge badge-ok">TNS 非已知（自动核查）</span>')
      : '<span class="badge badge-muted">TNS 未核查</span>';
  let gaiaBadge;
  if (gStatus === "done") gaiaBadge = gc.variable ? `<span class="badge badge-high">${esc(varLabel)} 已知变星（手动）</span>` : `<span class="badge badge-ok">${esc(varLabel)} 非已知变星（手动）</span>`;
  else if (gStatus === "pending") gaiaBadge = `<span class="badge badge-urgent">${esc(varLabel)} 手动查询中…</span>`;
  else if (gStatus === "failed") gaiaBadge = `<span class="badge badge-high">${esc(varLabel)} 手动查询失败</span>`;
  else if (gc && gc.checked) gaiaBadge = gc.variable ? `<span class="badge badge-high">${esc(varLabel)} 已知变星（自动）</span>` : `<span class="badge badge-ok">${esc(varLabel)} 非已知变星（自动）</span>`;
  else gaiaBadge = `<span class="badge badge-muted">${esc(varLabel)} 未核查</span>`;
  let sdssBadge;
  if (sStatus === "done") {
    if (galaxyCats.length > 1) {
      const hits = galaxyCats.filter((c) => c.ok && c.nearest && c.nearest.separation_arcsec !== null && c.nearest.separation_arcsec !== undefined)
        .sort((a, b) => Number(a.nearest.separation_arcsec) - Number(b.nearest.separation_arcsec));
      const okCount = galaxyCats.filter((c) => c.ok).length;
      if (hits.length) {
        const h = hits[0];
        sdssBadge = `<span class="badge badge-ok">最近星系 ${esc(h.short_name || h.id)} ${fmtNum(h.nearest.separation_arcsec, 2)}″</span>`;
      } else if (okCount === 0) sdssBadge = '<span class="badge badge-high">星系星表查询失败</span>';
      else sdssBadge = '<span class="badge badge-muted">多星表半径内无星系</span>';
    } else if (galaxyCats.length === 1) {
      const c = galaxyCats[0];
      if (!c.ok) sdssBadge = '<span class="badge badge-high">SDSS 查询失败</span>';
      else if (c.coverage === false) sdssBadge = '<span class="badge badge-high">SDSS 无覆盖</span>';
      else if (c.nearest) sdssBadge = `<span class="badge badge-ok">SDSS 最近星系 ${fmtNum(c.nearest.separation_arcsec, 2)}″</span>`;
      else sdssBadge = c.coverage === true ? '<span class="badge badge-muted">SDSS 覆盖内无星系</span>' : '<span class="badge badge-muted">SDSS 半径内无星系</span>';
    } else if (sCoverage === false) sdssBadge = '<span class="badge badge-high">SDSS 无覆盖</span>';
    else if (sdssNearest) sdssBadge = `<span class="badge badge-ok">SDSS 最近星系 ${fmtNum(sdssNearest.separation_arcsec, 2)}″</span>`;
    else sdssBadge = sCoverage === true ? '<span class="badge badge-muted">SDSS 覆盖内无星系</span>' : '<span class="badge badge-muted">SDSS 半径内无星系</span>';
  } else if (sStatus === "pending") sdssBadge = '<span class="badge badge-urgent">星系星表查询中…</span>';
  else if (sStatus === "failed") sdssBadge = '<span class="badge badge-high">星系星表查询失败</span>';
  else sdssBadge = '<span class="badge badge-muted">星系星表未查询</span>';
  let simbadBadge;
  if (bStatus === "done") {
    if (simbadNearest) {
      simbadBadge = `<span class="badge badge-ok">SIMBAD 命中 ${esc(simbadNearest.main_id || "对象")} ${fmtNum(simbadNearest.separation_arcsec, 2)}″</span>`;
    } else {
      simbadBadge = '<span class="badge badge-muted">SIMBAD 半径内无对象</span>';
    }
  } else if (bStatus === "pending") simbadBadge = '<span class="badge badge-urgent">SIMBAD 查询中…</span>';
  else if (bStatus === "failed") simbadBadge = '<span class="badge badge-high">SIMBAD 查询失败</span>';
  else if (sb && sb.checked) simbadBadge = simbadNearest
    ? `<span class="badge badge-ok">SIMBAD 最近 ${esc(simbadNearest.main_id || "对象")} ${fmtNum(simbadNearest.separation_arcsec, 2)}″</span>`
    : '<span class="badge badge-muted">SIMBAD 半径内无对象</span>';
  else simbadBadge = '<span class="badge badge-muted">SIMBAD 未查询</span>';
  let alerceBadge;
  if (alStatus === "pending") alerceBadge = '<span class="badge badge-urgent">ALeRCE 查询中…</span>';
  else if (alStatus === "failed") alerceBadge = '<span class="badge badge-high">ALeRCE 查询失败</span>';
  else if (ac && ac.checked) {
    if (alZtf && alZtf.found) {
      const lsstN = alLsst && alLsst.ok ? Number(alLsst.n_objects) || 0 : 0;
      alerceBadge = `<span class="badge badge-ok">ALeRCE ZTF ${Number(alZtf.n_detections) || 0} 探测${lsstN ? ` · LSST ${lsstN}` : ""}</span>`;
    } else {
      alerceBadge = '<span class="badge badge-muted">ALeRCE 未见 ZTF 对象</span>';
    }
  } else alerceBadge = '<span class="badge badge-muted">ALeRCE 未查询</span>';

  const coordDeg = (a.ra !== null && a.ra !== undefined) || (a.dec !== null && a.dec !== undefined)
    ? `RA ${fmtNum(a.ra, 6)}° · Dec ${fmtNum(a.dec, 6)}°`
    : "";
  const coordHms = candCoordText(a.ra, a.dec);
  const jdUtc = candJdUtc(a.jd);
  const summaryStrip = [
    coordDeg,
    coordHms,
    a.jd !== null && a.jd !== undefined ? `JD ${fmtNum(a.jd, 5)}${jdUtc ? ` · ${jdUtc}` : ""}` : "",
    a.magpsf !== null && a.magpsf !== undefined ? `magpsf ${fmtNum(a.magpsf, 2)} ± ${fmtNum(a.sigmapsf, 3)}` : "",
  ].filter(Boolean).map((x) => `<span>${esc(x)}</span>`).join("");

  const tnsAutoRows = tc ? [
    ["自动核查结论", tc.known ? '<span class="badge badge-high">TNS 已知</span>' : '<span class="badge badge-ok">TNS 未见已知</span>'],
    ["最近 TNS 对象", esc(tc.nearest_name || "—")],
    ["最近对象类型", esc(tc.nearest_type || "—")],
    ["最近角距", tc.separation_arcsec !== null && tc.separation_arcsec !== undefined ? `${fmtNum(tc.separation_arcsec, 2)}″` : "—"],
    ["自动匹配半径", tc.radius_arcsec !== null && tc.radius_arcsec !== undefined ? `${fmtNum(tc.radius_arcsec, 0)}″` : "—"],
    ["TNS 公开 CSV 日期", esc(tc.csv_date || "—")],
  ] : [];
  const tnsManualRows = tm ? [
    ["手动查询时间", esc(fmtTime(tm.checked_at) || tm.checked_at || "—")],
    ["查询来源", esc(tm.source || "TNS API")],
    ["手动匹配半径", tm.radius_arcsec !== null && tm.radius_arcsec !== undefined ? `${fmtNum(tm.radius_arcsec, 1)}″` : "—"],
    ["命中对象数", String(Number(tm.matched_count !== undefined ? tm.matched_count : (Array.isArray(tm.matches) ? tm.matches.length : 0)) || 0)],
    ["内部名检索", `${esc(tm.internal_name_queried || objectId || "—")}${tm.internal_name_error ? ` <span class="hint err">（${esc(tm.internal_name_error)}）</span>` : ' <span class="hint">（已检索）</span>'}`],
  ] : [];

  const gaiaAutoRows = gc ? (gcIsVsx ? [
    ["自动核查", gc.checked ? '<span class="badge badge-ok">已核验</span>' : '<span class="badge badge-muted">未核验</span>'],
    ["判定", gc.variable ? '<span class="badge badge-high">命中 VSX 已知变星</span>' : '<span class="badge badge-ok">未见 VSX 已知变星</span>'],
    ["星表", `<span class="mono">${esc(gc.catalog || "AAVSO VSX")}</span>`],
    ["锥形半径", gc.radius_arcsec !== null && gc.radius_arcsec !== undefined ? `${fmtNum(gc.radius_arcsec, 2)}″` : "—"],
    ["半径内 VSX 变星数", String(Number(gc.n_sources) || 0)],
    ["最近 VSX 名称", esc(gc.nearest_source_id || "—")],
    ["最近变星类型", esc(gc.nearest_best_class || "—")],
    ["最近最大亮度星等", fmtNum(gc.nearest_gmag, 3)],
    ["最近周期（天）", fmtNum(gc.nearest_period, 5)],
    ["最近角距", gc.nearest_separation_arcsec !== null && gc.nearest_separation_arcsec !== undefined ? `${fmtNum(gc.nearest_separation_arcsec, 3)}″` : "—"],
  ] : [
    ["自动核查", gc.checked ? '<span class="badge badge-ok">已核验</span>' : '<span class="badge badge-muted">未核验</span>'],
    ["判定", gc.variable ? '<span class="badge badge-high">发现已知变星（VARIABLE）</span>' : '<span class="badge badge-ok">未见已知变星</span>'],
    ["星表", `<span class="mono">${esc(gc.catalog || "gaiadr4.gaia_source")}</span>`],
    ["锥形半径", gc.radius_arcsec !== null && gc.radius_arcsec !== undefined ? `${fmtNum(gc.radius_arcsec, 2)}″` : "—"],
    ["半径内 Gaia 源数", String(Number(gc.n_sources) || 0)],
    ["最近 Gaia source_id", esc(gc.nearest_source_id || "—")],
    ["最近源变星标记", esc(gc.nearest_flag || "—")],
    ["最近源最佳变星分类", esc(gc.nearest_best_class || "—")],
    ["最近源 G 星等", fmtNum(gc.nearest_gmag, 3)],
    ["最近源角距", gc.nearest_separation_arcsec !== null && gc.nearest_separation_arcsec !== undefined ? `${fmtNum(gc.nearest_separation_arcsec, 3)}″` : "—"],
    ["POSSIBLE 源数", String(Number(gc.possible_count) || 0)],
  ]) : [];
  const gaiaManualRows = [];
  if (gStatus) {
    gaiaManualRows.push(["手动查询状态", gStatus === "pending" ? '<span class="badge badge-urgent">查询中（pending）</span>' : gStatus === "done" ? '<span class="badge badge-ok">已完成（done）</span>' : '<span class="badge badge-high">失败（failed）</span>']);
    if (gc.manual_requested_at) gaiaManualRows.push(["提交时间", esc(fmtTime(gc.manual_requested_at) || gc.manual_requested_at)]);
    if (gc.manual_requested_by) gaiaManualRows.push(["提交人", esc(gc.manual_requested_by)]);
    if (gc.manual_radius_arcsec !== null && gc.manual_radius_arcsec !== undefined) gaiaManualRows.push(["手动半径", `${fmtNum(gc.manual_radius_arcsec, 2)}″`]);
    if (gStatus === "failed" && gc.manual_error) gaiaManualRows.push(["失败原因", `<span class="hint err">${esc(gc.manual_error)}</span>`]);
    if (gm) {
      gaiaManualRows.push(["查询来源", esc(gm.source || gm.catalog || (gcIsVsx ? "HEASARC aavsovsx VO cone search" : "Gaia DR4 Archive cone search"))]);
      gaiaManualRows.push(["完成时间", esc(fmtTime(gm.checked_at) || gm.checked_at || "—")]);
      if (gm.elapsed_sec !== null && gm.elapsed_sec !== undefined) gaiaManualRows.push(["云端耗时", `${fmtNum(gm.elapsed_sec, 1)} s`]);
      gaiaManualRows.push([gcIsVsx ? "半径内 VSX 变星数 / 命中数" : "半径内源数 / VARIABLE 数", `${Number(gm.n_sources) || 0} / ${Number(gm.variable_count) || 0}`]);
    }
  }

  const sdssRows = [];
  if (sdssNearest) {
    const n = sdssNearest;
    const nm = (v, d = 2) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? fmtNum(v, d) : "—");
    const magRow = ["u/g/r/i/z", ["u", "g", "r", "i", "z"].map((k) => `${k}=${nm(n[k], 3)}`).join(" · ")];
    const errRow = ["err_u/err_g/err_r/err_i/err_z", ["err_u", "err_g", "err_r", "err_i", "err_z"].map((k) => `${k.replace("err_", "")}=${nm(n[k], 3)}`).join(" · ")];
    const deredRow = ["dered_u/g/r/i/z", ["dered_u", "dered_g", "dered_r", "dered_i", "dered_z"].map((k) => `${k.replace("dered_", "")}=${nm(n[k], 3)}`).join(" · ")];
    sdssRows.push(
      ["最近星系 objID", `<span class="mono">${esc(n.objID || "—")}</span>`],
      ["到候选体角距", `<strong>${nm(n.separation_arcsec, 3)}″</strong>（${nm(n.separation_arcmin, 4)}′）`],
      ["SDSS 坐标（J2000）", `RA ${nm(n.ra, 6)}° · Dec ${nm(n.dec, 6)}°`],
      ["type / clean / flags", `type=${esc(candVal(n.type))} · clean=${esc(candVal(n.clean))} · flags=${esc(candVal(n.flags))}`],
      ["模型星等（modelMag）", magRow[1]],
      ["模型星等误差", errRow[1]],
      ["消光改正星等（dered）", deredRow[1]],
      ["Petrosian 半径 R50 / R90 / Rad", `${nm(n.petroR50_r, 3)}″ / ${nm(n.petroR90_r, 3)}″ / ${nm(n.petroRad_r, 3)}″`],
      ["指数盘 / deVaucouleurs 尺度半径", `expRad_r=${nm(n.expRad_r, 3)}″ · deVRad_r=${nm(n.deVRad_r, 3)}″ · fracDeV_r=${nm(n.fracDeV_r, 3)}`],
      ["轴比 / 位置角", `expAB_r=${nm(n.expAB_r, 3)} · expPhi_r=${nm(n.expPhi_r, 2)}° · deVAB_r=${nm(n.deVAB_r, 3)} · deVPhi_r=${nm(n.deVPhi_r, 2)}°`],
      ["自适应形状", `mE1_r=${nm(n.mE1_r, 4)} · mE2_r=${nm(n.mE2_r, 4)} · mRrCc_r=${nm(n.mRrCc_r, 3)}`],
      ["光谱红移 SpecObj", n.spec_z !== null && n.spec_z !== undefined
        ? `z = ${nm(n.spec_z, 5)} ± ${nm(n.spec_z_err, 5)}${n.spec_class ? ` · ${esc(n.spec_class)}${n.spec_subClass ? `/${esc(n.spec_subClass)}` : ""}` : ""}${n.spec_warning ? ` · zWarning=${esc(n.spec_warning)}` : ""}`
        : (n.spec_z_error ? `<span class="hint err">${esc(n.spec_z_error)}</span>` : "—")],
      ["光度红移 Photoz", n.photo_z !== null && n.photo_z !== undefined
        ? `z_phot = ${nm(n.photo_z, 5)} ± ${nm(n.photo_z_err, 5)}${n.photo_nnCount !== null && n.photo_nnCount !== undefined ? ` · nnCount=${nm(n.photo_nnCount, 0)}` : ""}${n.photo_nnSpecz !== null && n.photo_nnSpecz !== undefined ? ` · nnSpecz=${nm(n.photo_nnSpecz, 4)}` : ""}`
        : (n.photo_z_error ? `<span class="hint err">${esc(n.photo_z_error)}</span>` : "—")],
      ["specObjID", `<span class="mono">${esc(n.specObjID || "—")}</span>`],
    );
  }
  const sdssMatches = Array.isArray(sc && sc.matches) ? sc.matches : [];
  let sdssMatchesHtml = "";
  if (sdssMatches.length) {
    const rows = sdssMatches.slice(0, 20).map((g) => {
      const isNearest = sdssNearest && g.objID && sdssNearest.objID === g.objID;
      return `<tr class="${isNearest ? "is-current" : ""}">
        <td class="mono">${esc(g.objID || "—")}${isNearest ? ' <span class="badge badge-ok">最近</span>' : ""}</td>
        <td class="mono">${fmtNum(g.ra, 6)}</td>
        <td class="mono">${fmtNum(g.dec, 6)}</td>
        <td class="mono">${g.separation_arcsec !== null && g.separation_arcsec !== undefined ? `${fmtNum(g.separation_arcsec, 2)}″` : "—"}</td>
        <td class="mono">${g.r !== null && g.r !== undefined ? fmtNum(g.r, 3) : "—"}</td>
        <td>${esc(candVal(g.clean))}</td>
      </tr>`;
    }).join("");
    sdssMatchesHtml = `<p class="hint">半径内共 ${Number(sc && sc.n_galaxies) || sdssMatches.length} 个 SDSS 星系（最多列出前 20 个）。</p>
      <div class="cand-table-wrap"><table class="cand-table">
        <thead><tr><th>objID</th><th>RA (°)</th><th>Dec (°)</th><th>角距</th><th>r 星等</th><th>clean</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  }

  const simbadRows = [];
  if (simbadNearest) {
    const n = simbadNearest;
    const nm = (v, d = 3) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? fmtNum(v, d) : "—");
    const z = n.rvz_redshift !== null && n.rvz_redshift !== undefined && Number.isFinite(Number(n.rvz_redshift))
      ? `z = ${nm(n.rvz_redshift, 6)}` : "z = —";
    const rv = n.rvz_radvel !== null && n.rvz_radvel !== undefined && Number.isFinite(Number(n.rvz_radvel))
      ? `v = ${nm(n.rvz_radvel, 2)} km/s` : "v = —";
    const zrvErr = n.rvz_err !== null && n.rvz_err !== undefined && Number.isFinite(Number(n.rvz_err))
      ? ` · err=${nm(n.rvz_err, 6)}` : "";
    const zrvNature = n.rvz_nature ? ` · nature=${esc(n.rvz_nature)}` : "";
    const zrvType = n.rvz_type ? ` · type=${esc(n.rvz_type)}` : "";
    const ids = Array.isArray(n.identifiers) && n.identifiers.length ? n.identifiers.join(" · ") : "—";
    const dims = (n.galdim_majaxis !== null && n.galdim_majaxis !== undefined) || (n.galdim_minaxis !== null && n.galdim_minaxis !== undefined)
      ? `长轴 ${nm(n.galdim_majaxis, 4)}′ · 短轴 ${nm(n.galdim_minaxis, 4)}′${n.galdim_angle !== null && n.galdim_angle !== undefined ? ` · 位置角 ${nm(n.galdim_angle, 2)}°` : ""}`
      : "—";
    const plx = n.plx_value !== null && n.plx_value !== undefined && Number.isFinite(Number(n.plx_value))
      ? `${nm(n.plx_value, 5)} mas${n.plx_err !== null && n.plx_err !== undefined ? ` ± ${nm(n.plx_err, 5)}` : ""}` : "—";
    simbadRows.push(
      ["SIMBAD 主名", `<span class="mono">${esc(n.main_id || "—")}</span>`],
      ["到候选体角距", `<strong>${nm(n.separation_arcsec, 3)}″</strong>（${nm(n.separation_arcmin, 5)}′）`],
      ["天体类型", `${esc(n.otype_txt || "—")}${n.otype && n.otype !== n.otype_txt ? `（otype=${esc(n.otype)}）` : ""}`],
      ["SIMBAD 坐标（ICRS）", `RA ${nm(n.ra, 7)}° · Dec ${nm(n.dec, 7)}°`],
      ["红移 / 视向速度", `${esc(z)} · ${esc(rv)}${esc(zrvErr)}${esc(zrvType)}${esc(zrvNature)}`],
      ["光谱型 / 形态类型", `sp_type=${esc(n.sp_type || "—")} · morph_type=${esc(n.morph_type || "—")}`],
      ["视差", esc(plx)],
      ["星系尺寸", esc(dims)],
      ["标识符", `<span class="mono">${esc(ids)}</span>`],
      ["星等（flux）", `<span class="mono">${candSimbadFluxText(n.fluxes)}</span>`],
      ["文献引用数 nbref", esc(candVal(n.nbref))],
    );
  }
  const simbadMetaRows = [];
  if (sb) {
    if (bStatus) {
      simbadMetaRows.push(["手动查询状态", bStatus === "pending" ? '<span class="badge badge-urgent">查询中（pending）</span>' : bStatus === "done" ? '<span class="badge badge-ok">已完成（done）</span>' : '<span class="badge badge-high">失败（failed）</span>']);
      if (sb.manual_requested_at) simbadMetaRows.push(["提交时间", esc(fmtTime(sb.manual_requested_at) || sb.manual_requested_at)]);
      if (sb.manual_requested_by) simbadMetaRows.push(["提交人", esc(sb.manual_requested_by)]);
      if (sb.manual_radius_arcsec !== null && sb.manual_radius_arcsec !== undefined) simbadMetaRows.push(["手动半径", `${fmtNum(sb.manual_radius_arcsec, 1)}″`]);
      if (bStatus === "failed" && sb.manual_error) simbadMetaRows.push(["失败原因", `<span class="hint err">${esc(sb.manual_error)}</span>`]);
    }
    if (sb.checked) {
      if (sb.source) simbadMetaRows.push(["查询来源", esc(sb.source)]);
      if (sb.radius_arcsec !== null && sb.radius_arcsec !== undefined) simbadMetaRows.push(["查询半径", `${fmtNum(sb.radius_arcsec, 1)}″`]);
      simbadMetaRows.push(["半径内 SIMBAD 对象数", String(Number(sb.n_objects !== undefined ? sb.n_objects : simbadMatches.length) || 0)]);
      if (sb.manual_checked_at) simbadMetaRows.push(["完成时间", esc(fmtTime(sb.manual_checked_at) || sb.manual_checked_at)]);
      if (bm && bm.elapsed_sec !== null && bm.elapsed_sec !== undefined) simbadMetaRows.push(["云端耗时", `${fmtNum(bm.elapsed_sec, 1)} s`]);
      if (Array.isArray(sb.warnings) && sb.warnings.length) simbadMetaRows.push(["部分信息警告", `<span class="hint err">${esc(sb.warnings.join("；"))}</span>`]);
    }
  }

  const alerceRows = [];
  if (ac && ac.checked) {
    const ao = alZtf && alZtf.object && typeof alZtf.object === "object" ? alZtf.object : null;
    if (alZtf) {
      if (alZtf.found) {
        alerceRows.push(["ZTF 对象", `<strong class="mono">${esc(alZtf.oid || objectId)}</strong>${ao ? ` · ndethist=${esc(candVal(ao.ndethist))} · ncovhist=${esc(candVal(ao.ncovhist))} · ndet=${esc(candVal(ao.ndet))}` : ""}`]);
        if (ao) {
          const firstT = candMjdUtc(ao.firstmjd);
          const lastT = candMjdUtc(ao.lastmjd);
          if (firstT || lastT) alerceRows.push(["首次 / 最近探测（UTC）", `<span class="mono">${esc(firstT || "—")} → ${esc(lastT || "—")}</span>`]);
          if (ao.meanra !== null && ao.meanra !== undefined && ao.meandec !== null && ao.meandec !== undefined) alerceRows.push(["ALeRCE 平均坐标", `<span class="mono">RA ${fmtNum(ao.meanra, 6)}° · Dec ${fmtNum(ao.meandec, 6)}°</span>`]);
        }
        alerceRows.push(["探测 / 未探测 / 强制测光", `${Number(alZtf.n_detections) || 0} 条探测 · ${Number(alZtf.n_non_detections) || 0} 条未探测 · ${Number(alZtf.n_forced_photometry) || 0} 条 forced photometry`]);
        const ld = alZtf.last_detection;
        if (ld) alerceRows.push(["ALeRCE 最新探测", `<span class="mono">${esc(candMjdUtc(ld.mjd) || "—")}</span> · fid=${esc(candVal(ld.fid))} · magpsf=${fmtNum(ld.magpsf, 3)} ± ${fmtNum(ld.sigmapsf, 3)}${ld.magpsf_corr !== null && ld.magpsf_corr !== undefined ? ` · corr=${fmtNum(ld.magpsf_corr, 3)}` : ""}${ld.drb !== null && ld.drb !== undefined ? ` · drb=${fmtNum(ld.drb, 3)}` : ""}`]);
        const ln = alZtf.last_non_detection;
        if (ln) alerceRows.push(["ALeRCE 最新未探测", `<span class="mono">${esc(candMjdUtc(ln.mjd) || "—")}</span> · fid=${esc(candVal(ln.fid))} · diffmaglim=${fmtNum(ln.diffmaglim, 2)}`]);
        const lf = alZtf.last_forced_photometry;
        if (lf) alerceRows.push(["ALeRCE 最新强制测光", `<span class="mono">${esc(candMjdUtc(lf.mjd) || "—")}</span> · fid=${esc(candVal(lf.fid))} · mag=${fmtNum(lf.mag, 3)} ± ${fmtNum(lf.e_mag, 3)}${lf.mag_corr !== null && lf.mag_corr !== undefined ? ` · mag_corr=${fmtNum(lf.mag_corr, 3)} ± ${fmtNum(lf.e_mag_corr, 3)}` : ""}${lf.dubious ? " · dubious" : ""}`]);
      } else {
        alerceRows.push(["ZTF 对象", '<span class="hint">ALeRCE 未找到该 ZTF 对象。</span>']);
      }
      if (Array.isArray(alZtf.errors) && alZtf.errors.length) alerceRows.push(["ZTF 部分错误", `<span class="hint err">${esc(alZtf.errors.join("；"))}</span>`]);
    }
    if (alLsst) {
      if (alLsst.ok) {
        const n = Number(alLsst.n_objects) || 0;
        alerceRows.push(["LSST 锥形搜索", `${n} 个对象（半径 ${fmtNum(alLsst.radius_arcsec, 0)}″${alLsst.total !== null && alLsst.total !== undefined ? `，total=${esc(candVal(alLsst.total))}` : ""}）`]);
      } else {
        alerceRows.push(["LSST 锥形搜索", `<span class="hint err">失败：${esc(alLsst.error || "未知错误")}</span>`]);
      }
    }
    if (ac.source) alerceRows.push(["数据来源", esc(ac.source)]);
    if (ac.checked_at) alerceRows.push(["查询完成时间", esc(fmtTime(ac.checked_at) || ac.checked_at)]);
    if (ac.elapsed_sec !== null && ac.elapsed_sec !== undefined) alerceRows.push(["查询耗时", `${fmtNum(ac.elapsed_sec, 1)} s`]);
    if (ac.manual_requested_by) alerceRows.push(["最近提交人", esc(ac.manual_requested_by)]);
  }

  const alerceChartHtml = ac && ac.checked && alZtf ? alerceLightcurveShell(alZtf) : "";

  const alerceDetections = Array.isArray(alZtf && alZtf.detections) ? alZtf.detections : [];
  let alerceDetHtml = "";
  if (alerceDetections.length) {
    const rows = alerceDetections.slice().reverse().slice(0, 30).map((d) => `<tr>
      <td class="mono">${fmtNum(d.mjd, 5)}</td>
      <td class="mono">${esc(candMjdUtc(d.mjd) || "—")}</td>
      <td>${esc(candVal(d.fid))}</td>
      <td class="mono">${fmtNum(d.magpsf, 2)} ± ${fmtNum(d.sigmapsf, 3)}</td>
      <td class="mono">${fmtNum(d.magpsf_corr, 3)}</td>
      <td class="mono">${fmtNum(d.diffmaglim, 2)}</td>
      <td class="mono">${fmtNum(d.rb, 3)}</td>
      <td class="mono">${fmtNum(d.drb, 3)}</td>
      <td>${esc(candVal(d.isdiffpos))}</td>
      <td class="mono">${esc(d.candid || "—")}</td>
    </tr>`).join("");
    alerceDetHtml = `<h4 class="cand-subhead">ALeRCE ZTF 探测记录（最新在前，显示 ${Math.min(30, alerceDetections.length)} 条 / 共 ${Number(alZtf.n_detections) || alerceDetections.length} 条）</h4>
      <div class="cand-table-wrap"><table class="cand-table">
        <thead><tr><th>MJD</th><th>UTC 时间</th><th>fid</th><th>magpsf ± sigmapsf</th><th>magpsf_corr</th><th>diffmaglim</th><th>rb</th><th>drb</th><th>isdiffpos</th><th>candid</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  }

  const alerceNots = Array.isArray(alZtf && alZtf.non_detections) ? alZtf.non_detections : [];
  let alerceNotHtml = "";
  if (alerceNots.length) {
    const rows = alerceNots.slice().reverse().slice(0, 20).map((d) => `<tr>
      <td class="mono">${fmtNum(d.mjd, 5)}</td>
      <td class="mono">${esc(candMjdUtc(d.mjd) || "—")}</td>
      <td>${esc(candVal(d.fid))}</td>
      <td class="mono">${fmtNum(d.diffmaglim, 2)}</td>
    </tr>`).join("");
    alerceNotHtml = `<h4 class="cand-subhead">ALeRCE ZTF 未探测记录（最新在前，显示 ${Math.min(20, alerceNots.length)} 条 / 共 ${Number(alZtf.n_non_detections) || alerceNots.length} 条）</h4>
      <div class="cand-table-wrap"><table class="cand-table">
        <thead><tr><th>MJD</th><th>UTC 时间</th><th>fid</th><th>diffmaglim</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  }

  const alerceFps = Array.isArray(alZtf && alZtf.forced_photometry) ? alZtf.forced_photometry : [];
  let alerceFpHtml = "";
  if (alerceFps.length) {
    const rows = alerceFps.slice().reverse().slice(0, 25).map((p) => `<tr>
      <td class="mono">${fmtNum(p.mjd, 5)}</td>
      <td class="mono">${esc(candMjdUtc(p.mjd) || "—")}</td>
      <td>${esc(candVal(p.fid))}</td>
      <td class="mono">${fmtNum(p.mag, 3)} ± ${fmtNum(p.e_mag, 3)}</td>
      <td class="mono">${fmtNum(p.mag_corr, 3)} ± ${fmtNum(p.e_mag_corr, 3)}</td>
      <td class="mono">${fmtNum(p.e_mag_corr_ext, 3)}</td>
      <td>${esc(candVal(p.isdiffpos))}</td>
      <td>${p.dubious ? "是" : "否"}</td>
      <td class="mono">${esc(p.candid || "—")}</td>
    </tr>`).join("");
    alerceFpHtml = `<h4 class="cand-subhead">ALeRCE ZTF 强制测光（forced photometry，最新在前，显示 ${Math.min(25, alerceFps.length)} 条 / 共 ${Number(alZtf.n_forced_photometry) || alerceFps.length} 条）</h4>
      <div class="cand-table-wrap"><table class="cand-table">
        <thead><tr><th>MJD</th><th>UTC 时间</th><th>fid</th><th>mag ± e_mag</th><th>mag_corr ± e_mag_corr</th><th>e_mag_corr_ext</th><th>isdiffpos</th><th>dubious</th><th>candid</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  }

  const alerceLsstItems = Array.isArray(alLsst && alLsst.items) ? alLsst.items : [];
  let alerceLsstHtml = "";
  if (alerceLsstItems.length) {
    const rows = alerceLsstItems.slice(0, 20).map((o) => `<tr>
      <td class="mono">${esc(o.oid || "—")}</td>
      <td class="mono">${fmtNum(o.meanra, 6)}</td>
      <td class="mono">${fmtNum(o.meandec, 6)}</td>
      <td class="mono">${fmtNum(o.separation_arcsec, 2)}″</td>
      <td class="mono">${esc(candMjdUtc(o.firstmjd) || "—")}</td>
      <td class="mono">${esc(candMjdUtc(o.lastmjd) || "—")}</td>
      <td class="mono">${esc(candVal(o.n_det))} / ${esc(candVal(o.n_forced))} / ${esc(candVal(o.n_non_det))}</td>
      <td>${esc(o.class_name || "—")}</td>
      <td class="mono">${fmtNum(o.probability, 3)}</td>
    </tr>`).join("");
    alerceLsstHtml = `<h4 class="cand-subhead">ALeRCE LSST 半径内对象（按角距排序，显示 ${Math.min(20, alerceLsstItems.length)} / ${alerceLsstItems.length} 个）</h4>
      <div class="cand-table-wrap"><table class="cand-table">
        <thead><tr><th>LSST oid</th><th>RA (°)</th><th>Dec (°)</th><th>角距</th><th>首次探测</th><th>最近探测</th><th>n_det / n_forced / n_non_det</th><th>分类</th><th>概率</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  }
  const alerceUrl = objectId ? `https://alerce.online/object/${encodeURIComponent(objectId)}` : "";

  const fc = a.fink_candidate && typeof a.fink_candidate === "object" && !Array.isArray(a.fink_candidate) ? a.fink_candidate : {};
  const fcEntries = Object.entries(fc);
  const fcHtml = fcEntries.length
    ? `<div class="cand-param-grid">${fcEntries.map(([k, v]) => {
        const label = FINK_CAND_FIELD_LABELS[k] || k;
        return `<div class="cand-param"><span class="cand-param-key">${esc(label)}<em class="mono">${esc(k)}</em></span><strong>${esc(candVal(v))}</strong></div>`;
      }).join("")}</div>`
    : '<p class="hint">本条候选由旧版流水线回传，未保存 Fink 详细候选字段；之后的新查验会自动保存完整候选参数与历史光变。</p>';
  const am = a.alert_meta && typeof a.alert_meta === "object" && !Array.isArray(a.alert_meta) ? a.alert_meta : null;
  const amHtml = am && Object.keys(am).length
    ? candKvRows(Object.entries(am).map(([k, v]) => [k, esc(candVal(v))]))
    : "";

  const prv = Array.isArray(a.prv_candidates) ? a.prv_candidates : [];
  let prvHtml = '<p class="hint">没有保存历史光变 / 探测记录（旧版回传或该警报没有 prv_candidates）。</p>';
  if (prv.length) {
    const rows = prv.map((x) => `<tr>
      <td class="mono">${fmtNum(x.jd, 5)}</td>
      <td class="mono">${esc(candJdUtc(x.jd) || "—")}</td>
      <td>${esc(candVal(x.fid))}</td>
      <td class="mono">${fmtNum(x.magpsf, 2)} ± ${fmtNum(x.sigmapsf, 3)}</td>
      <td class="mono">${fmtNum(x.diffmaglim, 2)}</td>
      <td class="mono">${fmtNum(x.rb, 3)}</td>
      <td>${esc(candVal(x.isdiffpos))}</td>
    </tr>`).join("");
    prvHtml = `<p class="hint">共 ${prv.length} 条历史记录（按时间顺序，最新在最后）。</p>
      <div class="cand-table-wrap"><table class="cand-table cand-prv-table">
        <thead><tr><th>JD</th><th>UTC 时间</th><th>fid</th><th>magpsf ± sigmapsf</th><th>diffmaglim</th><th>rb</th><th>isdiffpos</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  }

  const relatedRows = related.map((x) => {
    const xpl = FINK_PRED_LABELS[x.pred] || [x.pred || "未知", "badge-muted"];
    const isCur = Number(x.alert_id) === alertId;
    const isFalse = String(x.status || "open") === "false_positive";
    const xHref = `/psn-${slug}?alert=${Number(x.alert_id) || 0}`;
    return `<tr class="${isCur ? "is-current" : ""}">
      <td><strong>#${esc(x.alert_id)}</strong>${isCur ? ' <span class="badge badge-muted">当前</span>' : ""}${isFalse ? ' <span class="badge badge-high">已标记假目标</span>' : ""}</td>
      <td>#${esc(x.scan_id !== null && x.scan_id !== undefined ? x.scan_id : "—")}</td>
      <td><span class="badge ${xpl[1]}">${esc(xpl[0])}</span></td>
      <td class="mono">${fmtNum(x.score, 4)}</td>
      <td>${esc(fmtTime(x.created_at) || "—")}</td>
      <td>${isCur ? "—" : `<a href="${esc(xHref)}" data-candidate-link data-object-id="${esc(objectId)}" data-alert-id="${esc(x.alert_id)}">切换到此条 →</a>`}</td>
    </tr>`;
  }).join("");

  const scanCard = scan ? `<section class="card" id="cand-sec-scan">
    <h3>所属 Fink 查验 #${esc(scan.id)}</h3>
    ${candKvRows([
      ["警报流 topic", `<span class="mono">${esc(scan.topic || "—")}</span>`],
      ["查验状态", esc(FINK_STATUS_LABELS[scan.status] ? FINK_STATUS_LABELS[scan.status][0] : (scan.status || "—"))],
      ["发起时间", esc(fmtTime(scan.created_at) || "—")],
      ["完成时间", esc(fmtTime(scan.finished_at) || "—")],
      ["ASTER", scan.summary && scan.summary.model ? `${esc(scan.summary.model)}${scan.summary.model_epoch ? `（epoch ${esc(scan.summary.model_epoch)}）` : ""}` : "—"],
      ["本轮统计", scan.summary && scan.summary.returned !== undefined
        ? `收到警报 ${Number(scan.summary.alerts_seen) || 0} 条 · ASTER 候选 ${Number(scan.summary.model_candidates) || 0} 条 · TNS 已知剔除 ${Number(scan.summary.tns_excluded) || 0} 条 · ${/vsx/i.test(scan.summary.gaia_catalog || "") || !scan.summary.gaia_catalog ? "VSX" : "Gaia DR4"} 已知变星剔除 ${Number(scan.summary.gaia_excluded) || 0} 条 · 非已知回传 ${Number(scan.summary.returned) || 0} 条`
        : "—"],
    ])}
  </section>` : "";

  let tnsNavNote = "未核查", tnsNavTone = "muted";
  if (tc || tm) {
    const tnsKnown = !!(tc && tc.known);
    tnsNavNote = `${tm ? "手动" : "自动"}：${tnsKnown ? "已知" : "非已知"}`;
    tnsNavTone = tnsKnown ? "high" : "ok";
  }
  let vsxNavNote = "未核查", vsxNavTone = "muted";
  if (gStatus === "pending") { vsxNavNote = "查询中…"; vsxNavTone = "urgent"; }
  else if (gStatus === "failed") { vsxNavNote = "查询失败"; vsxNavTone = "high"; }
  else if (gStatus === "done" || (gc && gc.checked)) {
    if (gc && gc.variable) { vsxNavNote = "已知变星"; vsxNavTone = "high"; }
    else { vsxNavNote = "非已知"; vsxNavTone = "ok"; }
  }
  let simbadNavNote = "未核查", simbadNavTone = "muted";
  if (bStatus === "pending") { simbadNavNote = "查询中…"; simbadNavTone = "urgent"; }
  else if (bStatus === "failed") { simbadNavNote = "查询失败"; simbadNavTone = "high"; }
  else if (simbadNearest) { simbadNavNote = `命中 ${simbadNearest.main_id || "对象"}`; simbadNavTone = "ok"; }
  else if ((sb && sb.checked) || bStatus === "done") { simbadNavNote = "半径内无对象"; simbadNavTone = "muted"; }
  let alerceNavNote = "未查询", alerceNavTone = "muted";
  if (alStatus === "pending") { alerceNavNote = "查询中…"; alerceNavTone = "urgent"; }
  else if (alStatus === "failed") { alerceNavNote = "查询失败"; alerceNavTone = "high"; }
  else if (ac && ac.checked) {
    if (alZtf && alZtf.found) {
      alerceNavNote = `ZTF ${Number(alZtf.n_detections) || 0} 探测`;
      if (alLsst && alLsst.ok && Number(alLsst.n_objects)) alerceNavNote += ` · LSST ${Number(alLsst.n_objects)}`;
      alerceNavTone = "ok";
    } else { alerceNavNote = "未见 ZTF 对象"; alerceNavTone = "muted"; }
  }
  let galaxyNavNote = "未查询", galaxyNavTone = "muted";
  if (sStatus === "pending") { galaxyNavNote = "查询中…"; galaxyNavTone = "urgent"; }
  else if (sStatus === "failed") { galaxyNavNote = "查询失败"; galaxyNavTone = "high"; }
  else if (galaxyCats.length) {
    const navHits = galaxyCats.filter((c) => c.ok && c.nearest && c.nearest.separation_arcsec !== null && c.nearest.separation_arcsec !== undefined)
      .sort((a, b) => Number(a.nearest.separation_arcsec) - Number(b.nearest.separation_arcsec));
    if (navHits.length) {
      galaxyNavNote = `最近 ${navHits[0].short_name || navHits[0].id} ${fmtNum(navHits[0].nearest.separation_arcsec, 2)}″`;
      galaxyNavTone = "ok";
    } else if (galaxyCats.some((c) => c.ok)) { galaxyNavNote = "半径内无星系"; galaxyNavTone = "muted"; }
    else { galaxyNavNote = "查询失败"; galaxyNavTone = "high"; }
  }
  const candNavLink = (id, label, note = "", tone = "muted") => `<a class="cand-nav-link" href="#${id}" data-cand-nav="${id}"><span class="cand-nav-row"><span class="cand-nav-dot is-${tone}"></span><span class="cand-nav-label">${esc(label)}</span></span>${note ? `<span class="cand-nav-note">${esc(note)}</span>` : ""}</a>`;
  const candSidebarHtml = `
    <aside class="cand-sidebar" aria-label="候选页面导航">
      <div class="cand-sidebar-inner">
        <div class="cand-sidebar-head">页面导航</div>
        <div class="cand-sidebar-group">
          <div class="cand-sidebar-title">概览</div>
          ${candNavLink("cand-sec-images", "候选三视图")}
          ${candNavLink("cand-sec-aster", "ASTER 判断")}
          ${candNavLink("cand-sec-params", "核心观测参数")}
        </div>
        <div class="cand-sidebar-group">
          <div class="cand-sidebar-title">外部核查</div>
          ${candNavLink("cand-sec-tns", "TNS 核查", tnsNavNote, tnsNavTone)}
          ${candNavLink("cand-sec-vsx", `${varLabel} 变星`, vsxNavNote, vsxNavTone)}
          ${candNavLink("cand-sec-simbad", "SIMBAD", simbadNavNote, simbadNavTone)}
          ${candNavLink("cand-sec-alerce", "ALeRCE / LSST", alerceNavNote, alerceNavTone)}
          ${candNavLink("cand-sec-galaxy", "宿主星系", galaxyNavNote, galaxyNavTone)}
        </div>
        <div class="cand-sidebar-group">
          <div class="cand-sidebar-title">数据与记录</div>
          ${scan ? candNavLink("cand-sec-scan", "所属查验", `#${scan.id}`, "muted") : ""}
          ${candNavLink("cand-sec-fink", "Fink 详细参数")}
          ${candNavLink("cand-sec-history", "历史光变", prv.length ? `${prv.length} 条` : "无", "muted")}
          ${candNavLink("cand-sec-related", "其他回传记录", related.length ? `${related.length} 条` : "无", "muted")}
          ${candNavLink("cand-sec-json", "完整回传 JSON")}
        </div>
        <a href="#cand-top" class="cand-sidebar-top" data-cand-nav="cand-top">↑ 回到顶部</a>
      </div>
    </aside>`;

  root.innerHTML = `
    <div class="cand-page">
      <section class="card highlight cand-header" id="cand-top">
        <div class="cand-topbar">
          <button class="btn btn-ghost cand-back" type="button">← 返回 Fink 查验</button>
          <div class="cand-top-actions">
            <button id="cand-archive-btn" class="btn btn-ghost" type="button" ${archived ? "disabled" : ""}>${archived ? "已在档案夹" : "加入档案夹"}</button>
            <button id="cand-copy-link" class="btn btn-ghost" type="button">复制页面链接</button>
            ${url ? `<a class="btn btn-ghost" href="${esc(url)}" target="_blank" rel="noopener">Fink Portal ↗</a>` : ""}
          </div>
        </div>
        <div class="cand-title-row">
          <div class="cand-title-main">
            <div class="cand-eyebrow">FINK 候选详情 · CASCN 超新星查验</div>
            <h2 class="cand-title">${esc(objectId)}</h2>
            <div class="cand-badge-line">
              <span class="badge ${pl[1]}">${esc(pl[0])}</span>
              ${labelCorrected ? `<span class="badge badge-muted">已人工更正（原 ${esc(origPl[0])}）</span>` : ""}
              ${archived ? '<span class="badge badge-high">已在档案夹</span>' : ""}
              <span class="badge badge-muted">ASTER 置信度 ${fmtNum(a.score, 4)}</span>
              ${tnsBadge}
              ${gaiaBadge}
              ${simbadBadge}
              ${alerceBadge}
              ${alertStatus === "false_positive" ? '<span class="badge badge-high">已标记为假目标</span>' : ""}
            </div>
            <p class="meta cand-page-url mono">${esc(location.origin + `/psn-${slug}${alertId ? `?alert=${alertId}` : ""}`)}</p>
          </div>
          <div class="cand-id-chip"><span>回传记录</span><strong>#${esc(alertId || "—")}</strong></div>
        </div>
        ${summaryStrip ? `<div class="cand-summary-strip">${summaryStrip}</div>` : ""}
        <p class="meta cand-header-meta">回传时间：${esc(fmtTime(a.created_at) || "—")}${scan ? ` · 所属查验 #${esc(scan.id)}` : ""}${a.candid ? ` · candid ${esc(a.candid)}` : ""}</p>
      </section>

      ${candSidebarHtml}

      <section class="card" id="cand-sec-images">
        <h3>候选三视图</h3>
        ${a.image_url
          ? `<div class="fink-triplet-wrap cand-triplet-wrap"><img class="fink-triplet" src="${esc(a.image_url)}" alt="${esc(objectId)} 三视图：Science / Template / Difference" /></div>
             <p class="hint">从左到右：Science（ZTF 科学帧） / Template（参考模板） / Difference（差分图）。图片由 Fink 候选警报的 cutout 渲染。</p>`
          : '<p class="hint">本条记录没有保存三视图（渲染失败或旧记录）。</p>'}
      </section>

      <section class="card" id="cand-sec-aster">
        <h3>ASTER 判断</h3>
        ${candProbGrid(p)}
        ${candKvRows([
          ["ASTER 原始预测", `<span class="badge ${origPl[1]}">${esc(origPl[0])}</span>`],
          ["当前生效标签", `<span class="badge ${pl[1]}">${esc(pl[0])}</span>${labelCorrected ? ` <span class="hint">人工更正${a.label_corrected_by ? ` · 由 ${esc(a.label_corrected_by)}` : ""}${a.label_corrected_at ? ` · ${esc(fmtTime(a.label_corrected_at) || a.label_corrected_at)}` : ""}</span>` : ""}`],
          ["ASTER 置信度（最高概率）", fmtNum(a.score, 4)],
          ["预测类别索引", esc(candVal(a.pred_index))],
          ["Fink 原始分类（v:classification）", esc(a.fink_classification || "—")],
          ["警报流 topic", `<span class="mono">${esc(a.topic || "—")}</span>`],
          ["candid", `<span class="mono">${esc(a.candid || "—")}</span>`],
        ])}
        <div class="cand-action-row cand-label-row">
          <label class="cand-inline-label">更正候选标签
            <select id="cand-label-select" class="cand-label-select">${finkPredOptionsHtml(a.pred || "")}</select>
          </label>
          <button id="cand-label-save" class="btn btn-primary btn-small" type="button">保存标签</button>
          ${labelCorrected ? '<button id="cand-label-reset" class="btn btn-small btn-ghost" type="button">恢复原始标签</button>' : ""}
          <span class="hint">${labelCorrected ? `原始 ASTER 标签：${esc(origPl[0])}${a.label_corrected_by ? ` · 由 ${esc(a.label_corrected_by)} 更正` : ""}` : "人工更正会保留原始 ASTER 标签与更正记录。"}</span>
        </div>
        <p class="hint">ASTER 四分类概率由 Fink 候选警报经 ASTER 模型计算：bogus / SN / variable / TDE。只有 TNS 与 VSX（旧记录为 Gaia DR4）均未知的 SN / 变星 / TDE 才回传到「待处理警报」；自动或手动核查命中的已知目标会进入档案夹。</p>
      </section>

      <section class="card" id="cand-sec-params">
        <h3>核心观测参数</h3>
        ${candKvRows([
          ["objectId", `<span class="mono">${esc(objectId)}</span>`],
          ["candid", `<span class="mono">${esc(a.candid || "—")}</span>`],
          ["赤经 RA（度）", `<span class="mono">${a.ra !== null && a.ra !== undefined ? fmtNum(a.ra, 6) + "°" : "—"}</span>`],
          ["赤纬 Dec（度）", `<span class="mono">${a.dec !== null && a.dec !== undefined ? fmtNum(a.dec, 6) + "°" : "—"}</span>`],
          ["时分秒坐标", esc(coordHms || "—")],
          ["儒略日 JD", `<span class="mono">${a.jd !== null && a.jd !== undefined ? fmtNum(a.jd, 5) : "—"}</span>`],
          ["UTC 观测时间", `<span class="mono">${esc(jdUtc || "—")}</span>`],
          ["magpsf / sigmapsf", a.magpsf !== null && a.magpsf !== undefined ? `<span class="mono">${fmtNum(a.magpsf, 3)} ± ${fmtNum(a.sigmapsf, 4)}</span>` : "—"],
          ["distnr（距最近参考源，″）", a.distnr !== null && a.distnr !== undefined ? `<span class="mono">${fmtNum(a.distnr, 3)}″</span>` : "—"],
          ["Fink 分类", esc(a.fink_classification || "—")],
          ["Fink Portal", url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a>` : "—"],
        ])}
      </section>

      <section class="card" id="cand-sec-tns">
        <div class="cand-section-head">
          <div><h3>TNS 已知天体核查</h3><p class="hint">自动核查使用每日公开 CSV；手动按钮直接调用 TNS API（坐标搜索 + 内部名搜索，并拉取对象详情）。</p></div>
          ${tnsBadge}
        </div>
        <h4 class="cand-subhead">自动核查结果</h4>
        ${tc ? candKvRows(tnsAutoRows) : '<p class="hint">尚无 TNS 自动核查记录。</p>'}
        ${tm ? `<h4 class="cand-subhead">手动核查结果</h4>${candKvRows(tnsManualRows)}${candTnsMatchesHtml(tm.matches)}` : ""}
        <div class="cand-action-row">
          <label class="cand-inline-label">匹配半径 <input id="cand-tns-radius" class="cand-radius-input" type="number" min="1" max="120" step="1" value="${tm && tm.radius_arcsec ? Number(tm.radius_arcsec) : 30}"> 角秒</label>
          <button id="cand-tns-btn" class="btn btn-primary" type="button">手动查询 TNS（API）</button>
        </div>
      </section>

      <section class="card" id="cand-sec-vsx">
        <div class="cand-section-head">
          <div><h3>${esc(varLabel)} 已知变星核查</h3><p class="hint">${gcIsVsx
            ? '变星核查使用 <strong>AAVSO VSX</strong>（经 HEASARC <span class="mono">aavsovsx</span> VO 锥形搜索，AAVSO VSX 镜像）；返回半径内所有 VSX 变星（名称、变星类型、周期、最大亮度星等、光谱型、参考文献），手动查询由公开仓库 GitHub Action 执行。'
            : '本条记录来自旧版 Gaia DR4 核查（<span class="mono">gaiadr4.gaia_source</span>）；新查询已改用 AAVSO VSX。'}</p></div>
          ${gaiaBadge}
        </div>
        <h4 class="cand-subhead">自动核查结果</h4>
        ${gc ? candKvRows(gaiaAutoRows) : `<p class="hint">尚无 ${esc(varLabel)} 自动核查记录。</p>`}
        ${gaiaManualRows.length ? `<h4 class="cand-subhead">手动查询</h4>${candKvRows(gaiaManualRows)}` : ""}
        ${gStatus === "pending" ? `<div class="cand-pending-box"><span class="cand-spinner"></span> 已通过 GitHub Action 向 AAVSO VSX（HEASARC aavsovsx）提交锥形搜索，结果返回后页面会自动刷新（每 4 秒轮询，最多约 5 分钟）。</div>` : ""}
        ${Array.isArray(gc && gc.matches) && gc.matches.length ? (gcIsVsx ? candVsxMatchesHtml(gc.matches) : candGaiaMatchesHtml(gc.matches)) : (gStatus === "done" ? (gcIsVsx ? candVsxMatchesHtml([]) : candGaiaMatchesHtml([])) : (gc && gc.checked ? `<p class="hint">自动核查只保存了最近源摘要；点击下方「手动查询 ${esc(varLabel)}」可列出半径内的全部结果。</p>` : ""))}
        <div class="cand-action-row">
          <label class="cand-inline-label">锥形半径 <input id="cand-gaia-radius" class="cand-radius-input" type="number" min="2" max="120" step="1" value="${gc && gc.manual_radius_arcsec ? Number(gc.manual_radius_arcsec) : (gc && gc.radius_arcsec ? Number(gc.radius_arcsec) : 30)}"> 角秒</label>
          <button id="cand-gaia-btn" class="btn" type="button" ${gStatus === "pending" ? "disabled" : ""}>${gStatus === "pending" ? `${esc(varLabel)} 查询中…` : `手动查询 ${esc(varLabel)}`}</button>
          <span class="hint">点击后由公开仓库 GitHub Action 从 GitHub runner 查询 AAVSO VSX 并回传结果。</span>
        </div>
      </section>

      <section class="card" id="cand-sec-simbad">
        <div class="cand-section-head">
          <div><h3>SIMBAD 天体识别与交叉证认</h3><p class="hint">通过 <strong>CDS SIMBAD TAP</strong>（CfA Harvard / IDIA 镜像）对候选位置做锥形搜索，返回半径内目标的 SIMBAD 主名、天体类型、角距、红移 / 视向速度、光谱型、形态类型、别名标识符、星等与文献引用数；手动查询由公开仓库 GitHub Action 在 GitHub runner 执行并回传。</p></div>
          ${simbadBadge}
        </div>
        ${simbadRows.length
          ? `<h4 class="cand-subhead">最近 SIMBAD 对象</h4>${candKvRows(simbadRows)}`
          : (sb && sb.checked ? '<p class="hint">搜索半径内未找到 SIMBAD 对象。</p>' : '<p class="hint">尚未查询 SIMBAD。</p>')}
        ${simbadMetaRows.length ? `<h4 class="cand-subhead">查询记录</h4>${candKvRows(simbadMetaRows)}` : ""}
        ${sb && sb.checked ? candSimbadMatchesHtml(simbadMatches, simbadNearest) : ""}
        ${bStatus === "pending" ? `<div class="cand-pending-box"><span class="cand-spinner"></span> 已通过 GitHub Action 向 SIMBAD TAP 提交锥形搜索，结果返回后页面会自动刷新（每 4 秒轮询，最多约 5 分钟）。</div>` : ""}
        <div class="cand-action-row">
          <label class="cand-inline-label">搜索半径 <input id="cand-simbad-radius" class="cand-radius-input" type="number" min="5" max="300" step="5" value="${sb && sb.manual_radius_arcsec ? Number(sb.manual_radius_arcsec) : (sb && sb.radius_arcsec ? Number(sb.radius_arcsec) : 60)}"> 角秒</label>
          <button id="cand-simbad-btn" class="btn" type="button" ${bStatus === "pending" ? "disabled" : ""}>${bStatus === "pending" ? "SIMBAD 查询中…" : "手动查询 SIMBAD"}</button>
          <span class="hint">默认 60″，可设 5–300″；附近无近距离对象时可放大到 300″ 查看邻近星系。</span>
        </div>
      </section>

      <section class="card" id="cand-sec-alerce">
        <div class="cand-section-head">
          <div><h3>ALeRCE 光变与 LSST 交叉核查</h3><p class="hint">通过 <strong>ALeRCE 公共 HTTP API</strong> 查询 ZTF 对象摘要（<span class="mono">api.alerce.online/ztf/v1</span>）、探测 / 未探测 / v2 forced photometry，并按候选坐标对 LSST 多巡天对象做锥形搜索（<span class="mono">api-lsst.alerce.online</span>）；由站点 Worker 在服务端直接请求 ALeRCE，目前公共接口无需 API Key。</p></div>
          ${alerceBadge}
        </div>
        ${ac && ac.checked ? candKvRows(alerceRows) : '<p class="hint">尚未查询 ALeRCE。点击下方按钮获取 ALeRCE 的 ZTF 光变与 LSST 交叉匹配结果。</p>'}
        ${alerceChartHtml}
        ${alerceDetHtml}
        ${alerceNotHtml}
        ${alerceFpHtml}
        ${alerceLsstHtml}
        ${alStatus === "pending" ? `<div class="cand-pending-box"><span class="cand-spinner"></span> 正在通过 Worker 查询 ALeRCE ZTF / LSST API，页面稍后自动刷新…</div>` : ""}
        ${alStatus === "failed" && ac && ac.manual_error ? `<p class="hint err">最近一次 ALeRCE 查询失败：${esc(ac.manual_error)}</p>` : ""}
        <div class="cand-action-row">
          <label class="cand-inline-label">LSST 锥形半径 <input id="cand-alerce-radius" class="cand-radius-input" type="number" min="10" max="1800" step="10" value="${ac && ac.manual_radius_arcsec ? Number(ac.manual_radius_arcsec) : (ac && ac.radius_arcsec ? Number(ac.radius_arcsec) : 300)}"> 角秒</label>
          <button id="cand-alerce-btn" class="btn" type="button" ${alStatus === "pending" ? "disabled" : ""}>${alStatus === "pending" ? "ALeRCE 查询中…" : "查询 ALeRCE"}</button>
          ${alerceUrl ? `<a class="btn btn-ghost" href="${esc(alerceUrl)}" target="_blank" rel="noopener">ALeRCE 对象页 ↗</a>` : ""}
          <span class="hint">ZTF 对象、探测/未探测与强制测光随按钮同步查询；LSST 半径默认 300″，可设 10–1800″。</span>
        </div>
      </section>

      <section class="card" id="cand-sec-galaxy">
        <div class="cand-section-head">
          <div><h3>宿主星系多星表查询（SDSS / NED / Pan-STARRS1 / 2MASS XSC）</h3><p class="hint">一次查询并行检索四个独立星系星表：<strong>SDSS DR18 Galaxy</strong>（SkyServer 累积成像天区，星等、形态、Photo-z、SpecObj 光谱红移）、<strong>NED</strong>（NEDTAP 星系目录，红移与距离/分类记录）、<strong>Pan-STARRS1 DR2</strong>（MAST/GSSS VO 锥形搜索，QualityFlag 扩展源）、<strong>2MASS XSC</strong>（IRSA 全天近红外扩展源星表，J/H/Ks 星等与等照度半径）。各星表独立返回最近星系、角距与参数，查询由公开仓库 GitHub Action 执行并回传。</p></div>
          ${sdssBadge}
        </div>
        ${galaxyCats.length
          ? `${candGalaxySummaryHtml(galaxyCats)}
             ${galaxyCats.map((c) => candGalaxyCatalogBlockHtml(c)).join("")}`
          : `<p class="hint">${sStatus === "done" ? "查询完成，但没有可显示的星表结果。" : "尚未查询宿主星系。"}</p>`}
        ${sm && sm.n_catalogs_ok !== undefined ? `<p class="hint" style="margin-top:8px">本次共查询 ${Number(sm.n_catalogs) || galaxyCats.length} 个星表，成功 ${Number(sm.n_catalogs_ok) || 0} 个；查询半径 ${sc && sc.radius_arcsec !== undefined ? fmtNum(sc.radius_arcsec, 0) : "—"}″ · 完成时间 ${esc(fmtTime(sm.checked_at) || sm.checked_at || "—")}${sm.elapsed_sec !== null && sm.elapsed_sec !== undefined ? ` · 云端耗时 ${fmtNum(sm.elapsed_sec, 1)} s` : ""}。</p>` : ""}
        ${sStatus === "pending" ? `<div class="cand-pending-box"><span class="cand-spinner"></span> 已通过 GitHub Action 向 SDSS / NED / Pan-STARRS1 / 2MASS XSC 提交宿主星系锥形搜索，结果返回后页面会自动刷新（每 4 秒轮询，最多约 5 分钟）。</div>` : ""}
        <div class="cand-action-row">
          <label class="cand-inline-label">搜索半径 <input id="cand-sdss-radius" class="cand-radius-input" type="number" min="5" max="120" step="5" value="${sc && sc.manual_radius_arcsec ? Number(sc.manual_radius_arcsec) : (sc && sc.radius_arcsec ? Number(sc.radius_arcsec) : 30)}"> 角秒</label>
          <button id="cand-sdss-btn" class="btn" type="button" ${sStatus === "pending" ? "disabled" : ""}>${sStatus === "pending" ? "多星表查询中…" : "查询多星表最近星系"}</button>
          <span class="hint">返回每个星表最近的星系及详细参数（最多显示半径内前 10 个候选）。</span>
        </div>
      </section>

      ${scanCard}

      <section class="card" id="cand-sec-fink">
        <h3>Fink 候选详细参数</h3>
        ${amHtml ? `<h4 class="cand-subhead">警报元信息</h4>${amHtml}` : ""}
        <h4 class="cand-subhead">候选参数（fink_candidate）</h4>
        ${fcHtml}
      </section>

      <section class="card" id="cand-sec-history">
        <h3>历史光变 / 探测记录</h3>
        ${prvHtml}
      </section>

      <section class="card" id="cand-sec-related">
        <h3>同对象其他回传记录</h3>
        ${related.length ? `<div class="cand-table-wrap"><table class="cand-table">
          <thead><tr><th>回传记录</th><th>查验</th><th>预测类型</th><th>置信度</th><th>回传时间</th><th>操作</th></tr></thead>
          <tbody>${relatedRows}</tbody>
        </table></div>` : '<p class="hint">暂无其他回传记录。</p>'}
      </section>

      <section class="card" id="cand-sec-json">
        <details class="cand-json-details">
          <summary>完整回传 JSON（供核查 / 复制）</summary>
          <pre class="cand-json">${esc(JSON.stringify(a, null, 2))}</pre>
        </details>
      </section>
    </div>`;

  $$(".cand-back", root).forEach((b) => b.addEventListener("click", () => switchView("fink")));
  const copyBtn = $("#cand-copy-link", root);
  if (copyBtn) {
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(location.href);
        toast("页面链接已复制", "ok");
      } catch {
        toast("复制失败，请手动复制地址栏链接", "err");
      }
    });
  }
  const tnsBtn = $("#cand-tns-btn", root);
  if (tnsBtn) {
    tnsBtn.addEventListener("click", async () => {
      const radiusEl = $("#cand-tns-radius", root);
      const radius = Number(radiusEl && radiusEl.value) || 30;
      tnsBtn.disabled = true;
      tnsBtn.textContent = "正在查询 TNS…";
      const res = await api(`/api/fink/alerts/${alertId}/tns-check`, {
        method: "POST",
        body: { radius_arcsec: radius },
      });
      if (!res.ok) toast(res.data.message || "TNS 查询失败", "err");
      else toast(res.data.tns_check && res.data.tns_check.known ? "TNS 查询完成：发现已知天体" : "TNS 查询完成：未见已知天体", res.data.tns_check && res.data.tns_check.known ? "err" : "ok");
      await renderFinkCandidate(root);
    });
  }
  const gaiaBtn = $("#cand-gaia-btn", root);
  if (gaiaBtn) {
    gaiaBtn.addEventListener("click", async () => {
      const radiusEl = $("#cand-gaia-radius", root);
      const radius = Number(radiusEl && radiusEl.value) || 30;
      gaiaBtn.disabled = true;
      gaiaBtn.textContent = "正在提交 VSX 查询…";
      const res = await api(`/api/fink/alerts/${alertId}/vsx-check`, {
        method: "POST",
        body: { radius_arcsec: radius },
      });
      if (!res.ok) toast(res.data.message || "启动 VSX 变星查询失败", "err");
      else toast(res.data.message || "已提交 VSX 变星查询", "ok");
      await renderFinkCandidate(root);
    });
  }
  const sdssBtn = $("#cand-sdss-btn", root);
  if (sdssBtn) {
    sdssBtn.addEventListener("click", async () => {
      const radiusEl = $("#cand-sdss-radius", root);
      const radius = Number(radiusEl && radiusEl.value) || 30;
      sdssBtn.disabled = true;
      sdssBtn.textContent = "正在提交多星表查询…";
      const res = await api(`/api/fink/alerts/${alertId}/sdss-check`, {
        method: "POST",
        body: { radius_arcsec: radius },
      });
      if (!res.ok) toast(res.data.message || "启动多星表宿主星系查询失败", "err");
      else toast(res.data.message || "已提交多星表宿主星系查询", "ok");
      await renderFinkCandidate(root);
    });
  }
  const simbadBtn = $("#cand-simbad-btn", root);
  if (simbadBtn) {
    simbadBtn.addEventListener("click", async () => {
      const radiusEl = $("#cand-simbad-radius", root);
      const radius = Number(radiusEl && radiusEl.value) || 60;
      simbadBtn.disabled = true;
      simbadBtn.textContent = "正在提交 SIMBAD 查询…";
      const res = await api(`/api/fink/alerts/${alertId}/simbad-check`, {
        method: "POST",
        body: { radius_arcsec: radius },
      });
      if (!res.ok) toast(res.data.message || "启动 SIMBAD 查询失败", "err");
      else toast(res.data.message || "已提交 SIMBAD 查询", "ok");
      await renderFinkCandidate(root);
    });
  }
  const labelSelect = $("#cand-label-select", root);
  const labelSave = $("#cand-label-save", root);
  if (labelSave && alertId) {
    labelSave.addEventListener("click", async () => {
      const pred = labelSelect ? labelSelect.value : "";
      if (!pred) return;
      labelSave.disabled = true;
      labelSave.textContent = "保存中…";
      const res = await api(`/api/fink/alerts/${alertId}/label`, { method: "POST", body: { pred } });
      if (!res.ok) {
        toast(res.data.message || "更正标签失败，请重试", "err");
        labelSave.disabled = false;
        labelSave.textContent = "保存标签";
        return;
      }
      toast(res.data.message || "候选标签已更新", "ok");
      await renderFinkCandidate(root);
    });
  }
  const labelReset = $("#cand-label-reset", root);
  if (labelReset && alertId) {
    labelReset.addEventListener("click", async () => {
      const orig = a.pred_original || "";
      if (!orig) return;
      labelReset.disabled = true;
      const res = await api(`/api/fink/alerts/${alertId}/label`, { method: "POST", body: { pred: orig } });
      if (!res.ok) {
        toast(res.data.message || "恢复原始标签失败", "err");
        labelReset.disabled = false;
        return;
      }
      toast(res.data.message || "已恢复原始 ASTER 标签", "ok");
      await renderFinkCandidate(root);
    });
  }
  const archiveBtn = $("#cand-archive-btn", root);
  if (archiveBtn && alertId && !archived) {
    archiveBtn.addEventListener("click", async () => {
      archiveBtn.disabled = true;
      archiveBtn.textContent = "加入中…";
      const res = await api("/api/fink/archive", { method: "POST", body: { alert_id: alertId } });
      if (!res.ok) {
        toast(res.data.message || "加入档案夹失败，请重试", "err");
        archiveBtn.disabled = false;
        archiveBtn.textContent = "加入档案夹";
        return;
      }
      toast(res.data.already ? "该目标已在档案夹中" : "已加入档案夹", "ok");
      await renderFinkCandidate(root);
    });
  }
  bindAlerceLightcurve(root, alZtf);
  const alerceBtn = $("#cand-alerce-btn", root);
  if (alerceBtn) {
    alerceBtn.addEventListener("click", async () => {
      const radiusEl = $("#cand-alerce-radius", root);
      const radius = Number(radiusEl && radiusEl.value) || 300;
      alerceBtn.disabled = true;
      alerceBtn.textContent = "正在查询 ALeRCE…";
      const res = await api(`/api/fink/alerts/${alertId}/alerce-check`, {
        method: "POST",
        body: { radius_arcsec: radius },
      });
      if (!res.ok) toast(res.data.message || "ALeRCE 查询失败", "err");
      else toast(res.data.message || "ALeRCE 查询完成", "ok");
      await renderFinkCandidate(root);
    });
  }
  if (gStatus === "pending" || sStatus === "pending" || bStatus === "pending" || alStatus === "pending") {
    scheduleCandidatePolling(slug, alertId, gStatus === "pending", sStatus === "pending", bStatus === "pending", alStatus === "pending");
  }

  const candNavLinks = $$(".cand-nav-link, .cand-sidebar-top", root);
  const candNavSections = $$(".cand-nav-link", root).map((a) => document.getElementById(a.dataset.candNav)).filter(Boolean);
  if (candNavLinks.length) {
    const setActiveNav = (id) => {
      candNavLinks.forEach((link) => link.classList.toggle("is-active", link.dataset.candNav === id));
    };
    candNavLinks.forEach((link) => {
      link.addEventListener("click", (ev) => {
        ev.preventDefault();
        const id = link.dataset.candNav;
        const target = id === "cand-top" ? root.querySelector("#cand-top") : document.getElementById(id);
        if (!target) return;
        target.scrollIntoView({ behavior: "smooth", block: "start" });
        setActiveNav(id === "cand-top" ? (candNavSections[0] ? candNavSections[0].id : "") : id);
      });
    });
    if (candNavSections.length) {
      let rafId = 0;
      const updateActiveNav = () => {
        let cur = candNavSections[0].id;
        for (const sec of candNavSections) {
          if (sec.getBoundingClientRect().top <= 130) cur = sec.id;
          else break;
        }
        setActiveNav(cur);
      };
      candNavScrollHandler = () => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => { rafId = 0; updateActiveNav(); });
      };
      window.addEventListener("scroll", candNavScrollHandler, { passive: true });
      updateActiveNav();
    }
  }
}

/* 候选详情页 URL 路由：点击 [data-candidate-link] 走前端路由，支持浏览器前进/后退 */
document.addEventListener("click", (ev) => {
  const el = ev.target && ev.target.closest ? ev.target.closest("[data-candidate-link]") : null;
  if (!el || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button === 1) return;
  ev.preventDefault();
  navigateCandidate(el.dataset.objectId || "", el.dataset.alertId || 0);
});

window.addEventListener("popstate", async () => {
  if (!state.user) return;
  const route = parseCandidatePath();
  if (route) {
    if (state.user.role !== "system") {
      toast("仅超级管理员可以查看 Fink 候选详情", "err");
      history.replaceState({}, "", "/");
      return;
    }
    state.candidate = route;
    state.view = "finkCandidate";
    await renderCandidateView();
  } else if (state.view === "finkCandidate") {
    await switchView("fink");
  }
});

/* ---------- 消息（微信式对话） ---------- */

let chatPollTimer = null;
const CHAT_GROUP_KEY = "group";

function stopChatPolling() {
  if (chatPollTimer) {
    clearInterval(chatPollTimer);
    chatPollTimer = null;
  }
}

function chatConvKey(m, meId) {
  if (m.recipient_id === null || m.recipient_id === undefined) return CHAT_GROUP_KEY;
  const otherId = m.sender_id === meId ? m.recipient_id : m.sender_id;
  return `u:${otherId}`;
}

function parseMsgDate(v) {
  const d = new Date(v);
  return isNaN(d) ? null : d;
}

function sameLocalDay(a, b) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function chatClock(d) {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function fmtChatListTime(v) {
  const d = parseMsgDate(v);
  if (!d) return "";
  const now = new Date();
  if (sameLocalDay(d, now)) return chatClock(d);
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameLocalDay(d, yest)) return "昨天";
  const diff = now.getTime() - d.getTime();
  if (diff >= 0 && diff < 6 * 86400000) {
    return ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][d.getDay()];
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

function fmtChatSepTime(v) {
  const d = parseMsgDate(v);
  if (!d) return "";
  const now = new Date();
  if (sameLocalDay(d, now)) return chatClock(d);
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameLocalDay(d, yest)) return `昨天 ${chatClock(d)}`;
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${chatClock(d)}`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${chatClock(d)}`;
}

function chatReadStorageKey() {
  return `cascn_chat_read_${state.user ? state.user.id : 0}`;
}
function chatReadMap() {
  try {
    const raw = localStorage.getItem(chatReadStorageKey());
    const map = raw ? JSON.parse(raw) : {};
    return map && typeof map === "object" ? map : {};
  } catch {
    return {};
  }
}
function markChatRead(conv) {
  if (!conv || !conv.last) return;
  const map = chatReadMap();
  if ((Number(map[conv.key]) || 0) >= conv.last.id) return;
  map[conv.key] = conv.last.id;
  try {
    localStorage.setItem(chatReadStorageKey(), JSON.stringify(map));
  } catch {
    /* 无痕模式等忽略 */
  }
}
function chatUnread(conv) {
  const readId = Number(chatReadMap()[conv.key] || 0);
  return conv.list.filter((m) => m.sender_id !== state.user.id && m.id > readId).length;
}

function buildChatConversations(messages, members, meId) {
  const map = new Map();
  map.set(CHAT_GROUP_KEY, {
    key: CHAT_GROUP_KEY,
    name: "全体成员",
    sub: "群发 · 所有成员可见",
    isGroup: true,
    avatar: "群",
    tone: "group",
    member: null,
    list: [],
    last: null,
  });
  for (const m of members) {
    if (m.id === meId) continue;
    const display = m.display_name || m.username;
    map.set(`u:${m.id}`, {
      key: `u:${m.id}`,
      name: display,
      sub: `@${m.username}${m.title ? ` · ${m.title}` : ""}`,
      isGroup: false,
      avatar: String(display || "?").trim().slice(0, 1).toUpperCase(),
      tone: `t${Number(m.id) % 6}`,
      member: m,
      list: [],
      last: null,
    });
  }
  const sorted = [...messages].sort((a, b) => a.id - b.id);
  for (const m of sorted) {
    const key = chatConvKey(m, meId);
    let conv = map.get(key);
    if (!conv) {
      const otherId = m.sender_id === meId ? m.recipient_id : m.sender_id;
      const name =
        m.sender_id === meId
          ? m.recipient_name || m.recipient_username || `成员 #${otherId}`
          : m.sender_name || m.sender_username || `成员 #${otherId}`;
      conv = {
        key,
        name,
        sub: otherId ? `成员 #${otherId}` : "",
        isGroup: false,
        avatar: String(name || "?").trim().slice(0, 1).toUpperCase(),
        tone: `t${(Number(otherId) || 0) % 6}`,
        member: null,
        list: [],
        last: null,
      };
      map.set(key, conv);
    }
    conv.list.push(m);
    conv.last = m;
  }
  const arr = [...map.values()];
  arr.sort((a, b) => {
    const ai = a.last ? a.last.id : 0;
    const bi = b.last ? b.last.id : 0;
    if (ai !== bi) return bi - ai;
    if (a.key === CHAT_GROUP_KEY) return -1;
    if (b.key === CHAT_GROUP_KEY) return 1;
    return String(a.name).localeCompare(String(b.name), "zh");
  });
  return arr;
}

async function renderMessages(root) {
  const [mRes, memRes] = await Promise.all([api("/api/messages"), api("/api/members")]);
  if (!mRes.ok) {
    root.innerHTML = '<div class="empty">消息加载失败，请刷新重试。</div>';
    return;
  }
  const members = memRes.data.members || [];
  let messages = mRes.data.messages || [];
  let convs = [];
  let activeKey = state.chatActiveKey || CHAT_GROUP_KEY;

  root.innerHTML = `
    <section class="chat-shell" id="chat-shell">
      <aside class="chat-sidebar">
        <div class="chat-sidebar-head">
          <h3>消息</h3>
          <p class="muted chat-side-sub">私聊与全体成员群发</p>
        </div>
        <div class="chat-conv-list" id="chat-conv-list"></div>
      </aside>
      <section class="chat-main">
        <header class="chat-head">
          <button type="button" class="chat-back" id="chat-back" aria-label="返回会话列表">‹</button>
          <div class="chat-head-text">
            <strong id="chat-title"></strong>
            <span id="chat-sub" class="muted"></span>
          </div>
        </header>
        <div class="chat-messages" id="chat-messages"></div>
        <form class="chat-input-bar" id="chat-form">
          <textarea id="chat-input" rows="1" maxlength="1000" placeholder="输入消息…（Enter 发送，Shift+Enter 换行）" aria-label="消息内容"></textarea>
          <button class="btn btn-primary chat-send-btn" type="submit" id="chat-send-btn">发送</button>
        </form>
      </section>
    </section>`;

  const shell = $("#chat-shell", root);
  const listEl = $("#chat-conv-list", root);
  const msgBox = $("#chat-messages", root);
  const input = $("#chat-input", root);
  const sendForm = $("#chat-form", root);
  const sendBtn = $("#chat-send-btn", root);

  const isMobile = () => window.matchMedia("(max-width: 760px)").matches;
  const chatVisible = () => !isMobile() || shell.classList.contains("chat-open");

  function renderConvList() {
    listEl.innerHTML = convs
      .map((conv) => {
        const last = conv.last;
        let preview = "暂无消息";
        if (last) {
          const mine = last.sender_id === state.user.id;
          const text = String(last.body || "").replace(/\s+/g, " ").trim();
          if (mine) preview = `我：${text}`;
          else if (conv.isGroup) preview = `${last.sender_name || last.sender_username || "成员"}：${text}`;
          else preview = text;
        }
        const unread = chatUnread(conv);
        const timeText = last ? fmtChatListTime(last.created_at) : "";
        return `<button type="button" class="conv-item ${conv.key === activeKey ? "active" : ""}" data-conv="${esc(conv.key)}">
          <div class="chat-avatar conv-avatar avatar-${esc(conv.tone)}">${esc(conv.avatar)}</div>
          <div class="conv-body">
            <div class="conv-top"><span class="conv-name">${esc(conv.name)}</span><span class="conv-time">${esc(timeText)}</span></div>
            <div class="conv-bottom">
              <span class="conv-preview">${esc(preview)}</span>
              ${unread ? `<span class="conv-unread">${unread > 99 ? "99+" : unread}</span>` : ""}
            </div>
          </div>
        </button>`;
      })
      .join("");
    $$("[data-conv]", listEl).forEach((btn) =>
      btn.addEventListener("click", () => openConv(btn.dataset.conv, true))
    );
  }

  function renderChatMessages(forceBottom) {
    const conv = convs.find((c) => c.key === activeKey);
    $("#chat-title", root).textContent = conv ? conv.name : "消息";
    $("#chat-sub", root).textContent = conv ? conv.sub || "" : "";
    if (!conv) {
      msgBox.innerHTML = "";
      return;
    }
    const nearBottom = msgBox.scrollHeight - msgBox.scrollTop - msgBox.clientHeight < 90;
    let html = "";
    if (!conv.list.length) {
      html = `<div class="chat-empty">
        <div class="chat-empty-icon">💬</div>
        <p>${conv.isGroup ? "还没有群发消息，发一条消息通知大家吧" : `还没有和 ${esc(conv.name)} 的聊天记录，发条消息打个招呼吧`}</p>
      </div>`;
    } else {
      let prevDate = null;
      for (const m of conv.list) {
        const mine = m.sender_id === state.user.id;
        const d = parseMsgDate(m.created_at);
        if (!prevDate || !d || d.getTime() - prevDate.getTime() > 5 * 60 * 1000) {
          html += `<div class="chat-time-sep">${esc(fmtChatSepTime(m.created_at))}</div>`;
        }
        if (d) prevDate = d;
        const senderName = mine
          ? state.user.display_name || state.user.username
          : m.sender_name || m.sender_username || "成员";
        const senderId = mine ? state.user.id : m.sender_id;
        const initial = String(senderName || "?").trim().slice(0, 1).toUpperCase();
        const showName = conv.isGroup && !mine;
        html += `<div class="chat-row ${mine ? "mine" : ""}">
          <div class="chat-avatar avatar-t${Number(senderId) % 6}" title="${esc(senderName)}">${esc(initial)}</div>
          <div class="chat-bubble-wrap">
            ${showName ? `<div class="chat-sender-name">${esc(senderName)}</div>` : ""}
            <div class="chat-bubble">${esc(m.body).replace(/\n/g, "<br>")}</div>
          </div>
        </div>`;
      }
    }
    msgBox.innerHTML = html;
    if (forceBottom || nearBottom) msgBox.scrollTop = msgBox.scrollHeight;
  }

  function applyMessages(nextMessages, scrollBottom) {
    messages = nextMessages;
    convs = buildChatConversations(messages, members, state.user.id);
    if (!convs.some((c) => c.key === activeKey)) activeKey = CHAT_GROUP_KEY;
    const activeConv = convs.find((c) => c.key === activeKey);
    if (activeConv && chatVisible()) markChatRead(activeConv);
    renderConvList();
    renderChatMessages(!!scrollBottom);
  }

  function openConv(key, focus) {
    if (!convs.some((c) => c.key === key)) return;
    activeKey = key;
    state.chatActiveKey = key;
    shell.classList.add("chat-open");
    applyMessages(messages, true);
    if (focus && !isMobile() && input) input.focus();
  }

  async function reloadMessages(scrollBottom) {
    const res = await api("/api/messages");
    if (!res.ok) return;
    applyMessages(res.data.messages || [], scrollBottom);
  }

  $("#chat-back", root).addEventListener("click", () => {
    shell.classList.remove("chat-open");
    renderConvList();
  });

  input.addEventListener("input", () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 110)}px`;
  });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      if (typeof sendForm.requestSubmit === "function") sendForm.requestSubmit();
      else sendForm.dispatchEvent(new Event("submit", { cancelable: true }));
    }
  });

  sendForm.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const conv = convs.find((c) => c.key === activeKey);
    if (!conv) return;
    const text = input.value.replace(/\r\n/g, "\n").trim();
    if (!text) {
      toast("消息内容不能为空", "err");
      input.focus();
      return;
    }
    const to = conv.isGroup ? "all" : conv.member ? conv.member.username : "";
    if (!to) {
      toast("无法确定收件人", "err");
      return;
    }
    sendBtn.disabled = true;
    try {
      const r = await api("/api/messages", { method: "POST", body: { to, body: text } });
      if (!r.ok) {
        toast(r.data.message || "发送失败", "err");
        return;
      }
      input.value = "";
      input.style.height = "auto";
      await reloadMessages(true);
      if (!isMobile()) input.focus();
    } finally {
      sendBtn.disabled = false;
    }
  });

  // 首次渲染：桌面端默认打开会话，移动端先显示会话列表
  convs = buildChatConversations(messages, members, state.user.id);
  if (!convs.some((c) => c.key === activeKey)) activeKey = CHAT_GROUP_KEY;
  state.chatActiveKey = activeKey;
  applyMessages(messages, true);

  // 轮询新消息：只在消息页且页面可见时刷新，离开页面自动停止
  stopChatPolling();
  let lastSig = messages
    .map((m) => `${m.id}:${m.sender_id}:${m.recipient_id ?? ""}:${m.body}`)
    .join("|");
  chatPollTimer = setInterval(async () => {
    if (state.view !== "messages" || document.hidden) return;
    try {
      const res = await api("/api/messages");
      if (!res.ok) return;
      const next = res.data.messages || [];
      const sig = next
        .map((m) => `${m.id}:${m.sender_id}:${m.recipient_id ?? ""}:${m.body}`)
        .join("|");
      if (sig === lastSig) return;
      lastSig = sig;
      applyMessages(next, false);
    } catch {
      /* 网络抖动忽略，下个周期再试 */
    }
  }, 6000);
}

/* ---------- 通知 ---------- */

function noticeCard(n) {
  const high = n.level === "high";
  return `<article class="item-card" style="margin-top:10px">
    <div class="item-head">
      <h4>${esc(n.title)}</h4>
      <div class="badges"><span class="badge ${high ? "badge-high" : "badge-low"}">${high ? "高级通知" : "低级通知"}</span></div>
    </div>
    <p>${esc(n.body).replace(/\n/g, "<br>")}</p>
    <p class="meta">发布人：${esc(n.creator_name || n.creator_username || "—")} · ${fmtTime(n.created_at)}</p>
  </article>`;
}

async function renderNotices(root) {
  const { data } = await api("/api/notices");
  const notices = data.notices || [];
  const u = state.user;

  root.innerHTML = `
    ${has("publish_low_notice") ? `<section class="card">
      <h3>${u.role === "system" ? "发布通知" : "发布低级通知"}</h3>
      <form id="notice-form" class="stack" style="margin-top:8px">
        ${u.role === "system" ? '<label class="field"><span>级别</span><select name="level"><option value="low">低级通知</option><option value="high">高级通知</option></select></label>' : ""}
        <label class="field"><span>标题 *</span><input name="title" required maxlength="120" /></label>
        <label class="field"><span>内容 *</span><textarea name="body" required maxlength="2000"></textarea></label>
        <button class="btn btn-primary" type="submit">发布通知</button>
      </form>
    </section>` : ""}

    ${has("request_high_notice") && u.role !== "system" ? `<section class="card">
      <h3>请示发布高级通知</h3>
      <form id="high-notice-request-form" class="stack" style="margin-top:8px">
        <label class="field"><span>标题 *</span><input name="title" required maxlength="120" /></label>
        <label class="field"><span>内容 *</span><textarea name="body" required maxlength="2000"></textarea></label>
        <button class="btn btn-primary" type="submit">提交请示</button>
      </form>
      <p class="hint">提交后由最高级用户（system）审批，批准后作为高级通知发布。</p>
    </section>` : ""}

    <section class="card">
      <h3>通知公告（${notices.length}）</h3>
      ${notices.length ? notices.map(noticeCard).join("") : '<p class="empty">暂无通知。</p>'}
    </section>`;

  const noticeForm = $("#notice-form", root);
  if (noticeForm) {
    noticeForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const body = Object.fromEntries(new FormData(noticeForm).entries());
      const r = await api("/api/notices", { method: "POST", body });
      if (!r.ok) {
        toast(r.data.message || "发布失败", "err");
        return;
      }
      toast("通知已发布", "ok");
      await switchView("notices");
    });
  }

  const requestForm = $("#high-notice-request-form", root);
  if (requestForm) {
    requestForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const body = Object.fromEntries(new FormData(requestForm).entries());
      const r = await api("/api/requests/notice", { method: "POST", body });
      if (!r.ok) {
        toast(r.data.message || "提交失败", "err");
        return;
      }
      toast("已提交请示，等待最高级用户审批", "ok");
      await switchView("notices");
    });
  }
}

/* ---------- 账号管理 ---------- */

async function renderAccounts(root) {
  const { data } = await api("/api/members");
  const members = data.members || [];
  const u = state.user;
  const canManage = has("manage_accounts");
  const canAppoint = has("appoint_roles");
  const canGrant = has("grant_perms");

  const rows = members
    .map((m) => {
      const isSystemRow = m.role === "system";
      const privileged = !isSystemRow;
      const isSelf = m.id === u.id;
      const canEditThisRow =
        (privileged && (canAppoint || canGrant)) || (isSystemRow && canAppoint && isSelf);
      const extra = Array.isArray(m.extra_perms) ? m.extra_perms : [];
      return `<div class="member-row" style="flex-direction:column;align-items:stretch">
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">
          <div class="member-main">
            <strong>${esc(m.display_name || m.username)}</strong>
            <span class="uname">@${esc(m.username)}</span>
            <span class="badge badge-${esc(m.role)}">${esc(ROLE_LABELS[m.role] || m.role)}</span>
            ${m.title ? `<span class="badge badge-title">${esc(m.title)}</span>` : ""}
          </div>
          <div class="member-actions">
            ${
              canManage && privileged && !isSelf
                ? `<button class="btn btn-small" type="button" data-reset-pw="${m.id}" data-uname="${esc(m.username)}">重置密码</button>
                   <button class="btn btn-small btn-danger" type="button" data-del-user="${m.id}" data-uname="${esc(m.username)}">删除</button>`
                : ""
            }
          </div>
        </div>
        ${
          canEditThisRow
            ? `<details class="manage-box">
                <summary>${isSystemRow ? "头衔设置" : "角色 / 头衔 / 权限设置"}</summary>
                <div class="manage-body">
                  ${
                    isSystemRow
                      ? '<p class="muted" style="margin:0">最高级用户（system）的角色不可更改，可修改自定义头衔。</p>'
                      : ""
                  }
                  ${
                    canAppoint
                      ? `<div class="form-row">
                          ${
                            isSystemRow
                              ? ""
                              : `<label class="field"><span>角色</span><select data-role-select="${m.id}">
                            ${["member", "researcher", "admin"]
                              .map((r) => `<option value="${r}" ${m.role === r ? "selected" : ""}>${ROLE_LABELS[r]}</option>`)
                              .join("")}
                          </select></label>`
                          }
                          <label class="field"><span>自定义头衔</span><input data-title-input="${m.id}" maxlength="40" value="${esc(m.title || "")}" placeholder="如：观测组组长" /></label>
                        </div>
                        <div><button class="btn btn-small" type="button" data-save-role="${m.id}">${isSystemRow ? "保存头衔" : "保存角色与头衔"}</button></div>`
                      : ""
                  }
                  ${
                    canGrant && !isSystemRow
                      ? `<div>
                          <p class="muted" style="margin:0 0 6px">额外权限（角色默认权限之外）</p>
                          <div class="perm-grid">
                            ${Object.keys(PERM_LABELS)
                              .map(
                                (p) =>
                                  `<label class="perm-item"><input type="checkbox" data-perm-user="${m.id}" value="${p}" ${extra.includes(p) ? "checked" : ""} /><span>${esc(PERM_LABELS[p])}</span></label>`
                              )
                              .join("")}
                          </div>
                          <button class="btn btn-small" type="button" data-save-perms="${m.id}" style="margin-top:8px">保存权限</button>
                        </div>`
                      : ""
                  }
                </div>
              </details>`
            : ""
        }
      </div>`;
    })
    .join("");

  root.innerHTML = `
    <section class="card">
      <h3>成员列表（${members.length}）</h3>
      ${rows || '<p class="empty">暂无成员。</p>'}
    </section>

    ${
      canManage
        ? `<section class="card">
            <h3>添加账号</h3>
            <form id="add-user-form" class="stack" style="margin-top:8px">
              <div class="form-row">
                <label class="field"><span>用户名 *</span><input name="username" required pattern="[A-Za-z0-9_]{3,20}" placeholder="3–20 位字母、数字或下划线" /></label>
                <label class="field"><span>显示名称</span><input name="display_name" maxlength="40" /></label>
                <label class="field"><span>初始密码 *</span><input name="password" type="password" required minlength="6" /></label>
              </div>
              <button class="btn btn-primary" type="submit">添加账号</button>
            </form>
            <p class="hint">通过此入口添加的账号默认为普通成员，角色与权限可在上方设置。</p>
          </section>`
        : ""
    }`;

  const addForm = $("#add-user-form", root);
  if (addForm) {
    addForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const body = Object.fromEntries(new FormData(addForm).entries());
      const r = await api("/api/admin/users", { method: "POST", body });
      if (!r.ok) {
        toast(r.data.message || "添加失败", "err");
        return;
      }
      toast("账号已添加", "ok");
      await switchView("accounts");
    });
  }

  $$("[data-reset-pw]", root).forEach((b) =>
    b.addEventListener("click", async () => {
      const pw = prompt(`为 @${b.dataset.uname} 设置新密码（至少 6 位）：`, "");
      if (pw === null) return;
      if (pw.length < 6) {
        toast("密码长度需为 6–128 位", "err");
        return;
      }
      const r = await api(`/api/admin/users/${b.dataset.resetPw}/password`, {
        method: "POST",
        body: { new_password: pw },
      });
      if (!r.ok) {
        toast(r.data.message || "重置失败", "err");
        return;
      }
      toast("密码已重置", "ok");
    })
  );

  $$("[data-del-user]", root).forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm(`确定删除账号 @${b.dataset.uname}？该成员的设备与消息也会被一并删除。`)) return;
      const r = await api(`/api/admin/users/${b.dataset.delUser}`, { method: "DELETE" });
      if (!r.ok) {
        toast(r.data.message || "删除失败", "err");
        return;
      }
      toast("账号已删除", "ok");
      await switchView("accounts");
    })
  );

  $$("[data-save-role]", root).forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.dataset.saveRole;
      const row = b.closest(".member-row");
      const roleEl = row.querySelector(`[data-role-select="${id}"]`);
      const titleEl = row.querySelector(`[data-title-input="${id}"]`);
      if (roleEl) {
        const r1 = await api(`/api/system/users/${id}/role`, {
          method: "PUT",
          body: { role: roleEl.value },
        });
        if (!r1.ok) {
          toast(r1.data.message || "保存角色失败", "err");
          return;
        }
      }
      if (titleEl) {
        const r2 = await api(`/api/system/users/${id}/title`, {
          method: "PUT",
          body: { title: titleEl.value.trim() },
        });
        if (!r2.ok) {
          toast(r2.data.message || "保存头衔失败", "err");
          return;
        }
      }
      if (Number(id) === state.user.id) {
        const meRes = await api("/api/me");
        if (meRes.ok && meRes.data.user) {
          state.user = meRes.data.user;
          renderUserChip();
        }
      }
      toast(roleEl ? "角色与头衔已保存" : "头衔已保存", "ok");
      await switchView("accounts");
    })
  );

  $$("[data-save-perms]", root).forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.dataset.savePerms;
      const row = b.closest(".member-row");
      const perms = $$(`input[data-perm-user="${id}"]:checked`, row).map((c) => c.value);
      const r = await api(`/api/system/users/${id}/perms`, { method: "PUT", body: { perms } });
      if (!r.ok) {
        toast(r.data.message || "保存权限失败", "err");
        return;
      }
      if (Number(id) === state.user.id) {
        const meRes = await api("/api/me");
        if (meRes.ok && meRes.data.user) {
          state.user = meRes.data.user;
          renderUserChip();
        }
      }
      toast("权限已保存", "ok");
      await switchView("accounts");
    })
  );
}

/* ---------- 审批（system / admin 的长期保存申请） ---------- */

function approvalCard(r, showActions) {
  const kind = REQUEST_KIND_LABELS[r.kind] || r.kind;
  const p = r.payload || {};
  const st = STATUS_LABELS[r.status] || [r.status, "badge-muted"];
  const extra = [];
  if (r.kind === "high_target") {
    const parts = [];
    if (p.ra || p.dec) parts.push(`RA ${esc(p.ra || "—")} · Dec ${esc(p.dec || "—")}`);
    if (p.suggested_username) parts.push(`建议分配：@${esc(p.suggested_username)}`);
    if (parts.length) extra.push(parts.join(" · "));
  }
  if (r.kind === "keep_upload" && (p.filename || p.upload_id)) {
    extra.push(`关联文件：${esc(p.filename || "—")}${p.upload_id ? `（#${esc(p.upload_id)}）` : ""}`);
  }
  return `<article class="item-card" style="margin-top:10px">
    <div class="item-head">
      <h4>${esc(r.title)}</h4>
      <div class="badges"><span class="badge badge-high">${esc(kind)}</span><span class="badge ${st[1]}">${esc(st[0])}</span></div>
    </div>
    ${r.body ? `<p>${esc(r.body).replace(/\n/g, "<br>")}</p>` : ""}
    ${extra.length ? `<p class="muted">${extra.join("<br>")}</p>` : ""}
    <p class="meta">请示人：${esc(r.requester_name || r.requester_username || "—")} (@${esc(r.requester_username || "")}) · ${fmtTime(r.created_at)}${r.decision_note ? ` · 备注：${esc(r.decision_note)}` : ""}</p>
    ${
      showActions
        ? `<div class="member-actions" style="margin-top:10px">
            <button class="btn btn-small btn-primary" type="button" data-approve="${r.id}">批准</button>
            <button class="btn btn-small btn-danger" type="button" data-reject="${r.id}">驳回</button>
          </div>`
        : ""
    }
  </article>`;
}

async function decideRequest(id, action) {
  const note = prompt(action === "approve" ? "审批备注（可选）：" : "驳回理由（可选）：", "");
  if (note === null) return;
  const r = await api(`/api/requests/${id}/${action}`, { method: "POST", body: { note } });
  if (!r.ok) {
    toast(r.data.message || "操作失败", "err");
    return;
  }
  toast(action === "approve" ? "已批准" : "已驳回", "ok");
  await switchView("approvals");
}

async function renderApprovals(root) {
  const role = state.user.role;
  if (role !== "system" && role !== "admin") {
    root.innerHTML = '<div class="empty">仅管理员和最高级用户可以访问审批。</div>';
    return;
  }
  const { data } = await api("/api/requests");
  const all = data.requests || [];
  // 管理员只能审批“数据长期保存申请”，只展示该类；最高级用户查看全部请示
  const requests = role === "system" ? all : all.filter((r) => r.kind === "keep_upload");
  const pending = requests.filter((r) => r.status === "pending");
  const done = requests.filter((r) => r.status !== "pending");

  root.innerHTML = `
    <section class="card highlight">
      <h3>待审批请示（${pending.length}）</h3>
      ${
        role === "system"
          ? ""
          : '<p class="muted" style="margin-top:6px">管理员可审批成员的数据长期保存申请；其他高级请示由最高级用户审批。</p>'
      }
      ${pending.length ? pending.map((r) => approvalCard(r, true)).join("") : '<p class="empty">暂无待审批的请示。</p>'}
    </section>
    <section class="card">
      <h3>已处理请示（${done.length}）</h3>
      ${done.length ? done.map((r) => approvalCard(r, false)).join("") : '<p class="empty">暂无已处理记录。</p>'}
    </section>`;

  $$("[data-approve]", root).forEach((b) =>
    b.addEventListener("click", () => decideRequest(Number(b.dataset.approve), "approve"))
  );
  $$("[data-reject]", root).forEach((b) =>
    b.addEventListener("click", () => decideRequest(Number(b.dataset.reject), "reject"))
  );
}

/* ---------- 首页设置 ---------- */

async function renderSettings(root) {
  const { data } = await api("/api/settings");
  const s = data.settings || {};
  root.innerHTML = `
    <section class="card">
      <h3>首页内容设置</h3>
      <p class="muted">这里修改的内容会同步到官网首页（cascn.us.ci）。</p>
      <form id="settings-form" class="stack" style="margin-top:10px">
        <label class="field"><span>首页标语（首屏 tagline）</span><input name="hero_tagline" maxlength="120" value="${esc(s.hero_tagline || "")}" /></label>
        <label class="field"><span>搜索引擎描述（meta description）</span><textarea name="meta_description" maxlength="300" style="min-height:64px">${esc(s.meta_description || "")}</textarea></label>
        <label class="field"><span>关于 CASCN（段落之间空一行）</span><textarea name="about_text" maxlength="3000" style="min-height:140px">${esc(s.about_text || "")}</textarea></label>
        <div class="form-row">
          <label class="field"><span>方向一标题</span><input name="work1_title" maxlength="80" value="${esc(s.work1_title || "")}" /></label>
          <label class="field"><span>方向二标题</span><input name="work2_title" maxlength="80" value="${esc(s.work2_title || "")}" /></label>
        </div>
        <label class="field"><span>方向一描述</span><textarea name="work1_desc" maxlength="400" style="min-height:64px">${esc(s.work1_desc || "")}</textarea></label>
        <label class="field"><span>方向二描述</span><textarea name="work2_desc" maxlength="400" style="min-height:64px">${esc(s.work2_desc || "")}</textarea></label>
        <div class="form-row">
          <label class="field"><span>项目开始日期</span><input name="project_start" type="date" value="${esc(s.project_start || "")}" /></label>
          <label class="field"><span>项目结束日期（留空表示长期）</span><input name="project_end" type="date" value="${esc(s.project_end || "")}" /></label>
        </div>
        <button class="btn btn-primary" type="submit">保存设置</button>
      </form>
      <p id="settings-hint" class="hint"></p>
    </section>`;

  $("#settings-form", root).addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const body = Object.fromEntries(new FormData(ev.target).entries());
    const hint = $("#settings-hint", root);
    const r = await api("/api/system/settings", { method: "PUT", body });
    if (!r.ok) {
      hint.textContent = r.data.message || "保存失败";
      hint.className = "hint err";
      return;
    }
    hint.textContent = "已保存，官网首页刷新后生效。";
    hint.className = "hint ok";
    toast("设置已保存", "ok");
  });
}

/* ---------- 新闻管理（仅超级管理员） ---------- */

function newsToday() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function defaultNewsSlug(existing) {
  const d = new Date();
  const base = `news-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}`;
  let slug = base;
  let n = 2;
  while (existing.includes(slug)) slug = `${base}-${n++}`;
  return slug;
}

function normalizeNewsSlugInput(raw) {
  let slug = String(raw || "").trim().toLowerCase();
  if (!slug) return "";
  if (!slug.startsWith("news-")) slug = `news-${slug}`;
  return slug
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

async function uploadNewsAsset(kind, file) {
  const fd = new FormData();
  fd.append("kind", kind);
  fd.append("file", file);
  let res;
  try {
    res = await fetch("/api/admin/news/upload", {
      method: "POST",
      credentials: "same-origin",
      body: fd,
    });
  } catch (e) {
    return { ok: false, data: { message: "网络异常，上传失败" } };
  }
  let data = {};
  try {
    data = await res.json();
  } catch (e) {
    data = {};
  }
  if (res.status === 401 && state.user) {
    state.user = null;
    showAuth();
  }
  return { ok: res.ok && data.ok !== false, status: res.status, data };
}

async function renderNewsAdmin(root) {
  let allNews = [];
  let existingSlugs = [];
  let attachments = [];
  let editingId = null;

  function renderList() {
    root.innerHTML = `
      <section class="card news-admin">
        <div class="news-admin-head">
          <div>
            <h3>新闻管理</h3>
            <p class="muted">发布的新闻会显示在官网首页「新闻」区块，并拥有独立页面（如 /news-202601）。正文支持 Markdown、图片和附件。</p>
          </div>
          <button type="button" id="news-new-btn" class="btn btn-primary">＋ 新建新闻</button>
        </div>
        <div id="news-admin-list"><div class="loading">加载中…</div></div>
      </section>`;
    $("#news-new-btn", root).addEventListener("click", () => openEditor(null));
    loadList();
  }

  async function loadList() {
    const box = $("#news-admin-list", root);
    if (!box) return;
    box.innerHTML = '<div class="loading">加载中…</div>';
    const { ok, data } = await api("/api/admin/news");
    if (!ok) {
      box.innerHTML = `<div class="empty">${esc(data.message || "加载失败，请稍后重试")}</div>`;
      return;
    }
    allNews = Array.isArray(data.news) ? data.news : [];
    existingSlugs = allNews.map((n) => n.slug);
    if (!allNews.length) {
      box.innerHTML = '<div class="empty">还没有新闻，点击右上角「新建新闻」发布第一条。</div>';
      return;
    }
    box.innerHTML = allNews
      .map(
        (n) => `
      <article class="news-admin-item" data-id="${n.id}">
        <div class="news-admin-item-main">
          <div class="news-admin-item-title">
            <strong>${esc(n.title)}</strong>
            <span class="badge ${n.is_published ? "badge-ok" : "badge-muted"}">${n.is_published ? "已发布" : "草稿"}</span>
          </div>
          <div class="news-admin-item-meta">
            <a href="${esc(n.url)}" target="_blank" rel="noopener">/${esc(n.slug)} ↗</a>
            <span>${esc(String(n.published_at || "").slice(0, 10))}</span>
            <span>${esc(n.author || "CASCN")}</span>
            ${n.attachments && n.attachments.length ? `<span>附件 ${n.attachments.length}</span>` : ""}
          </div>
        </div>
        <div class="news-admin-item-actions">
          <button type="button" class="btn btn-small" data-action="edit" data-id="${n.id}">编辑</button>
          <button type="button" class="btn btn-small btn-danger" data-action="delete" data-id="${n.id}">删除</button>
        </div>
      </article>`
      )
      .join("");
    $$('[data-action="edit"]', box).forEach((btn) =>
      btn.addEventListener("click", () => {
        const item = allNews.find((n) => String(n.id) === String(btn.dataset.id));
        if (item) openEditor(item);
      })
    );
    $$('[data-action="delete"]', box).forEach((btn) =>
      btn.addEventListener("click", async () => {
        const item = allNews.find((n) => String(n.id) === String(btn.dataset.id));
        if (!item) return;
        if (!confirm(`确定删除《${item.title}》？删除后无法恢复，其附件与图片也会一并清理。`)) return;
        btn.disabled = true;
        const { ok, data } = await api(`/api/admin/news/${item.id}`, { method: "DELETE" });
        if (!ok) {
          toast(data.message || "删除失败", "err");
          btn.disabled = false;
          return;
        }
        toast("新闻已删除", "ok");
        loadList();
      })
    );
  }

  function openEditor(item) {
    editingId = item ? item.id : null;
    attachments = item && Array.isArray(item.attachments) ? item.attachments.map((a) => ({ ...a })) : [];
    const isEdit = !!item;
    const slug = isEdit ? item.slug : defaultNewsSlug(existingSlugs);
    const publishedAt = isEdit ? String(item.published_at || "").slice(0, 10) : newsToday();
    root.innerHTML = `
      <section class="card news-editor-card">
        <div class="news-editor-head">
          <div>
            <h3>${isEdit ? "编辑新闻" : "新建新闻"}</h3>
            <p class="muted">页面地址形如 <code>news-202601</code>，保存后独立页面为 <code>https://cascn.us.ci/news-202601</code>。</p>
          </div>
          <button type="button" id="news-back-btn" class="btn btn-small">← 返回列表</button>
        </div>
        <form id="news-editor-form" class="stack" style="margin-top:12px">
          <label class="field"><span>标题</span>
            <input name="title" maxlength="120" required value="${esc(isEdit ? item.title : "")}" placeholder="新闻标题" />
          </label>
          <div class="form-row">
            <label class="field"><span>页面地址（slug）</span>
              <input name="slug" maxlength="80" required value="${esc(slug)}" placeholder="news-202601" />
            </label>
            <label class="field"><span>发布日期</span>
              <input name="published_at" type="date" value="${esc(publishedAt)}" />
            </label>
          </div>
          <div class="form-row">
            <label class="field"><span>作者</span>
              <input name="author" maxlength="40" value="${esc(isEdit ? item.author || "CASCN" : "CASCN")}" placeholder="CASCN" />
            </label>
            <label class="field"><span>发布状态</span>
              <select name="is_published">
                <option value="1" ${!isEdit || item.is_published ? "selected" : ""}>发布（显示在官网）</option>
                <option value="0" ${isEdit && !item.is_published ? "selected" : ""}>草稿（仅成员中心可见）</option>
              </select>
            </label>
          </div>
          <label class="field"><span>摘要（留空将自动从正文生成）</span>
            <textarea name="summary" maxlength="300" style="min-height:64px" placeholder="列表卡片和详情页顶部显示的简短摘要">${esc(isEdit ? item.summary || "" : "")}</textarea>
          </label>
          <div class="field">
            <span>正文（Markdown）</span>
            <div class="news-md-toolbar">
              <button type="button" id="news-insert-image" class="btn btn-small">插入图片</button>
              <button type="button" id="news-upload-file" class="btn btn-small">上传附件</button>
              <span class="muted news-md-tip">图片单张 ≤ 10 MB；附件单个 ≤ 30 MB；支持标题、列表、引用、代码块、粗体、斜体、链接、图片。</span>
              <input type="file" id="news-image-input" accept="image/png,image/jpeg,image/gif,image/webp,image/avif" hidden />
              <input type="file" id="news-file-input" hidden />
            </div>
            <textarea name="content_md" id="news-content-md" required style="min-height:320px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" placeholder="# 标题&#10;&#10;在这里用 Markdown 写新闻正文…">${esc(isEdit ? item.content_md || "" : "")}</textarea>
          </div>
          <div class="news-atts-box">
            <div class="news-atts-head">
              <span>附件</span>
              <span class="muted">最多 20 个；保存新闻后读者可在独立页面下载</span>
            </div>
            <div id="news-atts-list"></div>
          </div>
          <div class="news-preview-box">
            <div class="news-atts-head"><span>预览</span><span class="muted">按读者看到的样式实时渲染</span></div>
            <div id="news-preview" class="markdown-body news-preview"></div>
          </div>
          <div class="news-editor-actions">
            <button class="btn btn-primary" type="submit">${isEdit ? "保存修改" : "发布 / 保存新闻"}</button>
            <button type="button" id="news-cancel-btn" class="btn">取消</button>
          </div>
        </form>
        <p id="news-edit-hint" class="hint" role="status"></p>
      </section>`;

    const form = $("#news-editor-form", root);
    const hint = $("#news-edit-hint", root);
    const textarea = $("#news-content-md", root);
    const preview = $("#news-preview", root);
    const attsList = $("#news-atts-list", root);
    const imageInput = $("#news-image-input", root);
    const fileInput = $("#news-file-input", root);
    const insertImageBtn = $("#news-insert-image", root);
    const uploadFileBtn = $("#news-upload-file", root);

    function setHint(text, kind = "") {
      hint.textContent = text || "";
      hint.className = "hint" + (kind ? " " + kind : "");
    }

    function renderPreview() {
      if (!preview) return;
      if (typeof window.renderMarkdown === "function") {
        preview.innerHTML = window.renderMarkdown(textarea.value || "");
      } else {
        preview.textContent = textarea.value || "";
      }
      if (!textarea.value.trim()) {
        preview.innerHTML = '<span class="muted">正文预览会显示在这里。</span>';
      }
    }

    function renderAttachments() {
      if (!attachments.length) {
        attsList.innerHTML = '<span class="muted">暂无附件。</span>';
        return;
      }
      attsList.innerHTML = attachments
        .map(
          (a, idx) => `
          <div class="news-att-row">
            <span class="news-att-row-name">${esc(a.name || "附件")}</span>
            <span class="news-att-row-size">${esc(formatSize(a.size))}</span>
            <button type="button" class="news-att-remove" data-idx="${idx}" title="移除附件">移除</button>
          </div>`
        )
        .join("");
      $$(".news-att-remove", attsList).forEach((btn) =>
        btn.addEventListener("click", () => {
          attachments.splice(Number(btn.dataset.idx), 1);
          renderAttachments();
        })
      );
    }

    function insertImageMarkdown(asset) {
      const alt = String(asset.name || "图片").replace(/[\[\]\n\r]/g, " ").trim() || "图片";
      const snippet = `![${alt}](${asset.url})`;
      const start = textarea.selectionStart ?? textarea.value.length;
      const end = textarea.selectionEnd ?? textarea.value.length;
      const before = textarea.value.slice(0, start);
      const after = textarea.value.slice(end);
      const prefix = before && !before.endsWith("\n\n") ? (before.endsWith("\n") ? "\n" : "\n\n") : "";
      const suffix = after && !after.startsWith("\n") ? "\n\n" : after ? "" : "\n";
      textarea.value = before + prefix + snippet + suffix + after;
      textarea.focus();
      const pos = (before + prefix + snippet).length;
      textarea.setSelectionRange(pos, pos);
      renderPreview();
    }

    textarea.addEventListener("input", renderPreview);
    renderPreview();
    renderAttachments();

    $("#news-back-btn", root).addEventListener("click", renderList);
    $("#news-cancel-btn", root).addEventListener("click", renderList);

    insertImageBtn.addEventListener("click", () => imageInput.click());
    uploadFileBtn.addEventListener("click", () => fileInput.click());

    imageInput.addEventListener("change", async () => {
      const file = imageInput.files && imageInput.files[0];
      imageInput.value = "";
      if (!file) return;
      insertImageBtn.disabled = true;
      uploadFileBtn.disabled = true;
      setHint("图片上传中…");
      const { ok, data } = await uploadNewsAsset("image", file);
      insertImageBtn.disabled = false;
      uploadFileBtn.disabled = false;
      if (!ok) {
        setHint(data.message || "图片上传失败", "err");
        return;
      }
      insertImageMarkdown(data.asset);
      setHint("图片已上传并插入正文。", "ok");
    });

    fileInput.addEventListener("change", async () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = "";
      if (!file) return;
      if (attachments.length >= 20) {
        setHint("附件最多 20 个", "err");
        return;
      }
      insertImageBtn.disabled = true;
      uploadFileBtn.disabled = true;
      setHint(`附件「${file.name}」上传中…`);
      const { ok, data } = await uploadNewsAsset("attachment", file);
      insertImageBtn.disabled = false;
      uploadFileBtn.disabled = false;
      if (!ok) {
        setHint(data.message || "附件上传失败", "err");
        return;
      }
      attachments.push(data.asset);
      renderAttachments();
      setHint("附件已上传，保存新闻后生效。", "ok");
    });

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(form);
      const title = String(fd.get("title") || "").trim();
      const slugValue = normalizeNewsSlugInput(fd.get("slug"));
      const content = String(fd.get("content_md") || "");
      if (!title) return setHint("请填写新闻标题", "err");
      if (!slugValue) return setHint("请填写页面地址", "err");
      if (!content.trim()) return setHint("请填写新闻正文", "err");
      const body = {
        title,
        slug: slugValue,
        summary: String(fd.get("summary") || "").trim(),
        content_md: content,
        author: String(fd.get("author") || "").trim() || "CASCN",
        published_at: String(fd.get("published_at") || "").trim(),
        is_published: Number(fd.get("is_published")) ? 1 : 0,
        attachments,
      };
      const submitBtn = form.querySelector('button[type="submit"]');
      submitBtn.disabled = true;
      setHint("保存中…");
      const r = editingId
        ? await api(`/api/admin/news/${editingId}`, { method: "PUT", body })
        : await api("/api/admin/news", { method: "POST", body });
      submitBtn.disabled = false;
      if (!r.ok) {
        setHint(r.data.message || "保存失败，请稍后重试", "err");
        return;
      }
      toast(editingId ? "新闻已保存" : "新闻已创建", "ok");
      renderList();
    });
  }

  renderList();
}

/* ---------- 启动 ---------- */

async function init() {
  bindAuth();
  bindNavDrawer();
  const { ok, data } = await api("/api/me");
  if (ok && data.user) {
    state.user = data.user;
    await enterApp();
  } else {
    showAuth();
  }
}

init();