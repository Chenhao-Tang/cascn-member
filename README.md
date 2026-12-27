# CASCN 成员中心（member.cascn.us.ci）

CASCN 成员系统，部署在 Cloudflare Workers + Static Assets，数据存储使用 Cloudflare D1。

## 线上地址

- 成员中心：https://member.cascn.us.ci
- 官网：https://cascn.us.ci

## 功能

- 成员注册 / 登录（HttpOnly Cookie 会话，PBKDF2 密码哈希；注册必须勾选同意《CASCN 参与者共识声明》v1.0，记录 agreed_version / agreed_at）
- 成员面板：设备信息填写与管理（支持从模板载入 12 寸 f/4 + ASI533MC、80mm f/6.25 + ASI533MC、Seestar S50 等光学/相机参数，实时计算焦距、视场、像素尺度）、最近通知、数据上传
- 数据上传：成员面板首页直接上传文件（一次最多 10 个；单个文件最大 5 GB）。浏览器先向 Worker 申请预签名直传地址，文件直传 Backblaze B2 对象存储（私有桶 `cascn-astro`），不经过 Worker 中转；上传完成后由 Worker 校验并写入 D1 `uploads` 表（`storage='b2'`、`remote_id` 记录 B2 fileId）。本人与 system 可下载 / 删除，删除账号时一并彻底清理（按 fileId 删除全部版本，不残留隐藏版本）
- 观测目标：
  - **自动分配目标（已接入目标分配器 v2.7.3）**：普通成员选择自己的设备、观测日期/开始时间（北京时间）、时长、最低高度、分配数量和近邻权重后，后端在 Worker 内用内置 208,050 个星系星表（`public/data/catalog-v273.bin.gz`）完成可见性筛选（高度/太阳距/设备极限星等）、基础评分（高度、星等、星暴、HI 空白、非 NGC、大小、近邻距离、比恒星形成率、银纬、月距、低空）与设备感知评分（视场匹配、面亮度、推荐曝光、采样）、前 500 名同视场聚类加分，按综合分输出推荐并写入 `targets`（`priority='auto'` 不计入优先级、`status='assigned'` 即“待拍摄”、分配给当前成员）。每次自动分配开始计算前，会先清理当前成员名下尚未点击「已拍摄」的旧自动目标（`priority='auto' AND status!='done'`）；已拍摄目标和手动添加的目标保留。只有按下「已拍摄」后目标才变为 `status='done'` 并记录 `shot_at`，之后的自动分配才会跳过它。接口：`POST /api/targets/auto`（需登录；设备参数需先在「我的设备」补全）
  - **已拍摄标记**：分配给自己的目标卡片上有「已拍摄」按钮，点击后调用 `POST /api/targets/:id/shot`（仅目标所属成员或 system），写入 `status='done'` 与 `shot_at`；同一目标再次标记保持幂等
  - 管理员分配低级 / 紧急目标（仅手动添加的目标带有低优先级/紧急/高级紧急等级），管理员请示最高级用户分配高级紧急目标
- 成员消息：微信式对话界面，左侧会话列表（全体成员群发 + 各成员私聊），右侧气泡聊天，支持未读提醒、Enter 发送、每 6 秒自动刷新；移动端自适应为会话列表 / 聊天页切换
- 通知：低级通知（管理员直接发布）、高级通知（管理员请示，最高级用户审批发布）
- 账号管理：添加 / 删除账号、重置密码；最高级用户可任命管理员 / 研究员 / 自定义头衔、赋权
- 新闻管理（仅最高级用户）：在成员中心新建 / 编辑 / 删除新闻，支持 Markdown 正文（实时预览）、上传图片并自动插入正文、上传附件（单个 ≤30 MB，最多 20 个）、发布或存为草稿。新闻发布后显示在官网首页「新闻」区块，并拥有独立页面（如 `https://cascn.us.ci/news-202601`）
- 首页设置：最高级用户可修改官网首页描述、项目起止日期
- 观测数据收集：成员面板内附 WPS 表单《CASCN观测数据智能收集系统》入口

## 角色与权限

| 角色 | 默认权限 |
| --- | --- |
| `system`（最高级用户，仅 `chenhao` 一个账号） | 全部权限 |
| `admin`（管理员） | 账号管理、发布低级通知、分配低级/紧急目标、请示高级紧急目标、请示发布高级通知 |
| `researcher`（研究员） | 无默认管理权限（可由 system 另授） |
| `member`（成员） | 基础成员功能 |

额外权限可单独授予成员：`manage_accounts`、`publish_low_notice`、`assign_low_target`、`request_high_target`、`request_high_notice`、`edit_homepage`、`appoint_roles`、`grant_perms`。

## 数据库

D1 数据库：`cascn-member-db`，表结构见 `schema.sql`（`users`、`sessions`、`devices`、`targets`、`messages`、`notices`、`requests`、`uploads`、`settings`、`news`）。`devices` 表含目标分配器所需结构化参数（`aperture_mm`、`f_ratio`、`sensor_w_mm`、`sensor_h_mm`、`pixel_um`、`read_noise`、`qe`、`dark_current`、`lat`、`lon`），远程迁移脚本见 `migrations/20261227_device_allocator.sql`。
KV 命名空间：`UPLOADS`（旧版分块存储，仅作历史文件兼容）。
对象存储：Backblaze B2 私有桶 `cascn-astro`（region `us-west-004`，免费额度 10 GB），Worker Secrets：`B2_KEY_ID`、`B2_APP_KEY`、`B2_BUCKET`、`B2_BUCKET_ID`、`B2_REGION`。
注：上传文件不再存 KV；浏览器的跨域直传通过桶的 CORS 规则（仅允许 `https://member.cascn.us.ci`）完成。

数据保留策略：上传文件默认只保存 15 天，每小时由 Cron Trigger（`0 * * * *`）自动清理到期且未获长期保存批准的文件（B2 彻底删除全部版本 / KV 删除分块 / 删除 D1 记录，并自动关闭关联的待审批申请）。成员可在文件卡片上提交「申请长期保存」并填写理由，管理员或最高级用户在「审批」中批准后文件永久保留；高级目标、高级通知请示仍仅最高级用户可审批。

与官网 Worker 共用同一个 D1：官网 `/api/site` 读取 `settings` 表中的首页内容（`hero_tagline`、`about_text`、`meta_description`、`work1_*`、`work2_*`、`project_start`、`project_end`）；官网 `/api/news`、`/api/news/:slug` 读取 `news` 表中的已发布新闻，图片与附件由官网 Worker 以只读 B2 密钥代理返回。

新闻管理接口（均在 member Worker，要求 `role === "system"`）：
- `GET /api/admin/news` 列出全部新闻（含草稿）
- `POST /api/admin/news` 新建、`PUT /api/admin/news/:id` 更新、`DELETE /api/admin/news/:id` 删除
- `POST /api/admin/news/upload` 上传素材（multipart：`kind=image|attachment` + `file`）；图片限 10 MB（PNG/JPG/GIF/WebP/AVIF），附件限 30 MB
- 新闻图片存于 B2 桶 `cascn-astro`（前缀 `nimg-`），附件前缀 `nfa-`；更新或删除新闻时自动彻底清理不再引用的 B2 对象（按版本删除）。
登录 Cookie 的 Domain 为 `cascn.us.ci`，官网据此识别已登录的管理员 / 最高级用户，在官网留言板显示删除按钮（`DELETE /api/guestbook/:id`，仅管理员与最高级用户可调用）。

## 本地开发

```bash
npm install
npm run db:local     # 初始化本地 D1 表结构
npm run dev          # 本地启动
```

## 部署

```bash
npm run db:remote    # 初始化远端 D1 表结构（首次）
npx wrangler deploy
```