/*
 * 幻想域设定集（my-world-system）
 * Copyright (C) 2026 bilibili@雾之韵8296 (https://space.bilibili.com/662538781)
 * SPDX-License-Identifier: GPL-3.0-only
 *
 * 本程序是自由软件：你可以依据 GNU 通用公共许可证（GPL-3.0）的条款
 * 再分发和/或修改它。分发本程序或修改版本时，必须同样以 GPL-3.0 开源。
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 */
const BOOT_T0 = Date.now();   // 启动计时（排查无网络时变慢）
const express = require('express');
const crypto = require('crypto');
const fs = require('fs-extra');
const path = require('path');
const cors = require('cors');
const multer = require('multer');
const { exec } = require('child_process');
const marked = require('marked'); // 💡 移到顶层引入

// 📦 ZIP 读写（备份/EPUB/Word 导入）
// 💡 容错：万一更新只替换了 server.js 而没带上 lib/，也不能让服务起不来
let zipLib = null;
try {
  zipLib = require('./lib/zip');
} catch (e) {
  console.log('[boot] lib/zip.js 缺失，备份/EPUB/导入相关功能暂时不可用（不影响其它功能）');
}
const zipStore = (entries) => {
  if (!zipLib) throw new Error('缺少 lib/zip.js，请重新更新一次（或手动补上这个文件）');
  return zipLib.zipStore(entries);
};
const unzip = (buf) => {
  if (!zipLib) throw new Error('缺少 lib/zip.js，请重新更新一次');
  return zipLib.unzip(buf);
};
const collectFiles = (dir, prefix, filter) => {
  if (!zipLib) return [];
  return zipLib.collectFiles(dir, prefix, filter);
};

// ================= 💡 进程兜底 =================
// 任何一次请求里漏出来的异常都不该让整个后台悄无声息地死掉，
// 否则前端只会看到一句 "Failed to fetch"，完全不知道发生了什么。
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', (err && err.stack) ? err.stack : err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', (reason && reason.stack) ? reason.stack : reason);
});

// ================= 🛡️ 防火墙配置 =================
const FIREWALL_CONFIG_FILE = path.join(__dirname, 'firewall-config.json');

function readFirewallConfig() {
  // ⚠️ 安全默认：手机访问关闭（只允许本机）、跨域收紧、记录日志
  //    只有配置文件里明确写 localOnly: false 才会对外开放
  let cfg = { localOnly: true, strictCors: true, logRequests: true, remotePassHash: '' };
  try {
    if (fs.existsSync(FIREWALL_CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(FIREWALL_CONFIG_FILE, 'utf-8'));
      cfg = {
        localOnly: raw.localOnly === false ? false : true,
        strictCors: raw.strictCors === false ? false : true,
        logRequests: raw.logRequests === false ? false : true,
        // 🔐 远程访问密码（哈希）必须保留，否则一重启就要重新设
        remotePassHash: typeof raw.remotePassHash === 'string' ? raw.remotePassHash : ''
      };
    }
  } catch (e) {
    /* 读坏了就用默认值（仅本机） */
  }
  return cfg;
}

let firewallConfig = readFirewallConfig();
// 💡 首次启动就把默认配置写下来，让"默认关闭手机访问"这件事看得见
try {
  if (!fs.existsSync(FIREWALL_CONFIG_FILE)) {
    fs.writeJsonSync(FIREWALL_CONFIG_FILE, firewallConfig, { spaces: 2 });
  }
} catch (e) { /* 写不了也不影响运行 */ }

// 最近访问记录（只放内存，最多 200 条）
const accessLog = [];
function pushAccessLog(entry) {
  if (!firewallConfig.logRequests) return;
  accessLog.push(entry);
  if (accessLog.length > 200) accessLog.splice(0, accessLog.length - 200);
}

const app = express();

// 🛡️ 去掉指纹 + 基础安全响应头
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // 允许同源 iframe（后台用 iframe 装插件页），禁止外部站点嵌套
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

// 💡 跨域：默认只允许本机来源（localhost / 127.0.0.1 的任意端口）
app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);                 // curl / 直接访问没有 Origin
    if (!firewallConfig.strictCors) return cb(null, true);
    try {
      const u = new URL(origin);
      // 💡 仅本机模式：只允许本机来源；允许局域网时：同网段 IP 的来源也放行
      const isLocal = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]' || u.hostname === '::1';
      const isLan = !firewallConfig.localOnly && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u.hostname);
      cb(null, isLocal || isLan);
    } catch (e) { cb(null, false); }
  }
}));

// 💡 访问记录：只记接口调用，静态资源不记（太吵）
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString();
    pushAccessLog({
      t: Date.now(),
      ip: ip.replace('::ffff:', ''),
      method: req.method,
      path: req.path
    });

  }
  next();
});
app.use((req, res, next) => {
  // 仅本机模式：不拦截
  if (firewallConfig.localOnly) return next();

  // 💡 本机自己访问永远放行：开着远程访问时，桌面端不该被要求登录
  const ra = String(req.socket.remoteAddress || '');
  if (ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1') return next();
  if (isPublicPath(req.path)) return next();
  if (isAuthed(req)) {
    // 👀 只读访客：只能看，不能改
    const role = sessionRole(req);
    if (role === 'guest' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      return res.status(403).json({ error: '访客是只读模式，不能修改内容', readOnly: true });
    }
    return next();
  }

  // 已登录状态查询之类的接口放行
  if (req.path === '/api/auth/login' || req.path === '/api/auth/status') return next();

  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: '未登录或登录已过期', needLogin: true });
  }
  // 页面请求：跳转到登录页
  return res.redirect('/login.html');
});

// 🛡️ 敏感文件不通过静态服务暴露（本机也一样）
app.use((req, res, next) => {
  if (isBlockedStaticPath(req.path)) {
    return res.status(404).type('text/plain').send('Not Found');
  }
  next();
});

// ================= 👀 访客只读守卫（注入到每个插件页面） =================
// 为什么在服务端注入：插件有 20 多个，逐个改不现实；
// 在返回 HTML 时统一塞一个脚本，访客一进来就锁定「只读」
app.use('/plugin', async (req, res, next) => {
  try {
    if (!/\.html$/i.test(req.path)) return next();
    if (req.path.indexOf('_guest-guard') > -1) return next();
    const rel = decodeURIComponent(req.path).replace(/^\/+/, '');
    const file = path.join(__dirname, 'plugin', rel);
    if (!file.startsWith(path.join(__dirname, 'plugin'))) return next();
    if (!fs.existsSync(file)) return next();
    let html = await fs.readFile(file, 'utf-8');
    if (html.indexOf('_guest-guard.js') === -1) {
      // 💡 直接把「是不是访客」写进页面：插件不用再等一次请求才知道
      const isGuestReq = !firewallConfig.localOnly && isAuthed(req) && sessionRole(req) === 'guest';
      const tag = '<script>window.__DSH_GUEST__=' + (isGuestReq ? 'true' : 'false') + ';</script>\n'
        + '<script src="/plugin/_guest-guard.js"></script>';
      html = html.indexOf('</head>') > -1
        ? html.replace('</head>', tag + '\n</head>')
        : tag + '\n' + html;
    }
    res.setHeader('Cache-Control', 'no-store, must-revalidate');
    return res.type('html').send(html);
  } catch (e) {
    return next();
  }
});

app.use(express.static(__dirname, {
  // 💡 HTML/JS 一律不缓存：更新后刷新就能用上新代码，不会被浏览器旧缓存坑
  setHeaders(res, filePath) {
    if (/\.(html|js|mjs|css)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-store, must-revalidate');
    }
  }
})); 
// ⚠️ 地图/纪元快照会把整张 PNG 以 base64 塞进 JSON，
//    默认 100kb 上限会导致保存静默失败（413），这里必须放开。
app.use(express.json({ limit: '100mb' }));

app.use('/libs/vue', express.static(path.join(__dirname, 'node_modules/vue/dist')));
app.use('/libs/marked', express.static(path.join(__dirname, 'node_modules/marked')));
app.use('/libs/echarts', express.static(path.join(__dirname, 'node_modules/echarts/dist')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

const DOCS_DIR = path.join(__dirname, 'website/docs');
const PUBLIC_DIR = path.join(DOCS_DIR, 'public');
const ASSETS_DIR = path.join(PUBLIC_DIR, 'assets');
const FONTS_DIR = path.join(PUBLIC_DIR, 'fonts');
const LIBRARY_DIR = path.join(__dirname, 'library');
const NOVEL_FRONTEND_DIR = path.join(DOCS_DIR, 'novel'); 
const NOVEL_CHAPTERS_DIR = path.join(NOVEL_FRONTEND_DIR, 'chapters'); 

// ================= 🛟 数据安全：自动备份 / 回收站 / 版本历史 =================
const BACKUP_DIR = path.join(__dirname, '.backup');
const TRASH_DIR = path.join(__dirname, '.trash');
const HISTORY_DIR = path.join(__dirname, '.history');
const SNAPSHOT_KEEP = 10;      // 最多保留 10 份快照
const HISTORY_KEEP = 12;       // 每个文件最多保留 12 个历史版本
const HISTORY_MIN_GAP_MS = 60 * 1000;   // 同一文件 60 秒内不重复存历史

function timeStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// 拍一份全量快照（library + 站点 markdown + 关键 json）
let backupKeepSetting = SNAPSHOT_KEEP;
try {
  if (fs.existsSync(path.join(__dirname, '.backup-config.json'))) {
    const bc = fs.readJsonSync(path.join(__dirname, '.backup-config.json'));
    if (bc && Number(bc.keep) >= 3) backupKeepSetting = Math.min(50, Number(bc.keep));
  }
} catch (e) {}

async function snapshotAll(reason = 'manual') {
  const id = timeStamp();
  const dest = path.join(BACKUP_DIR, id);
  await fs.ensureDir(dest);

  if (fs.existsSync(LIBRARY_DIR)) {
    await fs.copy(LIBRARY_DIR, path.join(dest, 'library'), { overwrite: true });
  }
  // 站点里的 markdown（不复制 public / 图片，省体积）
  const docsDest = path.join(dest, 'docs');
  await fs.ensureDir(docsDest);
  const walk = async (dir, rel = '') => {
    const items = await fs.readdir(dir, { withFileTypes: true });
    for (const it of items) {
      if (it.name.startsWith('.') || it.name === 'public' || it.name === 'assets') continue;
      const src = path.join(dir, it.name);
      const out = path.join(docsDest, rel, it.name);
      if (it.isDirectory()) await walk(src, path.join(rel, it.name));
      else if (/\.(md|json)$/i.test(it.name)) {
        await fs.ensureDir(path.dirname(out));
        await fs.copy(src, out, { overwrite: true });
      }
    }
  };
  try { await walk(DOCS_DIR); } catch (e) { /* 目录不存在就跳过 */ }

  // 根目录的几个配置
  for (const f of ['version.json', 'announcement.json', 'navigation.json']) {
    const src = path.join(__dirname, f);
    if (fs.existsSync(src)) await fs.copy(src, path.join(dest, f), { overwrite: true });
  }

  await fs.writeJson(path.join(dest, 'meta.json'),
    { id, reason, at: new Date().toISOString(), files: await countFiles(dest) }, { spaces: 2 });

  // 只留最近 N 份
  const all = (await fs.readdir(BACKUP_DIR, { withFileTypes: true }))
    .filter((d) => d.isDirectory()).map((d) => d.name).sort();
  while (all.length > backupKeepSetting) {
    const old = all.shift();
    await fs.remove(path.join(BACKUP_DIR, old)).catch(() => {});
  }
  return id;
}

async function countFiles(dir) {
  let n = 0;
  const walk = async (d) => {
    for (const it of await fs.readdir(d, { withFileTypes: true })) {
      if (it.isDirectory()) await walk(path.join(d, it.name));
      else n++;
    }
  };
  await walk(dir).catch(() => {});
  return n;
}

// 存历史版本（覆盖前调用）
async function saveHistory(filePath, oldContent) {
  try {
    if (oldContent == null) return;
    const rel = path.relative(__dirname, filePath).replace(/[\\/]/g, '_');
    const dir = path.join(HISTORY_DIR, rel);
    await fs.ensureDir(dir);
    const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.md')).sort();
    // 60 秒内已存过就跳过，避免刷屏
    const last = files[files.length - 1];
    if (last) {
      const t = parseInt(last.slice(0, 15).replace('-', ''), 10);   // YYYYMMDDHHmmss
      const lastMs = new Date(
        t.toString().slice(0, 4) + '-' + t.toString().slice(4, 6) + '-' + t.toString().slice(6, 8) + 'T' +
        t.toString().slice(8, 10) + ':' + t.toString().slice(10, 12) + ':' + t.toString().slice(12, 14)
      ).getTime();
      if (Date.now() - lastMs < HISTORY_MIN_GAP_MS) return;
    }
    await fs.writeFile(path.join(dir, timeStamp() + '.md'), oldContent, 'utf-8');
    const all = (await fs.readdir(dir)).filter((f) => f.endsWith('.md')).sort();
    while (all.length > HISTORY_KEEP) {
      await fs.remove(path.join(dir, all.shift())).catch(() => {});
    }
  } catch (e) { /* 历史存不下来不能影响保存 */ }
}

// 删除 → 移进回收站（可还原）
async function moveToTrash(targetPath) {
  const rel = path.relative(__dirname, targetPath);
  const name = timeStamp() + '__' + rel.replace(/[\\/]/g, '_');
  const dest = path.join(TRASH_DIR, name);
  await fs.ensureDir(TRASH_DIR);
  await fs.move(targetPath, dest, { overwrite: true });
  await fs.writeJson(dest + '.json', { original: rel, at: new Date().toISOString() }, { spaces: 2 });
  return name;
}

fs.ensureDirSync(PUBLIC_DIR);
fs.ensureDirSync(ASSETS_DIR);
fs.ensureDirSync(FONTS_DIR);
fs.ensureDirSync(LIBRARY_DIR);
fs.ensureDirSync(NOVEL_FRONTEND_DIR);
fs.ensureDirSync(NOVEL_CHAPTERS_DIR);

app.use('/public', express.static(PUBLIC_DIR));
app.use('/assets', express.static(path.join(DOCS_DIR, 'assets')));

const IGNORE_DIRS = ['assets', 'public', 'components', 'node_modules', '.vitepress', 'website', 'novel', 'chapters'];

// ================= 图片上传配置 =================
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, ASSETS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `char_${Date.now()}${ext}`);
  }
});
const upload = multer({ storage });

app.post('/api/upload', upload.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '没有上传文件' });
  res.json({ url: `/public/assets/${req.file.filename}` });
});

// ================= 字体上传配置 =================
const fontStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, FONTS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, '_');
    cb(null, `${baseName}_${Date.now()}${ext}`);
  }
});
const uploadFont = multer({ storage: fontStorage });
// 稿件导入：放内存里解析，不落临时文件
const uploadMemory = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });

// ================= 🧰 杂项：错误上报 / 备份保留数 / 写作目标 =================
// 前端错误上报（只在真正的异常时打一行日志，不做弹窗骚扰）
app.post('/api/client-error', express.json({ limit: '32kb' }), (req, res) => {
  try {
    const b = req.body || {};
    const line = `[client-error] ${new Date().toISOString()} ${String(b.msg || '').slice(0, 300)} @ ${String(b.url || '').slice(0, 200)} ${String(b.stack || '').split('\n')[1] || ''}`;
    console.log(line);
    try { fs.appendFileSync(path.join(__dirname, 'client_error.log'), line + '\n', 'utf-8'); } catch (e) {}
  } catch (e) { /* 上报失败不能影响页面 */ }
  res.json({ ok: true });
});

// 备份保留份数（默认 10）
const BACKUP_CONFIG_FILE = path.join(__dirname, '.backup-config.json');
app.get('/api/backup/config', async (req, res) => {
  let keep = SNAPSHOT_KEEP;
  try {
    if (fs.existsSync(BACKUP_CONFIG_FILE)) {
      const d = await fs.readJson(BACKUP_CONFIG_FILE);
      if (d && Number(d.keep) >= 3) keep = Math.min(50, Number(d.keep));
    }
  } catch (e) {}
  res.json({ success: true, keep });
});
app.post('/api/backup/config', async (req, res) => {
  try {
    const keep = Math.max(3, Math.min(50, Number((req.body && req.body.keep) || 10)));
    await fs.writeJson(BACKUP_CONFIG_FILE, { keep }, { spaces: 2 });
    backupKeepSetting = keep;
    res.json({ success: true, keep });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 写作目标（月）：存在 protection-config 的 targetWords 里，这里给个专用小接口
app.get('/api/writing-goal', async (req, res) => {
  try {
    let target = 0;
    if (fs.existsSync(PROTECTION_CONFIG_FILE)) {
      const d = await fs.readJson(PROTECTION_CONFIG_FILE);
      target = Number(d.targetWords) || 0;
    }
    res.json({ success: true, target });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});
app.post('/api/writing-goal', async (req, res) => {
  try {
    const target = Math.max(0, Number((req.body && req.body.target) || 0));
    let cfg = {};
    if (fs.existsSync(PROTECTION_CONFIG_FILE)) cfg = await fs.readJson(PROTECTION_CONFIG_FILE);
    cfg.targetWords = target;
    await fs.writeJson(PROTECTION_CONFIG_FILE, cfg, { spaces: 2 });
    res.json({ success: true, target });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ================= 📥 稿件导入（txt / md / docx） =================
function decodeText(buf) {
  // 先按 UTF-8 解；出现大量替换字符就退回 GBK
  const utf8 = buf.toString('utf8');
  const bad = (utf8.match(/\uFFFD/g) || []).length;
  if (bad > 3) {
    try { return new TextDecoder('gbk').decode(buf); } catch (e) { /* 没 GBK 就用 utf8 */ }
  }
  return utf8;
}

// docx 就是 zip，正文在 word/document.xml
function docxToHtml(buf) {
  const files = unzip(buf);
  const xml = files['word/document.xml'];
  if (!xml) throw new Error('不是有效的 docx（缺少 word/document.xml）');
  const text = xml.toString('utf8');
  // 段落 = <w:p>；段内换行 = <w:br/>
  const paras = text.split(/<w:p[ >]/).slice(1).map((seg) => {
    const inner = seg.split('</w:p>')[0] || '';
    const plain = inner
      .replace(/<w:br[^>]*\/>/g, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
      .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(parseInt(d, 10)));
    return plain.split('\n').map((l) => l.trim()).filter(Boolean);
  }).filter((arr) => arr.length);
  return paras.map((arr) => arr.map((line) => `<div>&#12288;&#12288;${line}</div>`).join('')).join('');
}

app.post('/api/import/draft', uploadMemory.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: '没有收到文件' });
    const rawName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const base = path.basename(rawName).replace(/\.[^.]+$/, '') || '导入的稿件';
    const ext = (path.extname(rawName) || '').toLowerCase();

    let html = '';
    if (ext === '.docx') {
      html = docxToHtml(req.file.buffer);
    } else if (ext === '.doc') {
      return res.status(400).json({ success: false, error: '老版 .doc 不支持，请另存为 .docx 或 .txt' });
    } else {
      const text = decodeText(req.file.buffer);
      html = text.split(/\r?\n/).map((line) => {
        const t = line.trim();
        return t ? `<div>&#12288;&#12288;${t.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</div>` : '<div><br></div>';
      }).join('');
    }

    if (!html.trim()) return res.status(400).json({ success: false, error: '文件里没有可导入的文字' });

    const folder = '导入';
    const fileName = base + '.md';
    const rel = path.join(folder, fileName);
    const full = safeJoin(LIBRARY_DIR, rel);
    if (!full) return res.status(400).json({ success: false, error: '非法文件名' });
    await fs.ensureDir(path.dirname(full));

    // 同名不覆盖
    let finalRel = rel;
    if (fs.existsSync(full)) {
      finalRel = path.join(folder, base + '_' + timeStamp() + '.md');
    }
    const finalFull = safeJoin(LIBRARY_DIR, finalRel);
    await fs.writeFile(finalFull, html, 'utf-8');

    const plain = html.replace(/<[^>]+>/g, '').replace(/&#12288;/g, ' ');
    res.json({
      success: true,
      path: finalRel.replace(/\\/g, '/'),
      chars: plain.replace(/\s/g, '').length,
      paragraphs: (html.match(/<div>/g) || []).length
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/upload-font', uploadFont.single('font'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: '没有上传字体文件' });
    
    const fontName = req.body.fontName || req.file.originalname.split('.')[0];
    const fontUrl = `/public/fonts/${req.file.filename}`;
    const cssPath = path.join(PUBLIC_DIR, 'fonts.css');

    const fontFaceRule = `\n@font-face {\n  font-family: '${fontName}';\n  src: url('${fontUrl}');\n  font-display: swap;\n}\n`;
    await fs.appendFile(cssPath, fontFaceRule, 'utf-8');

    const jsonPath = path.join(PUBLIC_DIR, 'system-fonts.json');
    let fontsList = fs.existsSync(jsonPath) ? await fs.readJson(jsonPath) : [];
    if(!fontsList.includes(fontName)) {
      fontsList.push(fontName);
      await fs.writeJson(jsonPath, fontsList, { spaces: 2 });
    }

    res.json({ success: true, fontName });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/fonts', async (req, res) => {
  const jsonPath = path.join(PUBLIC_DIR, 'system-fonts.json');
  if (!fs.existsSync(jsonPath)) await fs.writeJson(jsonPath, []);
  res.json(await fs.readJson(jsonPath));
});

// ================= 文章接口 =================
app.get('/api/files', async (req, res) => {
  const getTree = async (dir, isRoot = false) => {
    const files = await fs.readdir(dir);
    const tree = [];
    for (const file of files) {
      if (IGNORE_DIRS.includes(file) || file.startsWith('.')) continue;
      
      const fullPath = path.join(dir, file);
      const stat = await fs.stat(fullPath);
      
      if (stat.isDirectory()) {
        // 💡 文件夹也要带 path：否则在文章编辑里删文件夹时 path 是 undefined，
        //    服务端 path.join(DOCS_DIR, undefined) 直接抛 TypeError
        tree.push({
          name: file,
          type: 'folder',
          path: path.relative(DOCS_DIR, fullPath).replace(/\\/g, '/'),
          children: await getTree(fullPath, false)
        });
      } else if (file.endsWith('.md')) {
        if (isRoot) continue; 
        tree.push({ name: file, type: 'file', path: path.relative(DOCS_DIR, fullPath) });
      }
    }
    return tree;
  };
  res.json(await getTree(DOCS_DIR, true));
});

app.get('/api/file', async (req, res) => {
  try {
    const filePath = safeJoin(DOCS_DIR, req.query.path);
    if (!filePath) return res.status(400).json({ content: '', error: '非法路径' });
    if (fs.existsSync(filePath)) {
      const content = await fs.readFile(filePath, 'utf-8');
      res.json({ content });
    } else {
      res.json({ content: '' });
    }
  } catch (error) {
    res.json({ content: '' });
  }
});

app.post('/api/file', async (req, res) => {
  const filePath = safeJoin(DOCS_DIR, req.body.path);
  if (!filePath) return res.status(400).json({ success: false, error: '非法路径' });
  await fs.ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, req.body.content, 'utf-8');
  res.json({ success: true });
});

// ================= 智能删除接口 =================
app.post('/api/delete', async (req, res) => {
  try {
    const targetPath = req.body && req.body.path;
    // 💡 先校验：path 必须是字符串，否则 path.join 会抛 TypeError
    if (typeof targetPath !== 'string' || !targetPath.trim()) {
      return res.status(400).json({ error: '缺少有效的 path 参数（文件夹和文件都必须带 path）' });
    }
    if (/[\\/]\.\./.test(targetPath) || path.isAbsolute(targetPath)) {
      return res.status(403).json({ error: '非法路径' });
    }

    const fullPath = path.resolve(DOCS_DIR, targetPath);
    const docsRoot = path.resolve(DOCS_DIR) + path.sep;
    if (!fullPath.startsWith(docsRoot)) return res.status(403).json({ error: '非法路径' });

    if (fs.existsSync(fullPath)) {
      await fs.remove(fullPath); 
      
      const treePath = path.join(PUBLIC_DIR, 'world-tree.json');
      if (fs.existsSync(treePath)) {
        let treeData = await fs.readJson(treePath);
        const cleanPath = targetPath.replace(/\\/g, '/');
        
        const cleanTree = (nodes) => {
          for (let i = nodes.length - 1; i >= 0; i--) {
            const node = nodes[i];
            if (node.type === 'file') {
              const nodeSlug = node.slug.replace(/^\//, '');
              if (targetPath.endsWith('.md')) {
                 if (nodeSlug === cleanPath || nodeSlug === cleanPath.replace('.md', '')) {
                   nodes.splice(i, 1);
                 }
              } else {
                 if (nodeSlug.startsWith(cleanPath + '/')) {
                   nodes.splice(i, 1);
                 }
              }
            } else if (node.children) {
              cleanTree(node.children);
            }
          }
        };
        cleanTree(treeData);
        await fs.writeJson(treePath, treeData, { spaces: 2 });
      }
      res.json({ success: true });
    } else {
      res.status(404).json({ error: '文件不存在' });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ================= 时间线接口 =================
app.get('/api/timeline', async (req, res) => {
  const filePath = path.join(PUBLIC_DIR, 'timeline.json');
  if (!fs.existsSync(filePath)) await fs.writeJson(filePath, []);
  res.json(await fs.readJson(filePath));
});
app.post('/api/timeline', async (req, res) => {
  await fs.writeJson(path.join(PUBLIC_DIR, 'timeline.json'), req.body, { spaces: 2 });
  res.json({ success: true });
});

// ================= 人物档案接口 =================
app.get('/api/characters', async (req, res) => {
  const filePath = path.join(PUBLIC_DIR, 'characters.json');
  if (!fs.existsSync(filePath)) await fs.writeJson(filePath, []);
  res.json(await fs.readJson(filePath));
});
app.post('/api/characters', async (req, res) => {
  await fs.writeJson(path.join(PUBLIC_DIR, 'characters.json'), req.body, { spaces: 2 });
  res.json({ success: true });
});

// ================= 图谱接口 =================
app.get('/api/graph', async (req, res) => {
  const filePath = path.join(PUBLIC_DIR, 'graph.json');
  if (!fs.existsSync(filePath)) await fs.writeJson(filePath, { nodes: [], links: [] });
  res.json(await fs.readJson(filePath));
});
app.post('/api/graph', async (req, res) => {
  await fs.writeJson(path.join(PUBLIC_DIR, 'graph.json'), req.body, { spaces: 2 });
  res.json({ success: true });
});

// ================= 金融系统接口 =================
app.get('/api/finance', async (req, res) => {
  const filePath = path.join(PUBLIC_DIR, 'finance.json');
  if (!fs.existsSync(filePath)) {
    // 💡 全新安装不该看到作者的示例数据：给空表，让用户自己填
    await fs.writeJson(filePath, {
      items: [],
      stocks: [],
      currencies: []
    }, { spaces: 2 });
  }
  res.json(await fs.readJson(filePath));
});
app.post('/api/finance', async (req, res) => {
  await fs.writeJson(path.join(PUBLIC_DIR, 'finance.json'), req.body, { spaces: 2 });
  res.json({ success: true });
});

// ================= 世界观树接口 =================
app.get('/api/world-tree', async (req, res) => {
  const filePath = path.join(PUBLIC_DIR, 'world-tree.json');
  if (!fs.existsSync(filePath)) await fs.writeJson(filePath, [], { spaces: 2 });
  let treeData = await fs.readJson(filePath);
  
  let needMigration = false;
  treeData = treeData.map(cat => {
    if (cat.category !== undefined && cat.type === undefined) {
      needMigration = true;
      return {
        type: 'folder', name: cat.category, icon: cat.icon || '📁',
        children: (cat.items || []).map(item => ({ type: 'file', name: item.title, slug: item.slug, desc: item.desc }))
      };
    }
    return cat;
  });
  
  if (needMigration) await fs.writeJson(filePath, treeData, { spaces: 2 });
  res.json(treeData);
});
app.post('/api/world-tree', async (req, res) => {
  await fs.writeJson(path.join(PUBLIC_DIR, 'world-tree.json'), req.body, { spaces: 2 });
  res.json({ success: true });
});

// ================= 智能创建文档接口 =================
app.post('/api/create-doc', async (req, res) => {
  try {
    const { path: docPath, title } = req.body;
    let cleanPath = docPath.replace(/^\//, '');
    if (!cleanPath.endsWith('.md')) cleanPath += '.md';
    
    const fullPath = path.join(DOCS_DIR, cleanPath);
    if (fs.existsSync(fullPath)) return res.json({ success: true, existed: true });
    
    await fs.ensureDir(path.dirname(fullPath));
    await fs.writeFile(fullPath, `# ${title || '新设定'}\n\n开始编写你的故事...\n`, 'utf-8');
    res.json({ success: true, existed: false });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ================= 自动同步文章到世界观树 =================
app.post('/api/sync-tree', async (req, res) => {
  try {
    const treePath = path.join(PUBLIC_DIR, 'world-tree.json');
    let treeData = fs.existsSync(treePath) ? await fs.readJson(treePath) : [];
    
    const allMdFiles = [];
    const dirSet = new Set();
    const scanDir = (dir, baseDir) => {
      const files = fs.readdirSync(dir);
      for (const file of files) {
        if (IGNORE_DIRS.includes(file) || file.startsWith('.')) continue;

        const fullPath = path.join(dir, file);
        if (fs.statSync(fullPath).isDirectory()) {
          dirSet.add(path.relative(baseDir, fullPath).replace(/\\/g, '/'));
          scanDir(fullPath, baseDir);
        } else if (file.endsWith('.md') && file !== 'index.md') {
          const rel = path.relative(baseDir, fullPath).replace(/\\/g, '/');
          // 💡 只收「子目录里」的页面：docs 根目录下那些是系统页（地图/时间线/历史模拟…），
          //    不属于世界观设定，收进树里只会污染结构
          if (rel.includes('/')) allMdFiles.push(rel);
        }
      }
    };
    scanDir(DOCS_DIR, DOCS_DIR);

    let addedCount = 0;
    const existingSlugs = new Set();
    const collectSlugs = (nodes) => {
      nodes.forEach(node => {
        if (node.type === 'file') existingSlugs.add(node.slug.replace(/^\//, ''));
        if (node.children) collectSlugs(node.children);
      });
    };
    collectSlugs(treeData);

    allMdFiles.forEach(mdFile => {
      const slug = mdFile.replace('.md', '');
      if (existingSlugs.has(slug)) return; 

      const parts = slug.split('/');
      let currentLevel = treeData;

      parts.forEach((part, index) => {
        const isFile = index === parts.length - 1;
        let existing = currentLevel.find(n => n.name === part);

        if (!existing) {
          if (isFile) {
            existing = { type: 'file', name: part, slug: `/${slug}`, desc: '系统自动提取的设定条目，可在此修改描述。' };
            currentLevel.push(existing);
            addedCount++;
          } else {
            existing = { type: 'folder', name: part, icon: '📁', children: [], auto: true };
            currentLevel.push(existing);
          }
        }
        if (!isFile) {
          if(!existing.children) existing.children = [];
          currentLevel = existing.children;
        }
      });
    });

    // 💡 反向同步：物理文件已被删除的条目，从树里移除（只删树节点，不动文件）
    const existSet = new Set(allMdFiles.map(f => f.replace('.md', '')));
    let removedCount = 0;
    const prune = (nodes, prefix) => {
      for (let i = nodes.length - 1; i >= 0; i--) {
        const node = nodes[i];
        const rel = prefix ? `${prefix}/${node.name}` : node.name;
        if (node.type === 'file') {
          const key = String(node.slug || '').replace(/^\//, '');
          if (key && !existSet.has(key)) { nodes.splice(i, 1); removedCount++; }
        } else if (Array.isArray(node.children)) {
          prune(node.children, rel);
          // 空分类：由同步自动创建、且磁盘上目录已不存在的，一并清掉
          // （手工建的分类不动，避免刚添加就被删）
          if (node.children.length === 0 && node.auto && !dirSet.has(rel)) {
            nodes.splice(i, 1); removedCount++;
          }
        }
      }
    };
    prune(treeData, '');

    await fs.writeJson(treePath, treeData, { spaces: 2 });
    res.json({ success: true, addedCount, removedCount, treeData });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ================= 地图系统接口 =================
app.get('/api/map', async (req, res) => {
  const filePath = path.join(PUBLIC_DIR, 'map.json');
  if (!fs.existsSync(filePath)) {
    await fs.writeJson(filePath, { image: '', markers: [] }, { spaces: 2 });
  }
  res.json(await fs.readJson(filePath));
});

app.post('/api/map', async (req, res) => {
  await fs.writeJson(path.join(PUBLIC_DIR, 'map.json'), req.body, { spaces: 2 });
  res.json({ success: true });
});

// ================= 历史推演接口 =================
// 设计原则：事件是唯一真相，版图由「据点归属 + 重新划分」算出来
const HISTORY_FILE = path.join(PUBLIC_DIR, 'history.json');
const HISTORY_DEFAULT = {
  version: 1,
  grid: { cols: 400, rows: 225 },
  epochs: [
    { id: 'e1', name: '第一纪元 · 开拓', start: '开元元年', end: '开元 320', ordinal: 1 }
  ],
  states: [],
  sites: [],
  events: []
};

app.get('/api/history', async (req, res) => {
  if (!fs.existsSync(HISTORY_FILE)) {
    await fs.writeJson(HISTORY_FILE, HISTORY_DEFAULT, { spaces: 2 });
  }
  res.json(await fs.readJson(HISTORY_FILE));
});

app.post('/api/history', async (req, res) => {
  await fs.writeJson(HISTORY_FILE, req.body, { spaces: 2 });
  res.json({ success: true });
});

// ================= 版本信息（仪表盘展示用） =================
// 本地 version.json + 远端 version.json 对比，结果缓存 5 分钟，避免每次刷新都打网络
let versionCache = { at: 0, data: null };
const VERSION_CACHE_MS = 5 * 60 * 1000;

app.get('/api/version', async (req, res) => {
  try {
    const force = String(req.query.force || '') === '1';
    const cacheTtl = versionCache.ttl || VERSION_CACHE_MS;
    if (!force && versionCache.data && (Date.now() - versionCache.at) < cacheTtl) {
      return res.json({ ...versionCache.data, cached: true });
    }
    const local = await readLocalVersion();
    const cfg = await readUpdateConfig();

    // 逐个源去问（并行），把每个仓库的版本都带回去
    const list = Array.isArray(cfg.sources) ? cfg.sources : [];
    const results = await Promise.all(list.map(async (s) => {
      const platform = s.repo.host === 'gitee.com' ? 'gitee' : 'github';
      const base = {
        platform: platform,
        label: platform === 'gitee' ? 'Gitee' : 'GitHub',
        repo: `${s.repo.owner}/${s.repo.repo}`,
        url: s.repo.pageUrl,
        branch: s.branch
      };
      try {
        // 💡 每个来源最多等 5 秒：断网时不会再一个源一个源地干等
        const v = await Promise.race([
          fetchRemoteVersion(s.repo, s.branch),
          new Promise((_, reject) => setTimeout(() => reject(new Error('超时（可能是断网）')), 5000))
        ]);
        return { ...base, ok: true, version: v.id, pushedAt: v.pushedAt || '' };
      } catch (e) {
        return { ...base, ok: false, version: '', error: e.message };
      }
    }));

    let good = results.filter(r => r.ok);

    // 💡 一次失败可能只是瞬时抖动（比如刚推送完、Gitee 正在更新）：
    //    稍等一下重试一轮，尽量别让用户看到「无法获取远程版本」
    if (!good.length) {
      await new Promise((r) => setTimeout(r, 400));
      const retry = await Promise.all(list.map(async (s) => {
        const platform = s.repo.host === 'gitee.com' ? 'gitee' : 'github';
        try {
          const v = await fetchRemoteVersion(s.repo, s.branch);
          return { ok: true, platform, repo: `${s.repo.owner}/${s.repo.repo}`, version: v.id };
        } catch (e) {
          return { ok: false, platform, repo: `${s.repo.owner}/${s.repo.repo}`, error: e.message };
        }
      }));
      if (retry.some((r) => r.ok)) {
        for (let i = 0; i < retry.length; i++) if (retry[i].ok) results[i] = retry[i];
        good = retry.filter((r) => r.ok);
      }
    }
    // 💡 取「所有成功来源里最新的那个版本号」，而不是第一个成功的。
    //    原因：Gitee 镜像常常滞后于 GitHub，先问到的 Gitee 会把新版本盖住。
    const byVersion = good.slice().sort((a, b) => String(b.version).localeCompare(String(a.version)));
    const primary = byVersion[0] || null;
    const latest = primary ? primary.version : '';

    // 版本号形如 20261119-223352，可直接按字符串比较
    const cmp = (a, b) => String(a).localeCompare(String(b));
    let relation = null;   // 'newer' | 'same' | 'localNewer'
    if (latest && local.id) {
      const c = cmp(latest, local.id);
      relation = c > 0 ? 'newer' : (c < 0 ? 'localNewer' : 'same');
    }

    const data = {
      current: local.id || '',
      latest: latest,
      relation,
      hasUpdate: relation === 'newer' ? true : (relation === 'same' ? false : null),
      // 主用来源（版本最新的仓库）
      source: primary ? `${primary.platform}/${primary.repo}` : '',
      platform: primary ? primary.platform : '',
      platformLabel: primary ? primary.label : '',
      repo: primary ? primary.repo : '',
      repoUrl: primary ? primary.url : '',
      // 全部来源明细（含失败的）
      sources: results,
      error: good.length ? '' : (results[0] ? results[0].error : '没有配置更新源'),
      checkedAt: Date.now()
    };
    // 💡 全部来源都失败（多半是断网）时，只缓存 60 秒，避免频繁重试又长时间等待
    const allFailed = good.length === 0;
    versionCache = { at: Date.now(), data: data, ttl: allFailed ? 15000 : VERSION_CACHE_MS };
    res.json(data);
  } catch (e) {
    res.json({ current: '', latest: '', hasUpdate: null, error: e.message, sources: [] });
  }
});

// ================= 高级剧情线管理接口 =================
app.get('/api/plotline', async (req, res) => {
  const filePath = path.join(PUBLIC_DIR, 'plotline.json');
  if (!fs.existsSync(filePath)) {
    // 💡 全新安装从空白大纲开始，不要塞示例卷章
    const defaultData = [];
    await fs.writeJson(filePath, defaultData, { spaces: 2 });
  }
  res.json(await fs.readJson(filePath));
});

app.post('/api/plotline', async (req, res) => {
  await fs.writeJson(path.join(PUBLIC_DIR, 'plotline.json'), req.body, { spaces: 2 });
  res.json({ success: true });
});

// ================= 小说书库独立接口 =================
app.get('/api/library/tree', async (req, res) => {
  try {
    const getTree = async (dir) => {
      const files = await fs.readdir(dir);
      const tree = [];
      for (const file of files) {
        if (file.startsWith('.')) continue;
        const fullPath = path.join(dir, file);
        const stat = await fs.stat(fullPath);
        if (stat.isDirectory()) {
          tree.push({ name: file, type: 'folder', children: await getTree(fullPath) });
        } else if (file.endsWith('.md')) {
          tree.push({ name: file, type: 'file', path: path.relative(LIBRARY_DIR, fullPath).replace(/\\/g, '/') });
        }
      }
      // 💡 排序规则（之前的写法永远返回 1，等于没排，所以章节顺序是乱的）：
      //    1. 文件夹在前
      //    2. 有数字前缀的按数字大小（第2章 < 第10章）
      //    3. 其余按中文拼音，且数字按数值比较
      const numPrefix = (n) => {
        const m = /^(\d+)/.exec(String(n));
        return m ? parseInt(m[1], 10) : null;
      };
      tree.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
        const na = numPrefix(a.name);
        const nb = numPrefix(b.name);
        if (na !== null && nb !== null && na !== nb) return na - nb;
        return String(a.name).localeCompare(String(b.name), 'zh-CN', { numeric: true });
      });
      return tree;
    };
    res.json(await getTree(LIBRARY_DIR));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/library/file', async (req, res) => {
  try {
    const filePath = safeJoin(LIBRARY_DIR, req.query.path);
    if (!filePath) return res.status(400).json({ content: '', error: '非法路径' });
    if (fs.existsSync(filePath)) {
      res.json({ content: await fs.readFile(filePath, 'utf-8') });
    } else {
      res.json({ content: '' });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/library/file', async (req, res) => {
  try {
    const filePath = safeJoin(LIBRARY_DIR, req.body.path);
    if (!filePath) return res.status(400).json({ success: false, error: '非法路径' });
    await fs.ensureDir(path.dirname(filePath));
    // 🛟 覆盖前留一份历史版本（60 秒内不重复存）
    if (fs.existsSync(filePath)) {
      const old = await fs.readFile(filePath, 'utf-8').catch(() => null);
      if (old != null && old !== req.body.content) await saveHistory(filePath, old);
    }
    await fs.writeFile(filePath, req.body.content, 'utf-8');
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/library/delete', async (req, res) => {
  try {
    const targetPath = safeJoin(LIBRARY_DIR, req.body.path);
    if (!targetPath) return res.status(400).json({ success: false, error: '非法路径' });
    if (!targetPath.startsWith(LIBRARY_DIR)) return res.status(403).json({ error: '非法路径' });
    if (fs.existsSync(targetPath)) {
      // 🗑 删除进回收站，30 天内可还原
      const trashName = await moveToTrash(targetPath);
      res.json({ success: true, trash: trashName });
    } else {
      res.status(404).json({ error: '文件不存在' });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/library/rename', async (req, res) => {
  try {
    const { oldPath, newName } = req.body;
    if (!oldPath || !newName) return res.status(400).json({ error: '参数不全' });

    const oldFullPath = path.join(LIBRARY_DIR, oldPath);
    if (!fs.existsSync(oldFullPath)) return res.status(404).json({ error: '原文件不存在' });

    const isFolder = fs.statSync(oldFullPath).isDirectory();
    const parentDir = path.dirname(oldFullPath);

    let newFileName = newName.trim();
    if (!isFolder && !newFileName.endsWith('.md')) newFileName += '.md';

    const newFullPath = path.join(parentDir, newFileName);

    if (fs.existsSync(newFullPath)) return res.status(400).json({ error: '该名称已存在' });

    await fs.rename(oldFullPath, newFullPath);
    res.json({ success: true });
  } catch (error) { 
    res.status(500).json({ error: error.message }); 
  }
});

// ================= 🛟 数据安全接口 =================
// 备份列表
app.get('/api/backup/list', async (req, res) => {
  try {
    await fs.ensureDir(BACKUP_DIR);
    const dirs = (await fs.readdir(BACKUP_DIR, { withFileTypes: true }))
      .filter((d) => d.isDirectory()).map((d) => d.name).sort().reverse();
    const list = [];
    for (const id of dirs) {
      let meta = null;
      try { meta = await fs.readJson(path.join(BACKUP_DIR, id, 'meta.json')); } catch (e) {}
      const st = await fs.stat(path.join(BACKUP_DIR, id)).catch(() => null);
      list.push({
        id,
        at: meta ? meta.at : (st ? st.mtime.toISOString() : ''),
        reason: meta ? meta.reason : '',
        files: meta ? meta.files : 0
      });
    }
    res.json({ success: true, list, dir: '.backup' });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 手动备份
app.post('/api/backup/create', async (req, res) => {
  try {
    const id = await snapshotAll(req.body && req.body.reason ? String(req.body.reason) : 'manual');
    res.json({ success: true, id });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 从快照恢复（恢复前先备份当前状态，避免越恢复越糟）
app.post('/api/backup/restore', async (req, res) => {
  try {
    const id = String((req.body && req.body.id) || '');
    if (!/^\d{8}-\d{6}$/.test(id)) return res.status(400).json({ success: false, error: '快照 ID 不合法' });
    const src = path.join(BACKUP_DIR, id);
    if (!fs.existsSync(src)) return res.status(404).json({ success: false, error: '快照不存在' });

    await snapshotAll('before-restore');

    const libSrc = path.join(src, 'library');
    if (fs.existsSync(libSrc)) {
      await fs.remove(LIBRARY_DIR).catch(() => {});
      await fs.copy(libSrc, LIBRARY_DIR, { overwrite: true });
    }
    const docsSrc = path.join(src, 'docs');
    if (fs.existsSync(docsSrc)) {
      const walk = async (dir, rel = '') => {
        for (const it of await fs.readdir(dir, { withFileTypes: true })) {
          const s = path.join(dir, it.name);
          const d = path.join(DOCS_DIR, rel, it.name);
          if (it.isDirectory()) { await fs.ensureDir(d); await walk(s, path.join(rel, it.name)); }
          else { await fs.ensureDir(path.dirname(d)); await fs.copy(s, d, { overwrite: true }); }
        }
      };
      await walk(docsSrc);
    }
    res.json({ success: true, id });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 回收站列表
app.get('/api/trash/list', async (req, res) => {
  try {
    await fs.ensureDir(TRASH_DIR);
    const items = (await fs.readdir(TRASH_DIR)).filter((f) => !f.endsWith('.json')).sort().reverse();
    const list = [];
    for (const name of items) {
      let meta = null;
      try { meta = await fs.readJson(path.join(TRASH_DIR, name + '.json')); } catch (e) {}
      const st = await fs.stat(path.join(TRASH_DIR, name)).catch(() => null);
      list.push({
        name,
        original: meta ? meta.original : name,
        at: meta ? meta.at : (st ? st.mtime.toISOString() : ''),
        size: st ? st.size : 0,
        isDir: st ? st.isDirectory() : false
      });
    }
    res.json({ success: true, list });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 从回收站还原
app.post('/api/trash/restore', async (req, res) => {
  try {
    const name = String((req.body && req.body.name) || '');
    if (!name || name.includes('/') || name.includes('\\')) return res.status(400).json({ success: false, error: '参数不合法' });
    const src = path.join(TRASH_DIR, name);
    if (!fs.existsSync(src)) return res.status(404).json({ success: false, error: '回收站里没有这个文件' });
    let meta = {};
    try { meta = await fs.readJson(path.join(TRASH_DIR, name + '.json')); } catch (e) {}
    const original = meta.original || path.join('library', name);
    const dest = path.join(__dirname, original);
    // 目标已存在就加时间后缀，绝不覆盖
    let finalDest = dest;
    if (fs.existsSync(finalDest)) {
      const ext = path.extname(dest);
      finalDest = dest.slice(0, dest.length - ext.length) + '_还原' + timeStamp() + ext;
    }
    await fs.ensureDir(path.dirname(finalDest));
    await fs.move(src, finalDest, { overwrite: false });
    await fs.remove(path.join(TRASH_DIR, name + '.json')).catch(() => {});
    res.json({ success: true, path: path.relative(__dirname, finalDest) });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 某个文件的历史版本
app.get('/api/history/list', async (req, res) => {
  try {
    const rel = String(req.query.path || '');
    if (!rel) return res.status(400).json({ success: false, error: '缺少 path' });
    const full = safeJoin(LIBRARY_DIR, rel);
    if (!full) return res.status(400).json({ success: false, error: '非法路径' });
    const key = path.relative(__dirname, full).replace(/[\\/]/g, '_');
    const dir = path.join(HISTORY_DIR, key);
    if (!fs.existsSync(dir)) return res.json({ success: true, list: [] });
    const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.md')).sort().reverse();
    res.json({ success: true, list: files, key });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 读取某个历史版本内容
app.get('/api/history/file', async (req, res) => {
  try {
    const rel = String(req.query.path || '');
    const file = String(req.query.file || '');
    if (!rel || !/^\d{8}-\d{6}\.md$/.test(file)) return res.status(400).json({ success: false, error: '参数不合法' });
    const full = safeJoin(LIBRARY_DIR, rel);
    if (!full) return res.status(400).json({ success: false, error: '非法路径' });
    const key = path.relative(__dirname, full).replace(/[\\/]/g, '_');
    const src = path.join(HISTORY_DIR, key, file);
    if (!fs.existsSync(src)) return res.status(404).json({ success: false, error: '版本不存在' });
    res.json({ success: true, content: await fs.readFile(src, 'utf-8') });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 把历史版本写回当前文件（同样先留一份现版本）
app.post('/api/history/restore', async (req, res) => {
  try {
    const rel = String((req.body && req.body.path) || '');
    const file = String((req.body && req.body.file) || '');
    if (!rel || !/^\d{8}-\d{6}\.md$/.test(file)) return res.status(400).json({ success: false, error: '参数不合法' });
    const full = safeJoin(LIBRARY_DIR, rel);
    if (!full) return res.status(400).json({ success: false, error: '非法路径' });
    const key = path.relative(__dirname, full).replace(/[\\/]/g, '_');
    const src = path.join(HISTORY_DIR, key, file);
    if (!fs.existsSync(src)) return res.status(404).json({ success: false, error: '版本不存在' });
    if (fs.existsSync(full)) {
      const cur = await fs.readFile(full, 'utf-8').catch(() => null);
      if (cur != null) await saveHistory(full, cur);
    }
    await fs.copy(src, full, { overwrite: true });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 导出整站备份包（library + 站点 md/json + 配置）
app.get('/api/backup/export', async (req, res) => {
  try {
    const entries = [];
    entries.push(...collectFiles(LIBRARY_DIR, 'library', (f, n) => /\.(md|json|txt)$/i.test(n)));
    entries.push(...collectFiles(DOCS_DIR, 'docs', (f, n) => {
      if (f.includes(path.sep + 'public' + path.sep)) return false;
      return /\.(md|json)$/i.test(n);
    }));
    for (const f of ['version.json', 'announcement.json', 'navigation.json', 'package.json']) {
      const p = path.join(__dirname, f);
      if (fs.existsSync(p)) entries.push({ name: f, data: fs.readFileSync(p) });
    }
    entries.push({
      name: 'README.txt',
      data: `备份包\n生成时间：${new Date().toLocaleString('zh-CN')}\n文件数：${entries.length}\n\n恢复方法：把 library/ 和 docs/ 覆盖回项目对应目录即可。\n`
    });

    const zip = zipStore(entries);
    const name = '幻想域备份_' + timeStamp() + '.zip';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.send(zip);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 🌐 本地同步：把 library 里的章节复制到前台站点（不推送、不发版）
app.post('/api/novel/sync', async (req, res) => {
  try {
    const msgs = await syncNovelToFrontend();
    // 统计一下同步了多少章
    let count = 0;
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const st = fs.statSync(full);
        if (st.isDirectory()) walk(full);
        else if (name.endsWith('.md')) count++;
      }
    };
    walk(NOVEL_CHAPTERS_DIR);
    res.json({ success: true, log: msgs.join('\n'), chapters: count });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 导出 EPUB（网文/电子书标准格式）
app.get('/api/library/export/epub', async (req, res) => {
  try {
    const bookName = String(req.query.book || '');
    if (!bookName) return res.status(400).send('缺少书籍名称');
    const bookDir = path.join(LIBRARY_DIR, bookName);
    if (!fs.existsSync(bookDir)) return res.status(404).send('找不到这本书');

    const files = fs.readdirSync(bookDir).filter((f) => f.endsWith('.md') && !f.startsWith('.'));
    files.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));

    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const toParagraphs = (raw) => {
      const text = raw
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(div|p)>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&#12288;/g, '　')
        .replace(/&nbsp;/g, ' ')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      return text.split('\n').map((l) => l.trim()).filter(Boolean);
    };

    const chapters = files.map((f, i) => ({
      id: 'ch' + (i + 1),
      title: f.replace(/\.md$/, ''),
      paras: toParagraphs(fs.readFileSync(path.join(bookDir, f), 'utf-8'))
    }));

    const entries = [];
    // mimetype 必须是第一个文件且不压缩
    entries.push({ name: 'mimetype', data: 'application/epub+zip' });
    entries.push({
      name: 'META-INF/container.xml',
      data: '<?xml version="1.0" encoding="UTF-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>\n</container>'
    });
    entries.push({
      name: 'OEBPS/styles.css',
      data: `body { font-family: serif; line-height: 1.8; }\np { text-indent: 2em; margin: 0.6em 0; }\nh2 { text-align: center; margin: 1em 0; }`
    });

    chapters.forEach((ch) => {
      const body = ch.paras.map((p) => `<p>${esc(p)}</p>`).join('\n');
      entries.push({
        name: `OEBPS/${ch.id}.xhtml`,
        data: `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml">\n<head><meta charset="utf-8"/><title>${esc(ch.title)}</title><link rel="stylesheet" href="styles.css"/></head>\n<body><h2>${esc(ch.title)}</h2>\n${body}\n</body></html>`
      });
    });

    const manifest = chapters.map((c) => `<item id="${c.id}" href="${c.id}.xhtml" media-type="application/xhtml+xml"/>`).join('\n');
    const spine = chapters.map((c) => `<itemref idref="${c.id}"/>`).join('\n');
    entries.push({
      name: 'OEBPS/content.opf',
      data: `<?xml version="1.0" encoding="UTF-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="BookId">\n<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n  <dc:title>${esc(bookName)}</dc:title>\n  <dc:language>zh-CN</dc:language>\n  <dc:identifier id="BookId">urn:uuid:${Date.now()}</dc:identifier>\n</metadata>\n<manifest>\n<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>\n<item id="css" href="styles.css" media-type="text/css"/>\n${manifest}\n</manifest>\n<spine toc="ncx">\n${spine}\n</spine>\n</package>`
    });
    entries.push({
      name: 'OEBPS/toc.ncx',
      data: `<?xml version="1.0" encoding="UTF-8"?>\n<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">\n<head><meta name="dtb:uid" content="urn:uuid:${Date.now()}"/></head>\n<docTitle><text>${esc(bookName)}</text></docTitle>\n<navMap>\n${chapters.map((c, i) => `<navPoint id="np${i}" playOrder="${i + 1}"><navLabel><text>${esc(c.title)}</text></navLabel><content src="${c.id}.xhtml"/></navPoint>`).join('\n')}\n</navMap>\n</ncx>`
    });

    const zip = zipStore(entries);
    const name = `${bookName}_${timeStamp()}.epub`;
    res.setHeader('Content-Type', 'application/epub+zip');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.send(zip);
  } catch (e) {
    res.status(500).send('导出失败：' + e.message);
  }
});

// 💡 核心升级：一键导出多格式
app.get('/api/library/export', async (req, res) => {
  try {
    const bookName = req.query.book;
    const format = req.query.format || 'html'; // 'html', 'txt', 'novel'
    if (!bookName) return res.status(400).send('缺少书籍名称');

    const bookDir = path.join(LIBRARY_DIR, bookName);
    if (!fs.existsSync(bookDir)) return res.status(404).send('找不到该书籍文件夹');

    const files = fs.readdirSync(bookDir).filter(f => f.endsWith('.md') && !f.startsWith('.'));
    files.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));

    if (format === 'txt' || format === 'novel') {
      let allText = '';
      for (const file of files) {
        const title = file.replace('.md', '');
        const rawContent = fs.readFileSync(path.join(bookDir, file), 'utf-8');
        
        // 去除 HTML 标签，转回纯文本
        let cleanText = rawContent
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<\/div>/gi, '\n')
          .replace(/<\/p>/gi, '\n')
          .replace(/<[^>]+>/g, '')
          .replace(/&#12288;/g, '　')
          .replace(/&nbsp;/g, ' ')
          .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

        // 清理多余空行，去除行首尾空白
        cleanText = cleanText.split('\n').map(line => line.trim()).filter(line => line !== '').join('\n');

        if (format === 'novel') {
          // 网文格式：章节标题独占一行，正文首行全角缩进
          const paragraphs = cleanText.split('\n').filter(p => p.trim() !== '');
          allText += `\n\n${title}\n\n`;
          paragraphs.forEach(p => {
             // 如果已经有缩进就不重复加了
             if (p.startsWith('　　')) allText += `${p}\n`;
             else allText += `　　${p}\n`;
          });
        } else {
          // 纯 TXT 格式
          allText += `\n\n===== ${title} =====\n\n${cleanText}\n`;
        }
      }

      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(bookName)}.txt"`);
      return res.send(allText);
    }

    // 默认 HTML 格式
    let tocHtml = '<ul>';
    let contentHtml = '';

    for (const file of files) {
      const title = file.replace('.md', '');
      const rawContent = fs.readFileSync(path.join(bookDir, file), 'utf-8');
      const parsedHtml = marked.parse(rawContent);

      tocHtml += `<li><a href="#chapter-${title}">${title}</a></li>`;
      contentHtml += `<div class="chapter" id="chapter-${title}">${parsedHtml}</div><div class="page-break"></div>`;
    }
    tocHtml += '</ul>';

    const htmlTemplate = `
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>${bookName} - 小说集</title>
  <style>
    body { font-family: 'Microsoft YaHei', 'PingFang SC', sans-serif; background-color: #f4f4f4; color: #333; line-height: 2; margin: 0; padding: 0; font-size: 18px; }
    .container { max-width: 800px; margin: 0 auto; background: #fff; padding: 60px 80px; box-shadow: 0 10px 30px rgba(0,0,0,0.1); border-radius: 8px; margin-top: 40px; margin-bottom: 40px; }
    h1.book-title { text-align: center; font-size: 36px; color: #111; margin-bottom: 10px; }
    .book-subtitle { text-align: center; color: #888; font-size: 16px; margin-bottom: 50px; border-bottom: 1px solid #eee; padding-bottom: 20px; }
    .toc { background: #f9f9f9; padding: 30px; border-radius: 8px; margin-bottom: 50px; }
    .toc h2 { margin-top: 0; font-size: 24px; color: #222; }
    .toc ul { list-style: none; padding: 0; }
    .toc li { margin-bottom: 15px; }
    .toc a { color: #0e639c; text-decoration: none; font-size: 16px; font-weight: bold; transition: color 0.2s; }
    .toc a:hover { color: #1177bb; text-decoration: underline; }
    .chapter { margin-bottom: 40px; }
    .chapter h1 { font-size: 28px; text-align: center; margin-bottom: 30px; color: #111; }
    .chapter h2, .chapter h3 { color: #333; margin-top: 30px; }
    .chapter p { text-indent: 2em; margin: 15px 0; text-align: justify; }
    .chapter div { text-indent: 2em; margin: 10px 0; }
    .page-break { page-break-after: always; border-bottom: 1px dashed #ccc; margin: 40px 0; }
    @media print { body { background: #fff; } .container { box-shadow: none; margin: 0; padding: 0; max-width: 100%; } .toc { background: transparent; border-bottom: 1px solid #000; padding: 0; } .page-break { page-break-after: always; border: none; margin: 0; } }
  </style>
</head>
<body>
  <div class="container">
    <h1 class="book-title">${bookName}</h1>
    <div class="book-subtitle">小说集 · 一键成书</div>
    <div class="toc"><h2>📖 目录</h2>${tocHtml}</div>
    <div class="main-content">${contentHtml}</div>
    <div style="text-align: center; color: #999; font-size: 14px; margin-top: 60px;">— 全书完 —</div>
  </div>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(bookName)}.html"`);
    res.send(htmlTemplate);

  } catch (error) {
    res.status(500).send('导出失败: ' + error.message);
  }
});

// ================= 仪表盘与全局搜索接口 =================
const INBOX_FILE = path.join(LIBRARY_DIR, 'inbox.json');

app.get('/api/dashboard/stats', async (req, res) => {
  try {
    let totalWords = 0;
    let chapterCount = 0;

    // 💡 统计口径：只算书库（library）里的小说章节
    //    website/docs 下的一切内容（文章编辑、设定百科、同步稿）一律不计入
    const countWords = (dir) => {
      if (!fs.existsSync(dir)) return;
      const files = fs.readdirSync(dir);
      for (const file of files) {
        if (file.startsWith('.')) continue;

        const fullPath = path.join(dir, file);
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          countWords(fullPath);
        } else if (file.endsWith('.md')) {
          const rawContent = fs.readFileSync(fullPath, 'utf-8');

          let cleanText = rawContent
            .replace(/<[^>]+>/g, '')
            .replace(/!\[.*?\]\(.*?\)/g, '')
            .replace(/\[(.*?)\]\(.*?\)/g, '$1')
            .replace(/[#*_`~=\-|>\s\n\r]/g, '');

          totalWords += cleanText.length;
          chapterCount++;
        }
      }
    };

    countWords(LIBRARY_DIR);

    const charFile = path.join(PUBLIC_DIR, 'characters.json');
    const charCount = fs.existsSync(charFile) ? (await fs.readJson(charFile)).length : 0;

    const treeFile = path.join(PUBLIC_DIR, 'world-tree.json');
    const treeCount = fs.existsSync(treeFile) ? (await fs.readJson(treeFile)).length : 0;

    const mapFile = path.join(PUBLIC_DIR, 'map.json');
    let markerCount = 0;
    if (fs.existsSync(mapFile)) {
      const mapData = await fs.readJson(mapFile);
      markerCount = mapData.markers ? mapData.markers.length : 0;
    }

    res.json({ totalWords, chapterCount, charCount, treeCount, markerCount });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/global-search', async (req, res) => {
  try {
    const query = String(req.query.q || '').trim();
    if (!query) return res.json([]);
    if (query.length > 50) return res.status(400).json({ error: '关键词太长' });

    const q = query.toLowerCase();
    const results = [];

    // 在文本里找出所有命中位置，返回带行号的上下文
    const findInText = (text, maxHits = 3) => {
      const hits = [];
      const lower = text.toLowerCase();
      let from = 0;
      while (hits.length < maxHits) {
        const idx = lower.indexOf(q, from);
        if (idx < 0) break;
        const before = text.slice(0, idx);
        const line = before.split('\n').length;
        const start = Math.max(0, idx - 25);
        const end = Math.min(text.length, idx + query.length + 35);
        hits.push({
          line,
          snippet: (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') + (end < text.length ? '…' : '')
        });
        from = idx + query.length;
      }
      return hits;
    };

    const walk = (dir, kind, relBase = '') => {
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith('.') || IGNORE_DIRS.includes(name)) continue;
        const full = path.join(dir, name);
        let st;
        try { st = fs.statSync(full); } catch (e) { continue; }
        if (st.isDirectory()) { walk(full, kind, path.join(relBase, name)); continue; }
        if (!/\.(md|json)$/i.test(name)) continue;
        if (st.size > 2 * 1024 * 1024) continue;      // 超大文件跳过

        let text = '';
        try { text = fs.readFileSync(full, 'utf-8'); } catch (e) { continue; }
        if (!text.toLowerCase().includes(q)) continue;

        const hits = findInText(text);
        if (!hits.length) continue;
        // 标题：md 取首个 # 标题，json 用文件名
        let title = name.replace(/\.(md|json)$/i, '');
        if (name.endsWith('.md')) {
          const h1 = /^\s*#\s+(.+)$/m.exec(text);
          if (h1) title = h1[1].trim();
        }
        results.push({
          title,
          type: kind,
          rel: path.relative(__dirname, full),
          line: hits[0].line,
          count: hits.length,
          snippet: hits[0].snippet,
          more: hits.slice(1).map((h) => '第 ' + h.line + ' 行：' + h.snippet)
        });
        if (results.length >= 200) return;
      }
    };

    walk(DOCS_DIR, '设定集');
    walk(LIBRARY_DIR, '书库');

    // 章节标题命中优先，其次命中次数多的
    results.sort((a, b) => (b.count - a.count) || a.rel.localeCompare(b.rel));
    res.json(results.slice(0, 100));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/backup', async (req, res) => {
  try {
    const backupData = {
      docs: {},
      library: {},
      publicData: {}
    };

    const readDirRecursive = (dir, obj) => {
      if (!fs.existsSync(dir)) return;
      const files = fs.readdirSync(dir);
      for (const file of files) {
        if (IGNORE_DIRS.includes(file) || file.startsWith('.')) continue;

        const fullPath = path.join(dir, file);
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          readDirRecursive(fullPath, obj);
        } else if (file.endsWith('.md') || file.endsWith('.json')) {
          obj[fullPath] = fs.readFileSync(fullPath, 'utf-8');
        }
      }
    };

    readDirRecursive(DOCS_DIR, backupData.docs);
    readDirRecursive(LIBRARY_DIR, backupData.library);
    
    ['timeline.json', 'characters.json', 'world-tree.json', 'finance.json', 'map.json', 'graph.json'].forEach(f => {
       const p = path.join(PUBLIC_DIR, f);
       if(fs.existsSync(p)) backupData.publicData[f] = fs.readJsonSync(p);
    });

    res.json(backupData);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/inbox', async (req, res) => {
  if (!fs.existsSync(INBOX_FILE)) await fs.writeJson(INBOX_FILE, []);
  res.json(await fs.readJson(INBOX_FILE));
});
app.post('/api/inbox', async (req, res) => {
  await fs.writeJson(INBOX_FILE, req.body, { spaces: 2 });
  res.json({ success: true });
});

// ================= GitHub 自动推送接口 =================
const GIT_CONFIG_FILE = path.join(__dirname, 'git-config.json');

// ================= 💡 匿名更新配置（公开仓库，无需 Token） =================
const UPDATE_CONFIG_FILE = path.join(__dirname, 'update-config.json');

// 读取更新源配置：支持「多源」——先从 GitHub 下，失败自动切 Gitee
// 新格式: { "sources": [ { repoUrl, branch, lastCommit }, ... ] }
// 旧格式: { "repoUrl": "...", "branch": "main", "lastCommit": "..." } 仍然兼容
// 内置的默认更新源：全新安装时 update-config.json 可能不存在，
// 没有它后台点「检测更新」会直接报「未配置更新源」
const DEFAULT_UPDATE_SOURCES = [
  { repoUrl: 'https://gitee.com/amspace/wuzhiyun8296.github.io', branch: 'main', lastCommit: '' },
  { repoUrl: 'https://github.com/wuzhiyun8296/wuzhiyun8296.github.io', branch: 'main', lastCommit: '' }
];

async function readUpdateConfig() {
  let cfg = {};
  if (fs.existsSync(UPDATE_CONFIG_FILE)) {
    try { cfg = await fs.readJson(UPDATE_CONFIG_FILE); } catch (e) { cfg = {}; }
  }

  let raw = Array.isArray(cfg.sources) ? cfg.sources.slice() : [];
  if (!raw.length && cfg.repoUrl) {
    raw = [{ repoUrl: cfg.repoUrl, branch: cfg.branch, lastCommit: cfg.lastCommit }];
  }
  // 💡 兜底：文件缺失或没写 sources 时，用内置的公开仓库地址
  if (!raw.length) raw = DEFAULT_UPDATE_SOURCES.slice();

  const sources = [];

  // 💡 国内网络优先走 Gitee：把 gitee 源排到最前面（GitHub 经常连不上/证书报错）
  raw.sort((a, b) => {
    const host = (s) => {
      const u = String((s && (s.repoUrl || s.url)) || '').toLowerCase();
      if (u.includes('gitee.com')) return 0;
      if (u.includes('github.com')) return 2;
      return 1;
    };
    return host(a) - host(b);
  });

  for (const s of raw) {
    if (!s || !s.repoUrl) continue;
    const parsed = parseRepoUrl(s.repoUrl);
    if (!parsed) continue;
    sources.push({
      repoUrl: parsed.pageUrl,
      branch: String(s.branch || cfg.branch || 'main'),
      lastCommit: String(s.lastCommit || cfg.lastCommit || ''),
      repo: parsed
    });
  }
  return { sources: sources };
}

// 从仓库地址里抠出「托管平台 / owner / repo」
// 同时支持 github.com 和 gitee.com（https 链接、带 .git、带子路径都行）
function parseRepoUrl(url) {
  const raw = String(url || '').trim().replace(/\.git$/i, '');
  const m = raw.match(/(github\.com|gitee\.com)[\/:]([^\/]+)\/([^\/\?#\s]+)/i);
  if (!m) return null;
  const host = m[1].toLowerCase();
  const owner = m[2];
  const repo = m[3].replace(/\.git$/i, '');
  return {
    host: host,
    owner: owner,
    repo: repo,
    pageUrl: `https://${host}/${owner}/${repo}`,
    gitUrl: `https://${host}/${owner}/${repo}.git`
  };
}

// 各平台的归档 zip 地址
// 💡 每个平台只给一个地址：同一域名的「备用地址」在连不通时也会一起连不通，
//    多试一遍只会白白多等一个超时周期，把切换时间拖长一倍。
function buildArchiveUrls(repo, branch) {
  if (repo.host === 'gitee.com') {
    return [`https://gitee.com/${repo.owner}/${repo.repo}/repository/archive/${branch}.zip`];
  }
  return [`https://codeload.github.com/${repo.owner}/${repo.repo}/zip/refs/heads/${branch}`];
}

// ================= 💡 版本特征码（version.json） =================
// 客户端靠它判断「远端是不是比我新」，比 commit 号直观，也不依赖 Git / API。
const VERSION_FILE = path.join(__dirname, 'version.json');

function makeVersionId(d) {
  const t = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  // 精确到秒：同一分钟里连着推两次也能区分开
  return `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}`;
}

async function readLocalVersion() {
  if (!fs.existsSync(VERSION_FILE)) return { id: '', pushedAt: '' };
  try {
    const v = await fs.readJson(VERSION_FILE);
    return { id: String(v.id || ''), pushedAt: String(v.pushedAt || '') };
  } catch (e) {
    return { id: '', pushedAt: '' };
  }
}

function versionRawUrls(repo, branch) {
  if (repo.host === 'gitee.com') {
    return [`https://gitee.com/${repo.owner}/${repo.repo}/raw/${branch}/version.json`];
  }
  return [
    `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/${branch}/version.json`,
    `https://github.com/${repo.owner}/${repo.repo}/raw/${branch}/version.json`
  ];
}

// 读取远端 version.json（公开仓库，匿名可读）
async function fetchRemoteVersion(repo, branch) {
  let lastErr = null;
  for (const u of versionRawUrls(repo, branch)) {
    try {
      const text = await httpsGetText(u, 4000);   // 无网络时快速失败，避免页面长时间「正在检查更新」
      const v = JSON.parse(text);
      if (v && v.id) return { id: String(v.id), pushedAt: String(v.pushedAt || '') };
      throw new Error('version.json 里没有 id 字段');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('读取 version.json 失败');
}

// 推送后给前端的 Gitee 同步提示
async function readGiteeHint() {
  // 💡 只提示「使用者自己的」仓库，绝不能把作者自己的 Gitee 仓推给别人：
  //    1) 用户自己的仓库就在 Gitee → 直接提示它
  //    2) 用户仓库在 GitHub → 只有在「同名仓库」确实存在于 Gitee 源里时才提示
  //       （作者本人的 GitHub 仓与 Gitee 镜像同名，所以他自己仍然会看到提示）
  try {
    if (!fs.existsSync(GIT_CONFIG_FILE)) return null;
    const own = parseRepoUrl((await fs.readJson(GIT_CONFIG_FILE)).repoUrl);
    if (!own) return null;

    if (own.host === 'gitee.com') {
      return {
        repoUrl: own.pageUrl,
        settingsUrl: `${own.pageUrl}/settings`,
        branch: 'main'
      };
    }

    const cfg = await readUpdateConfig();
    const same = cfg.sources.find(
      (s) => s.repo.host === 'gitee.com' && s.repo.repo.toLowerCase() === own.repo.toLowerCase()
    );
    if (!same) return null;
    return {
      repoUrl: same.repo.pageUrl,
      settingsUrl: `${same.repo.pageUrl}/settings`,
      branch: same.branch
    };
  } catch (e) {
    return null;
  }
}

// 原则：remote 里永远只存「干净地址」，Token 只在执行命令的那一瞬间通过 HTTP 头传递，
//       不再写进 .git/config，也不会出现在 URL / 日志里。
// ================= 💡 Git 凭据安全处理 =================
// 原则：remote 里永远只存「干净地址」，Token 只在执行命令的那一瞬间通过 HTTP 头传递，
function cleanGitUrl(repoUrl) {
  let u = String(repoUrl || '').trim().replace(/\.git$/i, '');
  if (!u) return '';
  if (/^git@/i.test(u)) {
    const m = u.match(/^git@([^:]+):(.+)$/);
    if (m) return `https://${m[1]}/${m[2]}.git`;
  }
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  // 剥掉可能混进来的 user:token@
  u = u.replace(/^(https:\/\/)[^@\/]+@/i, '$1');
  return u + '.git';
}

// 生成给 git 用的认证参数：禁用凭据助手 + 一次性 Authorization 头
// Gitee 的 HTTPS 认证必须是「用户名:私人令牌」；GitHub 两种都收，所以有用户名就用用户名
function basicAuthHeaderArg(token, userName) {
  const t = String(token || '').trim();
  if (!t) return '';
  const u = String(userName || '').trim();
  const pair = u ? `${u}:${t}` : `x-access-token:${t}`;
  const b64 = Buffer.from(pair, 'utf8').toString('base64');
  return ` -c credential.helper= -c http.extraheader="Authorization: Basic ${b64}"`;
}

// 把输出里的 token / base64 / https://xxx@ / Authorization 头全部打成 ***
function redactSecrets(text, secrets) {
  let out = String(text == null ? '' : text);
  for (const s of (secrets || [])) {
    const t = String(s || '').trim();
    if (!t) continue;
    out = out.split(t).join('***');
  }
  return out
    .replace(/Basic\s+[A-Za-z0-9+/=]{8,}/g, 'Basic ***')
    .replace(/https:\/\/[^@\s\/]+@/g, 'https://***@');
}

// 把 origin 改写成干净地址（顺手把历史遗留的 token 从 .git/config 里清掉）
async function sanitizeOriginRemote(runCmd, repoUrl) {
  const clean = cleanGitUrl(repoUrl);
  if (!clean) return false;
  const cur = await runCmd('git remote get-url origin');
  const curUrl = String(cur.output || '').trim();
  if (cur.success && curUrl === clean) return false;
  if (cur.success) {
    await runCmd(`git remote set-url origin "${clean}"`);
  } else {
    await runCmd(`git remote add origin "${clean}"`);
  }
  return true;
}


// 执行外部命令并拿回 stdout（用于 TLS 降级：系统 curl / git 走 Windows 证书库）
// onStderr：可选的实时回调，用来解析 curl 的进度条
function execCapture(cmd, timeoutMs = 180000, onStderr) {
  return new Promise((resolve) => {
    // Windows 控制台默认 GBK，强制切 UTF-8，否则中文报错会变成乱码
    const full = process.platform === 'win32' ? `chcp 65001>nul & ${cmd}` : cmd;
    const child = exec(full, {
      cwd: __dirname,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024 * 8,
      windowsHide: true,
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' })
    }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: String(stdout || ''), stderr: String(stderr || ''), error });
    });
    if (typeof onStderr === 'function' && child && child.stderr) {
      child.stderr.on('data', (chunk) => {
        try { onStderr(String(chunk)); } catch (e) { /* ignore */ }
      });
    }
  });
}

// 原生 https GET → JSON（GitHub API 必须带 User-Agent，否则 403）
function httpsGetJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'my-world-system-updater' } }, (resp) => {
      if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
        resp.resume();
        return httpsGetJson(resp.headers.location).then(resolve).catch(reject);
      }
      if (resp.statusCode === 404) { resp.resume(); return reject(new Error('仓库或分支不存在（404）')); }
      if (resp.statusCode === 403) { resp.resume(); return reject(new Error('GitHub 限流或拒绝访问（403），稍后再试')); }
      if (resp.statusCode !== 200) { resp.resume(); return reject(new Error('GitHub 返回 HTTP ' + resp.statusCode)); }
      let body = '';
      resp.setEncoding('utf8');
      resp.on('data', (c) => { body += c; });
      resp.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('GitHub 返回内容无法解析')); }
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('连接 GitHub 超时')));
  });
}

// 下载文件：多个镜像地址 + 两条通道
// 通道 1：Node 原生 https；通道 2：系统 curl（走 Windows 证书库，能穿代理/杀软）
// 校验文件头是不是真的 ZIP（PK\x03\x04）：防止把 HTML 验证页 / 限流页当成压缩包
function looksLikeZip(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(4);
    const n = fs.readSync(fd, buf, 0, 4, 0);
    fs.closeSync(fd);
    return n >= 2 && buf[0] === 0x50 && buf[1] === 0x4b;
  } catch (e) {
    return false;
  }
}

// 判断一下下回来的东西是不是 HTML（用于给出更准确的报错）
function looksLikeHtml(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(8);
    fs.readSync(fd, buf, 0, 8, 0);
    fs.closeSync(fd);
    const head = buf.toString('utf8').toLowerCase();
    return head.indexOf('<') > -1;
  } catch (e) {
    return false;
  }
}

// 下载用的浏览器 UA：部分国内站点会按 UA 拦 curl / 拦截非浏览器请求
const UPDATE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// 原生 https GET → Buffer（按字节取，避免把图片/ico 当文本弄坏）
function httpsGetBuffer(url, timeoutMs = 20000, opts = {}) {
  const stallMs = opts.stallMs || 6000;        // 多久没收到数据就判定卡住
  const minBps = opts.minBps || 8 * 1024;      // 低于这个速度（字节/秒）就换源
  const slowAfter = opts.slowAfter || 4000;    // 连上多久之后才开始判断「太慢」
  const redirects = opts.redirects || 0;

  return new Promise((resolve, reject) => {
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      try { req.destroy(); } catch (e) { /* ignore */ }
      reject(err);
    };

    const req = https.get(url, { headers: { 'User-Agent': UPDATE_UA } }, (resp) => {
      if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
        resp.resume();
        if (redirects > 4) return fail(new Error('重定向过多'));
        done = true;
        return httpsGetBuffer(resp.headers.location, timeoutMs, { ...opts, redirects: redirects + 1 }).then(resolve).catch(reject);
      }
      if (resp.statusCode !== 200) { resp.resume(); return fail(new Error('HTTP ' + resp.statusCode)); }

      const total = parseInt(resp.headers['content-length'] || '0', 10) || 0;
      const chunks = [];
      let received = 0;
      let startedAt = Date.now();
      let lastDataAt = Date.now();
      let lastReport = 0;

      const watchdog = setInterval(() => {
        const now = Date.now();
        const stalled = now - lastDataAt;
        if (stalled > stallMs) {
          clearInterval(watchdog);
          return fail(new Error(`下载卡住 ${Math.round(stalled / 1000)} 秒，换源`));
        }
        const elapsed = now - startedAt;
        if (elapsed > slowAfter && received > 0) {
          const bps = received / (elapsed / 1000);
          if (bps < minBps) {
            clearInterval(watchdog);
            return fail(new Error(`速度过慢 ${Math.round(bps / 1024)} KB/s，换源`));
          }
        }
      }, 800);

      resp.on('data', (c) => {
        chunks.push(c);
        received += c.length;
        lastDataAt = Date.now();
        const now = Date.now();
        if (opts.onProgress && now - lastReport > 300) {
          lastReport = now;
          const elapsed = Math.max(1, now - startedAt) / 1000;
          try {
            opts.onProgress({ received, total, speed: received / elapsed });
          } catch (e) { /* ignore */ }
        }
      });

      resp.on('end', () => {
        clearInterval(watchdog);
        if (done) return;
        done = true;
        if (opts.onProgress) {
          const elapsed = Math.max(1, Date.now() - startedAt) / 1000;
          try { opts.onProgress({ received, total, speed: received / elapsed }); } catch (e) { /* ignore */ }
        }
        resolve(Buffer.concat(chunks));
      });
      resp.on('error', (e) => { clearInterval(watchdog); fail(e); });
    });

    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
    req.setTimeout(timeoutMs, () => fail(new Error('超时')));
  });
}


// 💡 换行符会让哈希对不上：Windows 磁盘上是 CRLF，仓库里（core.autocrlf=true）存的是 LF。
//    所以哈希一律先统一成 LF 再算，两边才能一致，增量更新才不会反复重下同一个文件。
function normalizeEol(buf) {
  if (!buf || buf.indexOf(0x0d) === -1) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  let n = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) continue;
    out[n++] = buf[i];
  }
  return out.subarray(0, n);
}

// 💡 Windows 的 .bat / .cmd / .vbs 必须是 CRLF 换行，否则 cmd 解析 label/goto 会出错，
//    表现为「双击黑窗口一闪就没了」。仓库里存的是 LF，下载后要转回来。
function toCrlf(buf) {
  if (!buf || buf.length === 0) return buf;
  const parts = [];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a && (i === 0 || buf[i - 1] !== 0x0d)) parts.push(0x0d);
    parts.push(buf[i]);
  }
  return Buffer.from(parts);
}

function hasBareLf(buf) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a && (i === 0 || buf[i - 1] !== 0x0d)) return true;
  }
  return false;
}

function needsCrlf(rel) {
  return /\.(bat|cmd|vbs|ps1)$/i.test(String(rel || ''));
}

function hashFile(buf) {
  return crypto.createHash('sha256').update(normalizeEol(buf)).digest('hex');
}

// 各通道的「单文件 raw 基址」
// Gitee 的 zip 归档已经需要登录，但 raw 单文件仍然匿名可读，所以整包下载改成按文件拉取
function rawBaseUrls(repo, branch) {
  if (repo.host === 'gitee.com') {
    return [`https://gitee.com/${repo.owner}/${repo.repo}/raw/${branch}`];
  }
  return [
    `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/${branch}`,
    `https://cdn.jsdelivr.net/gh/${repo.owner}/${repo.repo}@${branch}`
  ];
}

// curl 的 stderr 里混着进度条（#=O 和百分比），报错时要把它清理掉
function cleanCurlStderr(raw) {
  let out = String(raw || '');
  out = out.replace(/[\r\n]+/g, ' ');
  out = out.replace(/#[#=O\s-]*/g, ' ');              // 进度条的 # = O 字符
  out = out.replace(/\b\d{1,3}(?:\.\d+)?%\b/g, ' ');  // 百分比
  out = out.replace(/\s{2,}/g, ' ').trim();
  return out;
}

async function downloadWithFallback(urls, dest, onProgress) {
  const list = Array.isArray(urls) ? urls : [urls];
  const errors = [];
  const report = (p) => { if (typeof onProgress === 'function') { try { onProgress(p); } catch (e) {} } };

  for (const url of list) {
    // 💡 每轮开始先清掉上一轮残留的临时文件（也可能是被别的进程锁着的）
    try { await fs.remove(dest); } catch (e) { /* 删不掉就算了，下面会报 */ }

    try {
      await new Promise((resolve, reject) => {
        const file = fs.createWriteStream(dest);
        let done = false;

        // 失败必须「先关流再删文件」，否则 Windows 上句柄没释放 → 文件被锁 →
        // 后面 curl 接手时会报 Permission denied / curl(23)，把真实错误盖掉。
        const bail = (err) => {
          if (done) return;
          done = true;
          try { file.destroy(); } catch (e) { /* ignore */ }
          try { fs.unlinkSync(dest); } catch (e) { /* ignore */ }
          reject(err);
        };

        const follow = (target) => {
          const req = https.get(target, { headers: { 'User-Agent': UPDATE_UA } }, (response) => {
            if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
              response.resume();
              return follow(response.headers.location);
            }
            if (response.statusCode !== 200) {
              response.resume();
              return bail(new Error(`HTTP ${response.statusCode}`));
            }
            // 💡 有 Content-Length 就能算出百分比，实时回报给前端
            const total = parseInt(response.headers['content-length'] || '0', 10);
            let got = 0;
            response.on('data', (chunk) => {
              got += chunk.length;
              report({ received: got, total: total });
            });
            response.pipe(file);
            file.on('error', bail);
            file.on('finish', () => {
              if (done) return;
              done = true;
              file.close(() => resolve());
            });
            response.on('error', bail);
          });
          req.on('error', bail);
          // 💡 20 秒没有任何数据往来就放弃，交给系统 curl 重试。
          //    之前是 45 秒，被墙时会白等太久，切换 Gitee 也就慢。
          req.setTimeout(20000, () => req.destroy(new Error('连接超时')));
        };
        follow(url);
      });
      if (fs.existsSync(dest) && fs.statSync(dest).size > 1024 && looksLikeZip(dest)) return { via: 'node', url };
      if (fs.existsSync(dest) && fs.statSync(dest).size > 1024 && looksLikeHtml(dest)) {
        throw new Error('返回的是网页不是压缩包（可能被站点验证/限流拦截）');
      }
      throw new Error('文件为空或不是压缩包');
    } catch (e) {
      errors.push('node:' + e.message);
      try { await fs.remove(dest); } catch (err) { /* ignore */ }
    }

    // 备用通道：系统 curl（走 Windows 证书库），--progress-bar 的百分比从 stderr 解析
    const r = await execCapture(
      `curl -L --fail --progress-bar -A "${UPDATE_UA}" --connect-timeout 10 --max-time 180 -o "${dest}" "${url}"`,
      200000,
      (chunk) => {
        const m = String(chunk).match(/(\d{1,3}(?:\.\d+)?)%/g);
        if (m && m.length) {
          const pct = parseFloat(m[m.length - 1].replace('%', ''));
          if (!isNaN(pct)) report({ percent: pct });
        }
      }
    );
    if (r.ok) {
      if (fs.existsSync(dest) && fs.statSync(dest).size > 1024 && looksLikeZip(dest)) return { via: 'curl', url };
      if (fs.existsSync(dest) && looksLikeHtml(dest)) {
        errors.push('curl:返回的是网页不是压缩包（可能被站点验证/限流拦截）');
      } else {
        errors.push('curl:文件不完整或不是压缩包');
      }
    } else {
      const rawErr = String(r.stderr || '');
      let msg = cleanCurlStderr(rawErr) || '失败';
      if (/Permission denied|curl: \(23\)/i.test(rawErr)) {
        msg = '写入失败（文件被占用或目录不可写）：' + msg;
      } else if (/timed out|timeout/i.test(rawErr)) {
        msg = '连接超时';
      }
      errors.push('curl:' + msg);
    }
    try { await fs.remove(dest); } catch (err) {}
  }

  throw new Error('下载失败（已尝试 ' + list.length + ' 个地址）：' + errors.join(' / '));
}

// 原生 https GET → 文本（用于 Atom 订阅这类非 JSON 接口）
function httpsGetText(url, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'my-world-system-updater' } }, (resp) => {
      if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
        resp.resume();
        return httpsGetText(resp.headers.location, timeoutMs).then(resolve).catch(reject);
      }
      if (resp.statusCode !== 200) { resp.resume(); return reject(new Error('HTTP ' + resp.statusCode)); }
      let body = '';
      resp.setEncoding('utf8');
      resp.on('data', (c) => { body += c; });
      resp.on('end', () => resolve(body));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('超时')));
  });
}

// 查询公开仓库最新 commit（匿名，无需 token）
// GitHub：API → github.com 的 Atom 订阅 → git ls-remote
// Gitee ：API v5 → git ls-remote
// 任意一条通就行，电脑没装 Git 也有前两条兜底
async function fetchLatestCommit(repo, branch) {
  const errors = [];

  // 1) 平台 API
  try {
    if (repo.host === 'gitee.com') {
      const data = await httpsGetJson(`https://gitee.com/api/v5/repos/${repo.owner}/${repo.repo}/branches/${branch}`);
      const c = data.commit || {};
      const inner = c.commit || {};
      const sha = c.sha || data.sha;
      if (!sha) throw new Error('返回中没有 commit sha');
      const date = (inner.committer && inner.committer.date) || (inner.author && inner.author.date) || '';
      return { sha: sha, date: date, message: '(gitee api)' };
    }
    const data = await httpsGetJson(`https://api.github.com/repos/${repo.owner}/${repo.repo}/commits/${branch}`);
    const commit = data.commit || {};
    return {
      sha: data.sha,
      date: (commit.author && commit.author.date) || '',
      message: String(commit.message || '').split('\n')[0]
    };
  } catch (e) {
    errors.push('API(' + e.message + ')');
  }

  // 2) GitHub 的 Atom 订阅：不依赖 API、不依赖 Git（Gitee 没有这个入口）
  if (repo.host === 'github.com') {
    try {
      const text = await httpsGetText(`https://github.com/${repo.owner}/${repo.repo}/commits/${branch}.atom`);
      const m = text.match(/Grit::Commit\/([0-9a-f]{40})/i) || text.match(/\/commit\/([0-9a-f]{40})/i);
      if (!m) throw new Error('无法解析返回内容');
      const d = text.match(/<updated>([^<]+)<\/updated>/i);
      return { sha: m[1], date: d ? d[1] : '', message: '(atom)' };
    } catch (e) {
      errors.push('Atom(' + e.message + ')');
    }
  }

  // 3) git ls-remote（任意平台通用，但需要系统里装了 Git）
  try {
    const r = await execCapture(`git -c credential.helper= ls-remote "${repo.gitUrl}" "refs/heads/${branch}"`, 45000);
    const line = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean).find((s) => s.indexOf('refs/heads/' + branch) > -1);
    if (r.ok && line) return { sha: line.split(/\s+/)[0], date: '', message: '(git ls-remote)' };
    throw new Error(r.stderr ? r.stderr.trim() : '未找到分支 ' + branch);
  } catch (e) {
    errors.push('git(' + e.message + ')');
  }

  throw new Error(errors.join(' / '));
}

// 免 Token 的「检测更新」：拿公开仓库最新 commit 和本地记录的 lastCommit 比对
// 返回结构与老的 /api/git/check-update 完全一致，后台前端无需任何改动
async function anonymousCheckUpdate(res) {
  const cfg = await readUpdateConfig();
  if (!cfg.sources.length) {
    return res.json({ success: false, error: '未配置更新源：请在 update-config.json 的 sources 里填写仓库地址（GitHub / Gitee 公开仓库，不需要 Token）' });
  }

  const local = await readLocalVersion();
  const hits = [];
  const errors = [];

  for (const s of cfg.sources) {
    // 💡 首选 version.json 特征码：不依赖 commit 号，也不受「一键更新.bat 只换文件」的影响
    try {
      const remote = await fetchRemoteVersion(s.repo, s.branch);
      const changed = !local.id || remote.id !== local.id;
      hits.push({
        source: s,
        mode: 'version',
        changed: changed,
        text: `${s.repo.host}: 远端版本 ${remote.id}` + (local.id ? `（本地 ${local.id}）` : '（本地还没有版本文件）')
      });
      continue;
    } catch (e) {
      // 远端还没有 version.json（老仓库）→ 退回 commit 比对
    }

    try {
      const latest = await fetchLatestCommit(s.repo, s.branch);
      hits.push({
        source: s,
        mode: 'commit',
        changed: latest.sha !== s.lastCommit,
        text: `${s.repo.host}: ${latest.sha.substring(0, 7)} - ${latest.message} (${latest.date})`
      });
    } catch (e) {
      errors.push(`${s.repo.host}: ${e.message}`);
    }
  }

  // 所有源都连不上：不把用户堵死，允许直接尝试下载更新
  // （下载走的是归档地址 / curl，和版本查询不是同一条路）
  if (!hits.length) {
    return res.json({
      success: true,
      hasUpdate: true,
      count: 1,
      degraded: true,
      mode: 'anonymous',
      logs: [
        '⚠ 所有更新源都无法读取版本：' + errors.join(' / '),
        '已允许直接尝试更新（会依次尝试 GitHub → Gitee）；若下载也失败，请手动覆盖更新包'
      ]
    });
  }

  const changed = hits.filter((h) => h.changed);
  const hasUpdate = changed.length > 0;
  const shown = changed.length ? changed : hits;
  return res.json({
    success: true,
    hasUpdate: hasUpdate,
    count: changed.length,
    mode: 'anonymous',
    source: shown[0].source.repo.host,
    localVersion: local.id,
    remoteVersion: shown[0] && shown[0].mode === 'version' ? shown[0].text : '',
    logs: hasUpdate ? shown.map((h) => h.text) : []
  });
}

// 更新前自动备份将被覆盖的代码（防止冲掉本地未提交的修改），只保留最近 3 次
async function backupBeforeUpdate(items) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const root = path.join(__dirname, '.update_backup');
  const dir = path.join(root, stamp);
  const saved = [];
  for (const item of items) {
    const src = path.join(__dirname, item);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(dir, item);
    if (fs.statSync(src).isDirectory()) {
      await fs.copy(src, dest, {
        filter: (s) => !s.includes('node_modules') && !s.includes('.vitepress\\dist') && !s.includes('.vitepress/cache')
      });
    } else {
      await fs.copy(src, dest);
    }
    saved.push(item);
  }
  // 💡 只保留最近 1 份备份：够回滚用，又不占地方
  const all = (await fs.readdir(root)).sort();
  while (all.length > 1) {
    await fs.remove(path.join(root, all.shift()));
  }

  // 💡 Windows 下把备份目录设成隐藏：它只是保险，不该在安装目录里碍眼
  //    （想看：资源管理器 → 查看 → 勾选「隐藏的项目」）
  if (process.platform === 'win32') {
    try {
      exec(`attrib +H "${root}"`, { windowsHide: true }, () => {});
      exec(`attrib +H "${dir}"`, { windowsHide: true }, () => {});
    } catch (e) { /* 设隐藏失败不影响使用 */ }
  }
  return { dir: path.relative(__dirname, dir), saved };
}


app.get('/api/git/config', async (req, res) => {
  if (fs.existsSync(GIT_CONFIG_FILE)) res.json(await fs.readJson(GIT_CONFIG_FILE));
  else res.json({ repoUrl: '', userName: '', userEmail: '', token: '' });
});

app.post('/api/git/config', async (req, res) => {
  try {
    await fs.writeJson(GIT_CONFIG_FILE, req.body, { spaces: 2 });
    res.json({ success: true });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// 这些顶层目录不是小说，不该同步到前台章节里
const NON_NOVEL_DIRS = new Set(['剧本', '导入', '素材', '设定集', '设定']);

async function syncNovelToFrontend() {
  const msgs = [];
  msgs.push('> 正在自动同步小说书架到前台...');
  await fs.emptyDir(NOVEL_CHAPTERS_DIR);
const bookcase = [];
const protConfig = fs.existsSync(PROTECTION_CONFIG_FILE) ? await fs.readJson(PROTECTION_CONFIG_FILE) : { enableNovelSync: true, enableWatermark: true };
  
  if (protConfig.enableNovelSync) {
    const watermarkStr = protConfig.enableWatermark ? generateZeroWidthWatermark(`[Author:${protConfig.authorName}]`) : '';

    // 💡 章节的「上一篇/下一篇」按章节顺序来：同步时把 frontmatter 写进每章开头
    const injectChapterNav = (fileList) => {
      for (let i = 0; i < fileList.length; i++) {
        const cur = fileList[i];
        const prev = fileList[i - 1];
        const next = fileList[i + 1];
        let body = fs.readFileSync(cur.full, 'utf-8');
        // 去掉旧 frontmatter，避免重复叠加
        if (body.startsWith('---')) {
          const end = body.indexOf('\n---', 3);
          if (end > -1) body = body.slice(body.indexOf('\n', end + 1) + 1);
        }
        // 💡 顶部要有标题 + 「第 X 章 / 共 N 章」，否则读者进来只看到一堆段落
        body = body.replace(/^\s+/, '');
        if (!/^#\s/.test(body)) {
          body = '# ' + cur.title + '\n\n' + body.replace(/^\n+/, '');
        }
        // 💡 行首的全角空格交给 CSS 的 text-indent 处理，源文件里去掉，避免叠成四格
        body = body.split('\n').map((line) => line.replace(/^[\u3000\u00a0\s]+/, '')).join('\n');
        // 去掉上一次注入的计数行，保证可重复执行
        body = body.replace(/^<p class="ch-meta">[\s\S]*?<\/p>\n*/m, '');
        const metaLine = `<p class="ch-meta">第 ${i + 1} 章 / 共 ${fileList.length} 章</p>`;
        const h1End = body.indexOf('\n');
        body = h1End > -1
          ? body.slice(0, h1End + 1) + '\n' + metaLine + '\n' + body.slice(h1End + 1)
          : body + '\n\n' + metaLine + '\n';
        const fm = ['---'];
        fm.push(prev
          ? `prev:\n  text: '${prev.title.replace(/'/g, "''")}'\n  link: '${prev.link}'`
          : 'prev: false');
        fm.push(next
          ? `next:\n  text: '${next.title.replace(/'/g, "''")}'\n  link: '${next.link}'`
          : 'next: false');
        fm.push('pageClass: novel-chapter');
        fm.push('---', '', '');
        fs.writeFileSync(cur.full, fm.join('\n') + body, 'utf-8');
      }
    };

    let navQueue = [];
    const copyNovelFiles = (srcDir, destDir, currentBookcase) => {
      const savedQueue = navQueue;
      navQueue = [];
      if (!fs.existsSync(srcDir)) return;
      const items = fs.readdirSync(srcDir).sort((a, b) => {
        const aStat = fs.statSync(path.join(srcDir, a));
        const bStat = fs.statSync(path.join(srcDir, b));
        if (aStat.isDirectory() && !bStat.isDirectory()) return -1;
        if (!aStat.isDirectory() && bStat.isDirectory()) return 1;
        return a.localeCompare(b, 'zh-CN', {numeric: true});
      });

      for (const item of items) {
        if (item.startsWith('.') || item === 'inbox.json') continue;
        // 只在 library 根层过滤：剧本/导入这些不是小说
        if (srcDir === LIBRARY_DIR && (NON_NOVEL_DIRS.has(item) || item.startsWith('_'))) continue;
        const srcPath = path.join(srcDir, item);
        const destPath = path.join(destDir, item);
        const stat = fs.statSync(srcPath);
        
        if (stat.isDirectory()) {
          fs.ensureDirSync(destPath);
          const subBookcase = { title: item, type: 'folder', children: [] };
          currentBookcase.push(subBookcase);
          copyNovelFiles(srcPath, destPath, subBookcase.children);
        } else if (item.endsWith('.md')) {
          let content = fs.readFileSync(srcPath, 'utf-8');
          if (protConfig.enableWatermark) {
            content = content.replace(/[\u200b\u200c\u200d]/g, ''); 
            content = content.replace(/<\/(div|p)>/gi, `${watermarkStr}</$1>`);
            if (!content.includes('</div>') && !content.includes('</p>')) content += watermarkStr;
          }
          fs.writeFileSync(destPath, content, 'utf-8');
          
          const fileEntry = {
            title: item.replace('.md', ''),
            type: 'file',
            link: `/novel/chapters/${path.relative(NOVEL_CHAPTERS_DIR, destPath).replace(/\\/g, '/').replace('.md', '')}`
          };
          currentBookcase.push(fileEntry);
          navQueue.push({ full: destPath, title: fileEntry.title, link: fileEntry.link });
        }
      }
      injectChapterNav(navQueue);   // 这一层的章节互相串起来
      navQueue = savedQueue;
    };

    copyNovelFiles(LIBRARY_DIR, NOVEL_CHAPTERS_DIR, bookcase);
    await fs.writeJson(path.join(PUBLIC_DIR, 'novel-bookcase.json'), bookcase, { spaces: 2 });
    msgs.push('> 小说同步完成，防伪水印已注入。');
  } else {
    msgs.push('> ⚠️ 小说公开已关闭，正在清空前台小说目录以隐藏内容...');
    await fs.writeJson(path.join(PUBLIC_DIR, 'novel-bookcase.json'), [], { spaces: 2 });
    msgs.push('> 前台已隐藏小说。');
  }
  return msgs;
}

app.post('/api/git/push', async (req, res) => {
  const { message, note, bumpVersion, mode } = req.body;

  // ================= 📢 只发公告（不动版本号、不重建清单） =================
  if (mode === 'announcement') {
    try {
      if (!fs.existsSync(GIT_CONFIG_FILE)) return res.status(400).json({ error: '请先保存仓库配置' });
      const cfg = await fs.readJson(GIT_CONFIG_FILE);
      if (!cfg.repoUrl || !cfg.token) return res.status(400).json({ error: '配置不完整，请检查仓库地址与 Token' });

      // ⚠️ 先校验再写文件：否则空公告会把 announcement.json 覆盖成空内容
      const wantTitle = String(req.body.title || '').trim();
      const wantBody = String(req.body.note || '').trim();
      if (!wantTitle && !wantBody) {
        return res.status(400).json({ error: '公告内容不能为空' });
      }

      const announcement = await publishAnnouncement({
        title: wantTitle,
        body: wantBody,
        level: req.body.level
      });

      const logs = ['[INFO] 发布公告（不发布新版本）\n'];
      const safeToken = String(cfg.token || '').trim();
      const run = (cmd) => new Promise((resolve) => {
        exec(cmd, { cwd: __dirname, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
          (error, stdout, stderr) => resolve({ success: !error, output: error ? (stderr || stdout || error.message) : (stdout || stderr) }));
      });

      // 💡 关键：和「一键推送」用同一套认证。
      //    origin 只存干净地址，Token 通过一次性 Authorization 头传，不落盘。
      //    之前这里直接 git push，没有凭据 → GitHub 报「需要 Personal Access Token」。
      const authArg = basicAuthHeaderArg(safeToken, cfg.userName);
      await sanitizeOriginRemote(run, cfg.repoUrl);
      await run(`git config user.name "${(cfg.userName || 'Admin').trim()}"`);
      await run(`git config user.email "${(cfg.userEmail || 'admin@local').trim()}"`);

      await run('git add announcement.json');
      const msg = ('announcement: ' + (announcement.title || announcement.id)).replace(/"/g, '\\"');
      const commit = await run('git commit -m "' + msg + '"');
      logs.push(commit.success ? '> git commit: 成功\n' : '> git commit: 跳过(无修改)\n');

      let push = await run(`git${authArg} push origin main`);

      // 兜底：某些 Git 版本不认 http.extraheader，用一次性带 token 的地址重试
      if (!push.success) {
        logs.push('> 常规认证失败，改用备用认证方式重试…\n');
        const bareUrl = String(cfg.repoUrl || '').trim()
          .replace(/^https?:\/\//i, '').replace(/^[^@\/]+@/, '').replace(/\.git$/i, '');
        const credPart = String(cfg.userName || '').trim()
          ? `${encodeURIComponent(String(cfg.userName).trim())}:${encodeURIComponent(safeToken)}`
          : safeToken;
        const tmpUrl = `https://${credPart}@${bareUrl}.git`;
        const retry = await run(`git -c credential.helper= push "${tmpUrl}" main`);
        if (retry.success) push = retry;
        else push.output = push.output + '\n' + retry.output;
      }

      logs.push(push.success ? '> git push: 成功\n' : ('> git push 失败:\n' + redactSecrets(push.output, [safeToken]) + '\n'));
      if (!push.success) return res.json({ success: false, mode: 'announcement', log: logs.join('\n') });

      // 🐜 同步推一份到 Gitee（没配置就跳过）
      const g = await pushToGitee(run, cfg);
      if (!g.skipped) {
        logs.push(g.ok ? '> 同步到 Gitee: 成功\n' : ('> 同步到 Gitee: 失败\n' + g.output + '\n'));
      }

      return res.json({ success: true, mode: 'announcement', announcement, log: logs.join('\n'), giteeSynced: g.skipped ? null : g.ok });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  const shouldBumpVersion = bumpVersion !== false;   // 默认发布新版本号
  if (!message) return res.status(400).json({ error: '请填写提交信息' });
  // 💡 没填更新说明时的默认文案（俏皮提醒：这一版是作者自己在折腾）
  const DEFAULT_PUSH_NOTE = '作者正在给自己的网站更新中，这一版还在测试，先别更新哦～';
  const updateNote = String(note || '').trim() || DEFAULT_PUSH_NOTE;
  if (!fs.existsSync(GIT_CONFIG_FILE)) return res.status(400).json({ error: '请先保存 GitHub 配置' });

  const config = await fs.readJson(GIT_CONFIG_FILE);
  if (!config.repoUrl || !config.token) return res.status(400).json({ error: '配置不完整，请检查仓库地址和 Token' });

  const runCmd = (cmd) => new Promise((resolve) => {
    exec(cmd, { cwd: __dirname, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => {
      if (error) resolve({ success: false, output: stderr || stdout || error.message });
      else resolve({ success: true, output: stdout || stderr });
    });
  });

  let logs = [];
  logs.push(`[INFO] 开始配置并执行 Git 推送...\n`);

  try {
    (await syncNovelToFrontend()).forEach((m) => logs.push(m + '\n'));

    const gitignorePath = path.join(__dirname, '.gitignore');
    
    // 💡 重写 .gitignore
    //    ⚠ 这里决定了「哪些内容会公开到 GitHub Pages」
    //    当前策略：整站公开（页面 md / public 数据 / 立绘图片 / 同步后的小说章节都要推）
    //    只屏蔽：原始手稿(library)、敏感配置(git-config.json)、构建产物和临时文件
        const ignoreContent = `node_modules/
git-config.json
firewall-config.json
__restart_launch.vbs
.git/
website/node_modules/
website/.vitepress/cache/
website/.vitepress/dist/

# 屏蔽本地辅助脚本和软著合并文件
merge-codes.js
软著源代码合并.txt

# 只屏蔽原始手稿（不带水印）；站点用的同步章节要发布
library/

# 更新过程的临时产物 / 更新前自动备份（不能进仓库）
update.zip
update-*.zip
.temp_update/
.update_backup/
dev_log.txt
server_log.txt

# 数据安全：备份 / 回收站 / 历史版本 / 前端错误日志（只在本机）
.backup/
.trash/
.history/
client_error.log

# 🔒 私人插件：只在本机后台用，不推送、不随更新外发
plugin/character-score.html
`;
    await fs.writeFile(gitignorePath, ignoreContent, 'utf-8');

    await runCmd('git init');
    const cleanName = (config.userName || 'Admin').trim();
    const cleanEmail = (config.userEmail || 'admin@local').trim();
    await runCmd(`git config user.name "${cleanName}"`);
    await runCmd(`git config user.email "${cleanEmail}"`);

    const safeToken = String(config.token || '').trim();
    const authArg = basicAuthHeaderArg(safeToken);

    // 💡 安全：origin 只存干净地址；token 只在命令里用请求头传，不落盘
    await sanitizeOriginRemote(runCmd, config.repoUrl);
    logs.push(`> 配置远程仓库: 成功（远程地址已去除 Token）\n`);

    await runCmd('git branch -M main');
    await runCmd('git rm --cached git-config.json -f');

    // 💡 写入版本特征码：客户端靠它判断「远端是不是比我新」
    //    放在 git add 之前，保证它一定进这次提交
    // 💡 shouldnBump=false（作者自用更新）时沿用旧版本号：
    //    客户端就不会认为「有新版本」，也就不会提示更新
    let versionInfo;
    if (shouldBumpVersion) {
      versionInfo = {
        id: makeVersionId(),
        pushedAt: new Date().toISOString(),
        note: String(updateNote || '').replace(/"/g, '').slice(0, 200)
      };
    } else {
      let prev = { id: '', pushedAt: '' };
      try { prev = await readLocalVersion(); } catch (e) { /* ignore */ }
      versionInfo = {
        id: (prev && prev.id) || makeVersionId(),
        pushedAt: (prev && prev.pushedAt) || new Date().toISOString(),
        note: String(updateNote || '').replace(/"/g, '').slice(0, 200)
      };
    }
    try {
      await fs.writeJson(VERSION_FILE, versionInfo, { spaces: 2 });

      // 📢 更新说明要「跟着这次提交走」：必须在 git add 之前写
      //    （以前写在 git add 之后，导致仓库里的 site-notice 永远落后一版）
      try {
        await fs.ensureDir(PUBLIC_DIR);
        await fs.writeJson(path.join(PUBLIC_DIR, 'site-notice.json'), {
          text: updateNote,
          type: 'info',
          source: 'push',
          version: versionInfo.id,
          at: versionInfo.pushedAt
        }, { spaces: 2 });
        logs.push('> 更新说明已写入首页提示\n');
      } catch (e) {
        logs.push(`> 更新说明写入失败（不影响推送）: ${e.message}\n`);
      }

      logs.push(`> 版本特征码: ${versionInfo.id}${shouldBumpVersion ? '（已发布新版本）' : '（作者自用，未发布新版本）'}\n`);
    } catch (e) {
      logs.push(`> 版本特征码写入失败（不影响推送）: ${e.message}\n`);
    }
    
    // 💡 核心修复 2：强制清空 Git 缓存，让新加的 .gitignore 立即生效
    await runCmd('git rm -r --cached . -f');
    
    await runCmd('git add .');

    // 💡 生成「按文件更新」用的清单：客户端逐个 raw 下载，不再依赖 zip 归档
    //    （Gitee 的归档下载已经要求登录，raw 单文件仍然匿名可读）
    try {
      const files = await collectUpdateFiles();
      await fs.writeFile(path.join(__dirname, 'update-files.txt'), files.join('\n') + '\n', 'utf-8');

      // 💡 清单里带上每个文件的大小与 sha256：客户端可以先比对，
      //    只下载真正变过的文件，省流量、也更快
      const manifestFiles = [];
      let manifestBytes = 0;
      for (const rel of files) {
        try {
          const raw = await fs.readFile(path.join(__dirname, rel));
          const buf = normalizeEol(raw);   // 统一换行符后再算，跟仓库里存的一致
          manifestBytes += buf.length;
          manifestFiles.push({
            path: rel,
            size: buf.length,
            sha256: crypto.createHash('sha256').update(buf).digest('hex')
          });
        } catch (e) {
          manifestFiles.push({ path: rel, size: -1, sha256: '' });
        }
      }
      // 💡 中文名的启动文件只能放进 JSON 清单（update-files.txt 保持纯 ASCII，
      //    否则批处理按 GBK 读会变乱码）；JSON 走 UTF-8，没有这个问题
      for (const extra of ['安装与更新.bat', '一键启动.vbs']) {
        try {
          const abs = path.join(__dirname, extra);
          if (!fs.existsSync(abs)) continue;
          if (manifestFiles.some((f) => f.path === extra)) continue;
          const raw = await fs.readFile(abs);
          const buf = normalizeEol(raw);
          manifestBytes += buf.length;
          manifestFiles.push({ path: extra, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), optional: true });
        } catch (e) { /* 忽略 */ }
      }

      await fs.writeJson(path.join(__dirname, 'update-manifest.json'), {
        version: versionInfo.id,
        count: manifestFiles.length,
        totalBytes: manifestBytes,
        files: manifestFiles
      }, { spaces: 2 });
      logs.push(`> 更新清单: ${manifestFiles.length} 个文件，共 ${(manifestBytes / 1024 / 1024).toFixed(1)} MB\n`);

      await runCmd('git add update-files.txt update-manifest.json');
    } catch (e) {
      logs.push(`> ⚠ 更新清单生成失败（不影响推送）: ${e.message}\n`);
    }

    let res2 = await runCmd(`git commit -m "${message.replace(/"/g, '\\"')}"`);
    logs.push(`> git commit: ${res2.success ? '成功' : '跳过(无修改)'}\n`);

    logs.push(`> 正在推送到 GitHub...\n`);
    // 💡 核心修复 3：使用 -f 强推，用干净代码覆盖掉云端已有的隐私文件
    let res3 = await runCmd(`git${authArg} push -u origin main -f`);

    // 万一某些 Git 版本不认 http.extraheader，就用「一次性带 token 的 URL」重试。
    // 注意：这里刻意不加 -u，否则会把带 token 的地址写进 branch 配置
    if (!res3.success) {
      logs.push(`> 常规认证失败，改用备用认证方式重试...\n`);
      const bareUrl = String(config.repoUrl || '').trim()
        .replace(/^https?:\/\//i, '').replace(/^[^@\/]+@/, '').replace(/\.git$/i, '');
      const credPart = String(config.userName || '').trim()
        ? `${encodeURIComponent(String(config.userName).trim())}:${encodeURIComponent(safeToken)}`
        : safeToken;
      const tmpUrl = `https://${credPart}@${bareUrl}.git`;
      const res4 = await runCmd(`git -c credential.helper= push "${tmpUrl}" main -f`);
      if (res4.success) {
        res3 = res4;
      } else {
        res3.output = res3.output + '\n' + res4.output;
      }
    }

    let safeOutput = redactSecrets(res3.output, [safeToken]);
    logs.push(safeOutput + '\n');

    if (!res3.success) return res.json({ success: false, log: logs.join('\n') });

    // 🐜 同步推一份到 Gitee（没配置就跳过；失败不影响本次发布）
    const giteePush = await pushToGitee(runCmd, config);
    if (!giteePush.skipped) {
      logs.push(giteePush.ok ? '> 同步到 Gitee: 成功\n' : ('> 同步到 Gitee: 失败\n' + giteePush.output + '\n'));
    }

    // 💡 更新说明同步到仪表盘：每次推送覆盖上一条，只保留最新
    let noticeSaved = null;
    try {
      const notice = {
        text: updateNote,
        type: 'info',
        source: 'push',
        version: versionInfo.id,
        at: versionInfo.pushedAt
      };
      await fs.writeJson(path.join(PUBLIC_DIR, 'site-notice.json'), notice, { spaces: 2 });
      noticeSaved = notice;
      logs.push(`> 更新说明已同步到仪表盘\n`);
    } catch (e) {
      logs.push(`> 更新说明写入失败（不影响推送）: ${e.message}\n`);
    }

    // 🐜 已经自动同步过 Gitee 就不再弹「去手动同步」的提醒
    const giteeHint = giteePush.ok ? null : await readGiteeHint();

    // 💡 说明一下更新源归属：用户推的是自己的仓库，但「检测更新」仍走程序作者的发布仓，
    //    避免有人误以为推了自己的仓库就会从自己仓库拉新版本
    try {
      const ownRepo = parseRepoUrl(config.repoUrl);
      const upCfg = await readUpdateConfig();
      const isUpstream = ownRepo && upCfg.sources.some(
        (s) => s.repo.host === ownRepo.host && s.repo.repo.toLowerCase() === ownRepo.repo.toLowerCase()
      );
      if (!isUpstream) {
        logs.push('\n[说明] 本次推送的是你自己的仓库，仅用于发布你的站点内容；\n');
        logs.push('       「检测更新」仍从程序作者的发布仓库获取新版本，两者互不影响。\n');
      }
    } catch (e) { /* 说明信息失败不影响推送结果 */ }
    logs.push(`\n[SUCCESS] 代码推送成功（私人文章和设定已安全过滤）！\n`);
    if (giteeHint) {
      logs.push(`[TODO] 版本 ${versionInfo.id} 已上 GitHub，请记得同步 Gitee：\n`);
      logs.push(`       ${giteeHint.repoUrl}\n`);
      logs.push(`       （仓库页 → 管理 → 仓库镜像管理 → 手动同步）\n`);
    }
    res.json({ success: true, log: logs.join('\n'), versionId: versionInfo.id, gitee: giteeHint, giteeSynced: giteePush.skipped ? null : giteePush.ok, notice: noticeSaved, restarting: true });

    // 💡 推送成功后自动重启后台：让刚推上去的 server.js 立刻生效
    //    （先返回响应，再等 1.5 秒重启，避免连接被掐断）
    setTimeout(() => scheduleSelfRestart(1500, '一键推送完成'), 300);
  } catch (error) {
    logs.push(`[ERROR] 执行异常: ${error.message}\n`);
    res.json({ success: false, log: logs.join('\n') });
  }
});

// ================= 💡 检测并拉取 GitHub 更新 =================
app.get('/api/git/check-update', async (req, res) => {
  // 💡 先按「版本号」自动比对（和仪表盘同一套判据）：
  //    文件更新完 version.json 就变了，不会再因为 commit 没记录而提示「有新版本」
  try {
    const cfg = await readUpdateConfig();
    const local = await readLocalVersion();
    if (cfg.sources.length) {
      const hits = [];
      for (const s of cfg.sources) {
        try {
          const rv = await Promise.race([
            fetchRemoteVersion(s.repo, s.branch),
            new Promise((_, rej) => setTimeout(() => rej(new Error('超时')), 5000))
          ]);
          if (rv && rv.id) hits.push({ host: s.repo.host, remoteId: rv.id });
        } catch (e) { /* 这个源读不到就跳过 */ }
      }
      if (hits.length) {
        const newer = hits.find((h) => h.remoteId !== local.id);
        if (newer) {
          return res.json({
            success: true,
            hasUpdate: true,
            mode: 'version',
            logs: [`${newer.host}: 远端 ${newer.remoteId}，本地 ${local.id || '（无）'}`]
          });
        }
        return res.json({
          success: true,
          hasUpdate: false,
          mode: 'version',
          logs: [`版本号一致：${local.id}`]
        });
      }
    }
  } catch (e) { /* 版本比对失败就继续走下面的 git 比对 */ }

  // 💡 没有 git-config.json（例如朋友那边没有 Token）时，自动改走匿名更新检查：
  //    只读 update-config.json 里的公开仓库地址，不需要任何凭据。
  if (!fs.existsSync(GIT_CONFIG_FILE)) return anonymousCheckUpdate(res);

  const runCmd = (cmd) => new Promise((resolve) => {
    exec(cmd, { cwd: __dirname, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => {
      if (error) resolve({ success: false, output: stderr || stdout || error.message });
      else resolve({ success: true, output: stdout || stderr });
    });
  });

  try {
    const config = await fs.readJson(GIT_CONFIG_FILE);
    const safeToken = String(config.token || '').trim();
    const authArg = basicAuthHeaderArg(safeToken);

    // 确保连接到正确的仓库（remote 只存干净地址，token 走请求头）
    await sanitizeOriginRemote(runCmd, config.repoUrl);

    // 拉取远程分支信息（只拉取不合并）
    const fetchRes = await runCmd(`git${authArg} fetch origin main`);
    if (!fetchRes.success) return res.json({ success: false, error: '拉取远程信息失败，请检查网络或 Token：' + redactSecrets(fetchRes.output, [safeToken]) });

    // 检查落后多少个 commit
    const countRes = await runCmd('git rev-list HEAD...origin/main --count');
    const count = parseInt(countRes.output.trim(), 10);

    if (count > 0) {
      // 有更新，获取更新日志
      const logRes = await runCmd('git log HEAD..origin/main --pretty=format:"%h - %s (%cr)"');
      res.json({ success: true, hasUpdate: true, count, logs: logRes.output.split('\n') });
    } else {
      res.json({ success: true, hasUpdate: false, count: 0, logs: [] });
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/api/git/pull', async (req, res) => {
  // 💡 没有 git-config.json（朋友那边没 Token）时，别报错卡死：
  //    老版本后台的「更新」按钮调的就是这个接口，直接转交给匿名 zip 更新
  if (!fs.existsSync(GIT_CONFIG_FILE)) return res.redirect(302, '/api/update/zip');

  const runCmd = (cmd) => new Promise((resolve) => {
    exec(cmd, { cwd: __dirname, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => {
      if (error) resolve({ success: false, output: stderr || stdout || error.message });
      else resolve({ success: true, output: stdout || stderr });
    });
  });

  let logs = [];
  try {
    const config = await fs.readJson(GIT_CONFIG_FILE);
    const safeToken = String(config.token || '').trim();
    const authArg = basicAuthHeaderArg(safeToken);

    // remote 只存干净地址，token 走一次性请求头
    await sanitizeOriginRemote(runCmd, config.repoUrl);
    
    logs.push('> 正在暂存本地修改（防止冲突）...');
    await runCmd('git add .');
    await runCmd('git stash');
    
    logs.push('> 正在拉取远程最新代码...');
    const pullRes = await runCmd(`git${authArg} pull origin main`);
    
    logs.push('> 正在恢复你的本地文件...');
    const popRes = await runCmd('git stash pop');
    
    if (pullRes.success) {
      res.json({ success: true, log: logs.join('\n') + '\n' + redactSecrets(pullRes.output, [safeToken]) + '\n' + redactSecrets(popRes.output, [safeToken]) });
    } else {
      res.json({ success: false, error: redactSecrets(pullRes.output, [safeToken]) });
    }
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});
// ================= 防吃书一致性校验接口 (智能模糊匹配版) =================
app.get('/api/audit/check', async (req, res) => {
  try {
    const conflicts = [];
    const charFile = path.join(PUBLIC_DIR, 'characters.json');
    
    if (!fs.existsSync(charFile)) {
      return res.json({ conflicts: [] });
    }

    const characters = await fs.readJson(charFile);
    const deadCharacters = characters.filter(c => c.status === 'dead' && c.deathChapter);

    if (deadCharacters.length === 0) {
      return res.json({ conflicts: [], message: '没有已标记死亡且填写了死亡章节的角色。' });
    }

    const allChapters = [];
    const collectChapters = (dir) => {
      if (!fs.existsSync(dir)) return;
      const files = fs.readdirSync(dir);
      for (const file of files) {
        if (file.startsWith('.') || file === 'inbox.json') continue;
        const fullPath = path.join(dir, file);
        if (fs.statSync(fullPath).isDirectory()) {
          collectChapters(fullPath);
        } else if (file.endsWith('.md')) {
          allChapters.push({
            fileName: file.replace('.md', ''),
            fullPath: fullPath,
            relativePath: path.relative(LIBRARY_DIR, fullPath).replace(/\\/g, '/').replace('.md', '')
          });
        }
      }
    };
    collectChapters(LIBRARY_DIR);
    
    allChapters.sort((a, b) => a.fileName.localeCompare(b.fileName, 'zh-CN', { numeric: true }));

    const extractNumber = (str) => {
      if (!str) return null;
      const match = str.match(/\d+/);
      if (match) return parseInt(match[0], 10);
      
      const cnNums = { '一':1, '二':2, '三':3, '四':4, '五':5, '六':6, '七':7, '八':8, '九':9, '十':10 };
      for (let key in cnNums) {
        if (str.includes(key)) {
          if (key === '十' && str.indexOf('十') > 0) return 20; 
          return cnNums[key];
        }
      }
      return null;
    };

    deadCharacters.forEach(char => {
      const deathNum = extractNumber(char.deathChapter);
      let deathIdx = -1;

      if (deathNum !== null) {
        deathIdx = allChapters.findIndex(ch => extractNumber(ch.fileName) === deathNum);
      } 
      
      if (deathIdx === -1) {
        deathIdx = allChapters.findIndex(ch => ch.fileName.includes(char.deathChapter));
      }

      if (deathIdx === -1) return; 

      for (let i = deathIdx + 1; i < allChapters.length; i++) {
        const chapter = allChapters[i];
        const content = fs.readFileSync(chapter.fullPath, 'utf-8');
        
        if (content.includes(char.name)) {
          conflicts.push({
            character: char.name,
            deathTime: char.deathChapter,
            errorType: '死后复活',
            fileName: chapter.fileName,
            filePath: chapter.relativePath
          });
        }
      }
    });

    res.json({ conflicts });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
// ================= 版权保护与系统控制接口 =================
const PROTECTION_CONFIG_FILE = path.join(PUBLIC_DIR, 'protection-config.json');
const SITE_NOTICE_FILE = path.join(PUBLIC_DIR, 'site-notice.json'); // 💡 新增首页提示文件

// 1. 读取/保存保护配置
app.get('/api/protection/config', async (req, res) => {
  if (!fs.existsSync(PROTECTION_CONFIG_FILE)) {
    // 💡 全新安装：作者名和版权文案留空，界面上显示「自定义」，等用户自己填
    await fs.writeJson(PROTECTION_CONFIG_FILE, {
      enableNovelSync: true, 
      enableWatermark: true,          // 零宽隐形水印
      enableVisibleWatermark: true,   // 页面上的淡纹水印（防截图/OCR）
      watermarkOpacity: 0.05,
      watermarkSite: '',              // 留空则自动用当前域名
      copyMode: 'block',              // 默认禁止复制；改成 mark 则只加尾注
      enableCopyNote: true,           // 关闭「禁止复制」时，是否加尾注
      authorName: '', 
      enableAntiCopy: true,           // 默认开启禁止复制
      copyrightText: '',
      targetWords: 0,
      lastCertifiedMilestone: 0
    }, { spaces: 2 });
  }
  res.json(await fs.readJson(PROTECTION_CONFIG_FILE));
});

app.post('/api/protection/config', async (req, res) => {
  await fs.writeJson(PROTECTION_CONFIG_FILE, req.body, { spaces: 2 });
  res.json({ success: true });
});

// 2. 💡 新增：精准统计小说字数（仅统计 library 目录，剔除符号）
app.get('/api/protection/stats', async (req, res) => {
  try {
    let totalWords = 0;
    let chapterCount = 0;
    
    const countWords = (dir) => {
      if (!fs.existsSync(dir)) return;
      const files = fs.readdirSync(dir);
      for (const file of files) {
        if (file.startsWith('.')) continue;
        const fullPath = path.join(dir, file);
        if (fs.statSync(fullPath).isDirectory()) {
          countWords(fullPath); 
        } else if (file.endsWith('.md')) {
          const rawContent = fs.readFileSync(fullPath, 'utf-8');
          let cleanText = rawContent
            .replace(/<[^>]+>/g, '')                  
            .replace(/!\[.*?\]\(.*?\)/g, '')          
            .replace(/\[(.*?)\]\(.*?\)/g, '$1')       
            .replace(/[#*_`~=\-|>\s\n\r]/g, '');     
          totalWords += cleanText.length;
          chapterCount++;
        }
      }
    };
    countWords(LIBRARY_DIR);
    res.json({ totalWords, chapterCount });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 3. 💡 新增：读取/保存首页系统提示
app.get('/api/site-notice', async (req, res) => {
  if (!fs.existsSync(SITE_NOTICE_FILE)) {
    await fs.writeJson(SITE_NOTICE_FILE, { text: '', type: 'info' }, { spaces: 2 });
  }
  res.json(await fs.readJson(SITE_NOTICE_FILE));
});

app.post('/api/site-notice', async (req, res) => {
  await fs.writeJson(SITE_NOTICE_FILE, req.body, { spaces: 2 });
  res.json({ success: true });
});

// 💡 零宽水印生成工具
const generateZeroWidthWatermark = (text) => {
  // ... 保持原有的水印生成逻辑不变 ...
  let result = '';
  for (let i = 0; i < text.length; i++) {
    const charCode = text.charCodeAt(i);
    const binary = charCode.toString(2).padStart(16, '0');
    for (let bit of binary) {
      result += bit === '0' ? '\u200b' : '\u200c'; 
    }
  }
  return result + '\u200d'; 
};

// ================= 💡 一键导出纯净系统包 (包含运行环境，开箱即用) =================
app.get('/api/export/init', async (req, res) => {
  try {
    const tempDir = path.join(__dirname, '.temp_export_build');
    await fs.remove(tempDir);
    await fs.ensureDir(tempDir);

    const keepList = [
      'server.js', 'admin.html', 'package.json', 'package-lock.json', 
      'plugin', 'website', 
      '一键启动.vbs', 'start.bat', 'loading.html', 
      'icon.svg', 'icon3.ico', '幻想世界启动器.lnk'
    ];

    for (const item of keepList) {
      const srcPath = path.join(__dirname, item);
      const destPath = path.join(tempDir, item);
      if (!fs.existsSync(srcPath)) continue;

            if (item === 'website') {
        await fs.copy(srcPath, destPath, {
          filter: (src) => {
            // 1. 排除缓存和依赖
            if (src.includes('node_modules') || src.includes('.vitepress/dist') || src.includes('.vitepress/cache')) return false;
            if (src.includes('docs/public/assets')) return false;
            if (src.includes('site-icon')) return true; // 💡 允许导出网站的 Favicon 图标
            if (src.includes('docs/novel/chapters')) return false;
            
            // 2. 💡 核心保护：只保留系统自带模板，剔除你写的私人文章
            if (src.includes('website/docs') && src.endsWith('.md')) {
              const fileName = path.basename(src);
              // 允许导出的系统模板文件白名单
              const systemFiles = [
                'index.md', 'novel.md', 'timeline.md', 'characters.md', 
                'graph.md', 'finance.md', 'world-tree.md', 'map.md', 
                'plotline.md', 'audit.md', 'protection.md', 'github.md', 
                'home-editor.md', 'plugin-builder.md', 'diagnostic.md'
              ];
              // 如果你自己写的文章名字不在这个白名单里，直接跳过不打包
              if (!systemFiles.includes(fileName)) return false;
            }
            return true;
          }
        });
      }
    }

        // 2. 使用 fs-extra 复制 node_modules（开启 dereference 防止 Windows 软链接报错）
    const nmSrc = path.join(__dirname, 'node_modules');
    const nmDest = path.join(tempDir, 'node_modules');
    if (fs.existsSync(nmSrc)) {
      await fs.copy(nmSrc, nmDest, { dereference: true });
    }

    // 构建干净的空数据文件
    const publicDir = path.join(tempDir, 'website/docs/public');
    await fs.ensureDir(publicDir);
    await fs.writeJson(path.join(publicDir, 'characters.json'), [], { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'timeline.json'), [], { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'graph.json'), { nodes: [], links: [] }, { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'map.json'), { image: '', markers: [] }, { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'world-tree.json'), [], { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'plotline.json'), [], { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'finance.json'), {
      items: [], stocks: [], currencies: [{ symbol: 'Gold', name: '黄金', basePrice: 1, currentPrice: 1 }]
    }, { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'protection-config.json'), {
      enableNovelSync: true, enableWatermark: true, authorName: '新作者', enableAntiCopy: true, copyrightText: '请支持正版。', targetWords: 100000, lastCertifiedMilestone: 0
    }, { spaces: 2 });

    const chaptersDir = path.join(tempDir, 'website/docs/novel/chapters');
    await fs.ensureDir(chaptersDir);
    const libDir = path.join(tempDir, 'library');
    await fs.ensureDir(libDir);
    await fs.writeFile(path.join(libDir, '.gitkeep'), '');

    const zipName = `my-world-system-init.zip`;
    const zipPath = path.join(__dirname, zipName);
    
    await new Promise((resolve, reject) => {
      exec(`tar --force-local -a -c -f "${zipPath}" -C "${tempDir}" .`, { maxBuffer: 1024 * 1024 * 100, windowsHide: true }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });

    await fs.remove(tempDir);
    res.download(zipPath, zipName, async () => { await fs.remove(zipPath); });

  } catch (error) {
    res.status(500).send('导出失败: ' + error.message);
  }
});

// ================= 💡 一键导出全站干净模板 (无 node_modules，适合开发者) =================
app.get('/api/export/template', async (req, res) => {
  try {
    const tempDir = path.join(__dirname, '.temp_export_build');
    await fs.remove(tempDir);
    await fs.ensureDir(tempDir);

    const keepList = [
      'server.js', 'admin.html', 'package.json', 'package-lock.json', 
      'plugin', 'website',
      '一键启动.vbs', 'start.bat', 'loading.html', 
      'icon.svg', 'icon3.ico', '幻想世界启动器.lnk'
    ];
    
    for (const item of keepList) {
      const srcPath = path.join(__dirname, item);
      const destPath = path.join(tempDir, item);
      if (!fs.existsSync(srcPath)) continue;

            if (item === 'website') {
        await fs.copy(srcPath, destPath, {
          filter: (src) => {
            // 1. 排除缓存和依赖
            if (src.includes('node_modules') || src.includes('.vitepress/dist') || src.includes('.vitepress/cache')) return false;
            if (src.includes('docs/public/assets')) return false;
            if (src.includes('docs/novel/chapters')) return false;
            
            // 2. 💡 核心保护：只保留系统自带模板，剔除你写的私人文章
            if (src.includes('website/docs') && src.endsWith('.md')) {
              const fileName = path.basename(src);
              // 允许导出的系统模板文件白名单
              const systemFiles = [
                'index.md', 'novel.md', 'timeline.md', 'characters.md', 
                'graph.md', 'finance.md', 'world-tree.md', 'map.md', 
                'plotline.md', 'audit.md', 'protection.md', 'github.md', 
                'home-editor.md', 'plugin-builder.md', 'diagnostic.md'
              ];
              // 如果你自己写的文章名字不在这个白名单里，直接跳过不打包
              if (!systemFiles.includes(fileName)) return false;
            }
            return true;
          }
        });
      }
    }

    // 构建干净的空数据文件
    const publicDir = path.join(tempDir, 'website/docs/public');
    await fs.ensureDir(publicDir);
    await fs.writeJson(path.join(publicDir, 'characters.json'), [], { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'timeline.json'), [], { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'graph.json'), { nodes: [], links: [] }, { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'map.json'), { image: '', markers: [] }, { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'world-tree.json'), [], { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'plotline.json'), [], { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'finance.json'), {
      items: [], stocks: [], currencies: [{ symbol: 'Gold', name: '黄金', basePrice: 1, currentPrice: 1 }]
    }, { spaces: 2 });
    await fs.writeJson(path.join(publicDir, 'protection-config.json'), {
      enableNovelSync: true, enableWatermark: true, authorName: '新作者', enableAntiCopy: true, copyrightText: '请支持正版。', targetWords: 100000, lastCertifiedMilestone: 0
    }, { spaces: 2 });

    await fs.emptyDir(path.join(tempDir, 'library'));
    await fs.ensureDir(path.join(tempDir, 'website/docs/novel/chapters'));

    const zipName = `my-world-system-template.zip`;
    const zipPath = path.join(__dirname, zipName);
    
    await new Promise((resolve, reject) => {
      exec(`tar -a -c -f "${zipPath}" -C "${tempDir}" .`, { maxBuffer: 1024 * 1024 * 100, windowsHide: true }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });

    await fs.remove(tempDir);
    res.download(zipPath, zipName, async () => { await fs.remove(zipPath); });

  } catch (error) {
    res.status(500).send('导出失败: ' + error.message);
  }
});

// ================= 💡 插件与系统诊断接口 =================
const NAVIGATION_FILE = path.join(PUBLIC_DIR, 'navigation.json');

// 💡 系统内置插件的专属中文字典（图标 + 名称）
const systemPluginMap = {
  'dashboard': { name: '仪表盘', icon: '📊' },
  'writer': { name: '沉浸码字', icon: '✍️' },
  'timeline': { name: '时间线', icon: '⏳' },
  'characters': { name: '人物档案', icon: '👤' },
  'graph': { name: '关系图谱', icon: '🕸️' },
  'finance': { name: '金融中心', icon: '💰' },
  'world-tree': { name: '世界观树', icon: '🌍' },
  'map': { name: '世界地图', icon: '🗺️' },
  'epoch-map': { name: '纪元地图', icon: '🕰️' },
  'history': { name: '历史模拟插件', icon: '📜' },
  'plotline': { name: '剧情大纲', icon: '🎬' },
  'audit': { name: '防吃书校验', icon: '🕵️' },
  'protection': { name: '版权与目标', icon: '🎯' },
  'github': { name: '一键推送', icon: '🚀' },
  'home-editor': { name: '首页设计与导出', icon: '🎨' },
  'plugin-builder': { name: '插件工厂', icon: '🏭' },
  'firewall': { name: '防火墙', icon: '🛡️' },
  'backup': { name: '数据安全', icon: '🛟' },
  'tech-tree': { name: '科技树', icon: '🌳' },
  'deduction': { name: '推理设局台', icon: '🔍' },
  'rules-horror': { name: '规则怪谈', icon: '🚪' },
  'geo': { name: '城国设计台', icon: '🏛️' },
  'screenplay': { name: '剧本写作', icon: '🎬' },
  'diagnostic': { name: '环境检测', icon: '🩺' },
  'article': { name: '世界观写作', icon: '📝' },
  'character-score': { name: '人物塑造评分', icon: '🎯' }
};

// 🔒 私人插件：只在本机后台显示；文件名写进 .gitignore，不随推送 / 更新外发
const PRIVATE_PLUGIN_IDS = ['character-score'];

// 📱 手机版判定：存在 <id>.mobile.html，或主文件里写了 <meta name="mobile" content="ready">
function hasMobileVersion(id) {
  return mobileInfo(id).ready;
}

// 返回 { ready, file }：file 为 true 说明有独立的 xxx.mobile.html 文件
function mobileInfo(id) {
  try {
    const mobileFile = path.join(__dirname, 'plugin', `${id}.mobile.html`);
    if (fs.existsSync(mobileFile)) return { ready: true, file: true };
    const mainFile = path.join(__dirname, 'plugin', `${id}.html`);
    if (!fs.existsSync(mainFile)) return { ready: false, file: false };
    const head = fs.readFileSync(mainFile, 'utf-8').slice(0, 2000);
    const ready = /<meta\s+name=["']mobile["']\s+content=["']ready["']/i.test(head);
    return { ready, file: false };
  } catch (e) {
    return { ready: false, file: false };
  }
}

// ================= 📢 公告（与版本号解耦） =================
// 💡 公告单独走一个文件，客户端每次刷新直接拉仓库里的 announcement.json，
//    不需要发新版本、不需要走更新清单。
const ANNOUNCE_FILE = path.join(__dirname, 'announcement.json');
const ANNOUNCE_CACHE_MS = 30 * 1000;
let announceCache = { at: 0, data: null, source: 'none' };

// 没有任何公告时的默认内容（新装用户第一次打开就能看到一句欢迎）
const DEFAULT_ANNOUNCEMENT = {
  id: 'welcome',
  title: '👋 欢迎使用幻想域写作系统',
  body: '有问题请及时在 B 站私信哦～～',
  level: 'info',
  at: ''
};

function emptyAnnouncement() {
  return { ...DEFAULT_ANNOUNCEMENT };
}

async function readLocalAnnouncement() {
  try {
    if (fs.existsSync(ANNOUNCE_FILE)) {
      const d = await fs.readJson(ANNOUNCE_FILE);
      return { ...emptyAnnouncement(), ...d };
    }
  } catch (e) { /* 忽略 */ }
  return null;
}

// 从仓库直接拉 announcement.json（优先用你自己推送的仓库，其次更新源）
async function fetchRemoteAnnouncement() {
  const candidates = [];

  // ① 你自己配置的仓库（就是「一键推送」用的那个）
  try {
    if (fs.existsSync(GIT_CONFIG_FILE)) {
      const own = parseRepoUrl((await fs.readJson(GIT_CONFIG_FILE)).repoUrl);
      if (own) candidates.push({ repo: own, branch: 'main' });
    }
  } catch (e) { /* 忽略 */ }

  // ② 保底：更新源里的仓库
  try {
    const cfg = await readUpdateConfig();
    for (const s of (cfg.sources || [])) {
      if (!s || !s.repo) continue;
      const dup = candidates.some((c) => c.repo.host === s.repo.host && c.repo.repo.toLowerCase() === s.repo.repo.toLowerCase());
      if (!dup) candidates.push({ repo: s.repo, branch: s.branch || 'main' });
    }
  } catch (e) { /* 忽略 */ }

  for (const c of candidates) {
    for (const base of rawBaseUrls(c.repo, c.branch)) {
      try {
        const text = await httpsGetText(base + '/announcement.json', 4000);
        const d = JSON.parse(text);
        if (!d || !d.id) continue;
        return { ...emptyAnnouncement(), ...d, source: 'remote' };
      } catch (e) { /* 换下一个源 */ }
    }
  }
  return null;
}

async function getAnnouncement(force) {
  const now = Date.now();
  if (!force && announceCache.data && (now - announceCache.at) < ANNOUNCE_CACHE_MS) {
    return announceCache;
  }

  // 💡 两边都读，谁的时间更新就用谁。
  //    只看远端会踩两个坑：CDN（jsDelivr）缓存旧公告、或者 push 还没成功时远端落后。
  const remote = await fetchRemoteAnnouncement();
  const local = await readLocalAnnouncement();

  const ts = (a) => {
    const t = a && a.at ? Date.parse(a.at) : NaN;
    if (!Number.isNaN(t)) return t;
    const m = a && a.id ? /^(\d{8})-(\d{4})$/.exec(a.id) : null;   // 20261119-2217
    if (m) {
      const d = m[1], hm = m[2];
      return Date.parse(`${d.slice(0,4)}-${d.slice(4,6)}-${d.slice(6,8)}T${hm.slice(0,2)}:${hm.slice(2,4)}:00+08:00`) || 0;
    }
    return 0;
  };

  let pick = remote;
  let source = 'remote';
  if (!remote) {
    pick = local;
    source = local ? 'local' : 'none';
  } else if (local && ts(local) > ts(remote)) {
    pick = local;
    source = 'local';
  }

  // 💡 两边都没有 → 用默认欢迎公告，别让仪表盘空着
  if (!pick) {
    pick = emptyAnnouncement();
    source = 'default';
  }

  // 标题和正文一样时，正文留空，避免仪表盘显示两遍
  if (pick && pick.body && pick.title && pick.body.trim() === pick.title.trim()) {
    pick = { ...pick, body: '' };
  }

  announceCache = { at: now, data: pick, source };
  return announceCache;
}

// 发布公告：只写文件，不动版本号
async function publishAnnouncement({ title, body, level, at }) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  const announcement = {
    id: stamp,
    title: String(title || '').trim(),
    body: String(body || '').trim(),
    level: ['info', 'warn', 'alert'].includes(level) ? level : 'info',
    at: at || now.toISOString()
  };
  // 💡 只有一行时，标题和正文会是同一句，正文留空避免显示两遍
  if (announcement.body && announcement.body === announcement.title) {
    announcement.body = '';
  }
  await fs.writeJson(ANNOUNCE_FILE, announcement, { spaces: 2 });
  // ⚠️ 不要写 site-notice.json：
  //    那个文件是「版本更新说明」，属于发版通道；公告写进去会被仪表盘当成更新说明，
  //    出现「更新说明 = 公告内容」的重复显示。
  announceCache = { at: Date.now(), data: { ...announcement, source: 'local' }, source: 'local' };
  return announcement;
}

// ================= 🛡️ 路径安全 ================
// 💡 用户传来的路径必须落在指定目录内，否则一律拒绝（防目录穿越）
// ================= 🐜 双仓库推送（GitHub + Gitee） =================
// 💡 为什么推两份：GitHub 在校园网常被 TLS 拦截，客户端读公告/版本号实际只能走 Gitee；
//    只推 GitHub 时 Gitee 靠镜像同步，会滞后，导致「刚发布却看不到」。
async function pushToGitee(runCmd, cfg, branch = 'main') {
  const url = String(cfg.giteeRepoUrl || '').trim();
  const token = String(cfg.giteeToken || '').trim();
  const user = String(cfg.giteeUser || '').trim();
  if (!url || !token) return { skipped: true, ok: false, output: '' };

  const clean = cleanGitUrl(url);
  if (!clean) return { skipped: true, ok: false, output: 'Gitee 仓库地址无效' };

  // 💡 用户名必须是「令牌所属账号」，且该账号对仓库有推送权限。
  //    常见错误：填了昵称/别的账号 → 403 "The token username invalid"。
  //    这里依次尝试：用户填的 → 仓库地址里的 owner。
  const ownerMatch = /\/([^\/]+)\/[^\/]+\.git$/i.exec(clean);
  const owner = ownerMatch ? ownerMatch[1] : '';
  const candidates = [user, owner].filter((v, i, arr) => v && arr.indexOf(v) === i);

  let last = null;
  for (const name of candidates) {
    const pair = `${name}:${token}`;
    const b64 = Buffer.from(pair, 'utf8').toString('base64');
    const authArg = ` -c credential.helper= -c http.extraheader="Authorization: Basic ${b64}"`;
    let res = await runCmd(`git${authArg} push "${clean}" ${branch} -f`);

    if (!res.success) {
      const bareUrl = clean.replace(/^https?:\/\//i, '').replace(/^[^@\/]+@/, '');
      const tmpUrl = `https://${encodeURIComponent(name)}:${encodeURIComponent(token)}@${bareUrl}`;
      const retry = await runCmd(`git -c credential.helper= push "${tmpUrl}" ${branch} -f`);
      if (retry.success) res = retry;
      else res.output = res.output + '\n' + retry.output;
    }

    if (res.success) {
      return { skipped: false, ok: true, output: redactSecrets(res.output, [token]), usedUser: name };
    }
    last = res;
  }

  const hint = '（Gitee 认证失败：用户名要是令牌所属账号，且对该仓库有推送权限）';
  return {
    skipped: false,
    ok: false,
    output: redactSecrets((last ? last.output : '') + '\n' + hint, [token]),
    usedUser: candidates[candidates.length - 1] || ''
  };
}

function safeJoin(baseDir, rel) {
  const base = path.resolve(baseDir);
  const target = path.resolve(base, String(rel == null ? '' : rel));
  if (target === base) return null;
  if (!target.startsWith(base + path.sep)) return null;
  return target;
}

// 静态目录里绝对不允许直接下载的文件（不管有没有登录）
function isBlockedStaticPath(p) {
  const low = String(p).toLowerCase();
  if (low === '/server.js' || low === '/package.json' || low === '/package-lock.json') return true;
  if (low === '/git-config.json' || low === '/firewall-config.json') return true;
  if (low === '/update-config.json' || low === '/update-manifest.json') return true;
  if (low.startsWith('/update-')) return true;
  if (low === '/server_log.txt' || low === '/dev_log.txt') return true;
  if (low.startsWith('/library/')) return true;
  if (low.startsWith('/node_modules/')) return true;
  if (low.startsWith('/.git/') || low === '/.git') return true;
  if (low.endsWith('.vbs') || low.endsWith('.bat') || low.endsWith('.zip')) return true;
  if (low.startsWith('/__')) return true;
  return false;
}

// ================= 🔐 远程访问鉴权 =================
// 💡 只有「手机访问已开启」（localOnly = false）时才要求登录：
//    本机访问不做任何拦截，桌面端体验完全不变。
const AUTH_SESSIONS = new Map();          // token -> { expire }
const AUTH_FAILS = new Map();             // ip -> { count, until }
const AUTH_TTL_MS = 24 * 60 * 60 * 1000;  // 登录有效期 24 小时

function hashRemotePassword(pw) {
  return crypto.createHash('sha256').update('mw-remote:' + String(pw)).digest('hex');
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isAuthed(req) {
  const token = parseCookies(req).mw_auth;
  if (!token) return false;
  const hit = AUTH_SESSIONS.get(token);
  if (!hit) return false;
  if (hit.expire < Date.now()) { AUTH_SESSIONS.delete(token); return false; }
  return true;
}

// 当前会话的角色：admin / guest
function sessionRole(req) {
  const token = parseCookies(req).mw_auth;
  const hit = token && AUTH_SESSIONS.get(token);
  return (hit && hit.role) || 'admin';
}

function clientIp(req) {
  return String((req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')).replace('::ffff:', '');
}

// 不需要登录就能访问的路径
function isPublicPath(p) {
  if (p === '/login.html') return true;
  if (p.startsWith('/api/auth/')) return true;
  if (p.startsWith('/libs/')) return true;
  if (p === '/favicon.ico' || p === '/icon3.ico') return true;
  if (/\.(css|js|mjs|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|map)$/i.test(p)) return true;
  return false;
}



// 查询是否需要登录
app.get('/api/auth/status', (req, res) => {
  res.json({
    required: !firewallConfig.localOnly,
    authed: firewallConfig.localOnly ? true : isAuthed(req),
    hasPassword: !!firewallConfig.remotePassHash,
    // 👀 本机 = 主人；访客码登录的 = guest（只读）
    role: firewallConfig.localOnly ? 'admin' : (isAuthed(req) ? sessionRole(req) : '')
  });
});

// 登录
app.post('/api/auth/login', (req, res) => {
  const ip = clientIp(req);
  const now = Date.now();
  const fail = AUTH_FAILS.get(ip) || { count: 0, until: 0 };
  if (fail.until > now) {
    return res.status(429).json({ error: '试错太多次，请等一分钟再试' });
  }

  const cfg = firewallConfig;
  const pw = String((req.body && req.body.password) || '').trim();
  if (!pw) return res.status(400).json({ error: '请输入访问码' });

  // 👀 访客码：只读，能看不能改
  //    ⚠️ 必须放在「是否设了远程访问码」之前判断：
  //       只发访客码、没设主人访问码的情况也要能进
  const guestCode = String(cfg.guestCode || '').trim();
  if (guestCode && pw === guestCode) {
    AUTH_FAILS.delete(ip);
    const token = crypto.randomBytes(24).toString('hex');
    AUTH_SESSIONS.set(token, { expire: now + AUTH_TTL_MS, role: 'guest' });
    res.setHeader('Set-Cookie', `mw_auth=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${AUTH_TTL_MS / 1000}`);
    return res.json({ success: true, role: 'guest' });
  }

  if (!cfg.remotePassHash) {
    return res.status(400).json({ error: '还没设置远程访问码，请在本机「防火墙」页面设置' });
  }

  if (hashRemotePassword(pw) !== cfg.remotePassHash) {
    fail.count += 1;
    if (fail.count >= 5) { fail.count = 0; fail.until = now + 60000; }
    AUTH_FAILS.set(ip, fail);
    return res.status(401).json({ error: '访问码不对' });
  }

  AUTH_FAILS.delete(ip);
  const token = crypto.randomBytes(24).toString('hex');
  AUTH_SESSIONS.set(token, { expire: now + AUTH_TTL_MS, role: 'admin' });
  res.setHeader('Set-Cookie', `mw_auth=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${AUTH_TTL_MS / 1000}`);
  res.json({ success: true });
});

// 退出
app.post('/api/auth/logout', (req, res) => {
  const token = parseCookies(req).mw_auth;
  if (token) AUTH_SESSIONS.delete(token);
  res.setHeader('Set-Cookie', 'mw_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ success: true });
});

// 设置 / 修改远程访问密码（仅本机可用）
app.post('/api/auth/password', async (req, res) => {
  if (!firewallConfig.localOnly && !isAuthed(req)) {
    return res.status(401).json({ error: '请先登录' });
  }
  const pw = String((req.body && req.body.password) || '');
  if (pw.length < 4) return res.status(400).json({ error: '访问码至少 4 位' });
  firewallConfig = { ...firewallConfig, remotePassHash: hashRemotePassword(pw) };
  try { await fs.writeJson(FIREWALL_CONFIG_FILE, firewallConfig, { spaces: 2 }); } catch (e) {}
  res.json({ success: true });
});

// ================= 🛡️ 防火墙接口 =================
// 当前监听情况 + 开关配置
app.get('/api/firewall/config', (req, res) => {
  const os = require('os');
  const nets = os.networkInterfaces();
  const lanIps = [];
  for (const name of Object.keys(nets)) {
    for (const info of nets[name] || []) {
      if (info.family === 'IPv4' && !info.internal) lanIps.push(info.address);
    }
  }
  res.json({
    ...firewallConfig,
    lanIps,
    listening: firewallConfig.localOnly ? '127.0.0.1（仅本机）' : '0.0.0.0（局域网可见）',
    port: 3001
  });
});

// ================= 🌐 局域网地址探测 =================
// 💡 校园网/公司网常见情况：只有 IPv6、或者 IPv4 还没认证（169.254 开头的临时地址）
function collectLanInfo() {
  const os = require('os');
  const nets = os.networkInterfaces();
  const all = [];
  for (const name of Object.keys(nets)) {
    for (const info of nets[name] || []) {
      const family = info.family === 4 ? 'IPv4' : (info.family === 6 ? 'IPv6' : info.family);
      all.push({ name, address: info.address, family, internal: !!info.internal });
    }
  }

  const isLinkLocal = (a) => a.startsWith('169.254.');
  const isLoopback = (a) => a.startsWith('127.') || a === '::1';
  const isPrivate = (a) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);

  const v4 = all.filter((x) => x.family === 'IPv4' && !x.internal && !isLoopback(x.address));

  // 排序：普通私有网段优先，169.254 临时地址排最后
  const ranked = [
    ...v4.filter((x) => isPrivate(x.address)),
    ...v4.filter((x) => !isPrivate(x.address) && !isLinkLocal(x.address)),
    ...v4.filter((x) => isLinkLocal(x.address))
  ];

  const lanIps = [...new Set(ranked.map((x) => x.address))];
  const linkLocalOnly = lanIps.length > 0 && lanIps.every((a) => isLinkLocal(a));

  // 💡 全局 IPv6（fe80 链路本地地址手机用不了，排除）
  const ipv6Global = all
    .filter((x) => x.family === 'IPv6' && !x.internal && !x.address.startsWith('fe80') && x.address !== '::1')
    .map((x) => x.address);

  return {
    all,
    lanIps,
    ipv6Global: [...new Set(ipv6Global)],
    interfaces: all.filter((x) => !x.internal),
    linkLocalOnly
  };
}

// 用 UDP 连一下外网地址，问系统「你会从哪个网卡出去」——不会真的发包
function probePrimaryIp() {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v || ''); } };
    try {
      const dgram = require('dgram');
      const sock = dgram.createSocket('udp4');
      sock.on('error', () => { try { sock.close(); } catch (e) {} finish(''); });
      try {
        sock.connect(80, '8.8.8.8', () => {
          let addr = '';
          try { addr = sock.address().address || ''; } catch (e) {}
          try { sock.close(); } catch (e) {}
          finish(addr);
        });
      } catch (e) { finish(''); }
      setTimeout(() => { try { sock.close(); } catch (e) {} finish(''); }, 1500);
    } catch (e) { finish(''); }
  });
}

// ================= 📱 插件手机版页面 =================
// 读取某插件的手机版页面（没有就返回空）
app.get('/api/plugin/mobile', async (req, res) => {
  try {
    const id = String(req.query.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!id) return res.status(400).json({ error: '缺少插件 ID' });
    const file = path.join(__dirname, 'plugin', `${id}.mobile.html`);
    const exists = fs.existsSync(file);
    res.json({
      id,
      exists,
      content: exists ? await fs.readFile(file, 'utf-8') : '',
      mainExists: fs.existsSync(path.join(__dirname, 'plugin', `${id}.html`))
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 保存手机版页面
app.post('/api/plugin/mobile', async (req, res) => {
  try {
    const id = String(req.body && req.body.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const content = String(req.body && req.body.content || '');
    if (!id) return res.status(400).json({ error: '缺少插件 ID' });
    if (content.length < 50) return res.status(400).json({ error: '内容太短，至少要是一个完整的 HTML' });
    if (!/<!DOCTYPE|<html/i.test(content)) return res.status(400).json({ error: '看起来不是 HTML 页面' });
    const file = path.join(__dirname, 'plugin', `${id}.mobile.html`);
    await fs.writeFile(file, content, 'utf-8');
    res.json({ success: true, file: `plugin/${id}.mobile.html` });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 删除手机版页面
app.post('/api/plugin/mobile/delete', async (req, res) => {
  try {
    const id = String(req.body && req.body.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!id) return res.status(400).json({ error: '缺少插件 ID' });
    const file = path.join(__dirname, 'plugin', `${id}.mobile.html`);
    if (fs.existsSync(file)) await fs.remove(file);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 📢 取公告：远端优先（3 分钟缓存），失败回退本地
app.get('/api/announcement', async (req, res) => {
  try {
    const force = req.query && req.query.force === '1';
    const r = await getAnnouncement(force);
    res.json({
      success: true,
      source: r.source,
      checkedAt: r.at,
      announcement: r.data || emptyAnnouncement()
    });
  } catch (e) {
    res.status(500).json({ error: e.message, announcement: emptyAnnouncement() });
  }
});

// 📢 本机发布公告（改本地文件，随后由推送页发出去）
// ================= 🌳 科技树 =================
// ================= 🚪 规则怪谈工坊 =================
// 数据：library/规则怪谈/stories.json（跟作者走，不进仓库）
const RH_DIR = path.join(LIBRARY_DIR, '规则怪谈');
const RH_FILE = path.join(RH_DIR, 'stories.json');

app.get('/api/rules-horror', async (req, res) => {
  try {
    await fs.ensureDir(RH_DIR);
    if (!fs.existsSync(RH_FILE)) return res.json({ success: true, current: '', stories: [] });
    const doc = await fs.readJson(RH_FILE).catch(() => null);
    if (!doc || !Array.isArray(doc.stories)) return res.json({ success: true, current: '', stories: [] });
    const curId = String(doc.current || '');
    const valid = doc.stories.some((s) => s && s.id === curId);
    res.json({ success: true, current: valid ? curId : '', stories: doc.stories });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/rules-horror', async (req, res) => {
  try {
    const body = req.body || {};
    if (!Array.isArray(body.stories)) return res.status(400).json({ success: false, error: '数据格式不对' });
    await fs.ensureDir(RH_DIR);
    await fs.writeJson(RH_FILE, { current: String(body.current || ''), stories: body.stories.slice(0, 200) }, { spaces: 2 });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ================= 🔍 推理设局台 =================
// 数据：library/推理辅助.json（跟着作者走，不进仓库）
const DEDUCTION_DIR = path.join(LIBRARY_DIR, '推理辅助');
const DEDUCTION_FILE = path.join(DEDUCTION_DIR, 'cases.json');

app.get('/api/deduction', async (req, res) => {
  try {
    await fs.ensureDir(DEDUCTION_DIR);
    if (!fs.existsSync(DEDUCTION_FILE)) {
      return res.json({ success: true, current: '', cases: [] });
    }
    const doc = await fs.readJson(DEDUCTION_FILE).catch(() => null);
    if (!doc || !Array.isArray(doc.cases)) return res.json({ success: true, current: '', cases: [] });
    // 🈳 current 为空就保持空：让客户端显示「未选择案件」，别偷偷选上第一个
    const curId = String(doc.current || '');
    const valid = doc.cases.some((c) => c && c.id === curId);
    res.json({ success: true, current: valid ? curId : '', cases: doc.cases });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/deduction', async (req, res) => {
  try {
    const body = req.body || {};
    if (!Array.isArray(body.cases)) return res.status(400).json({ success: false, error: '数据格式不对' });
    await fs.ensureDir(DEDUCTION_DIR);
    await fs.writeJson(DEDUCTION_FILE, {
      current: String(body.current || ''),
      cases: body.cases.slice(0, 200)
    }, { spaces: 2 });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ================= 🏛️ 城国设计台（国家 / 城市） =================
// 数据：library/地理设计/geo.json（跟着作者走，不进仓库）
const GEO_DIR = path.join(LIBRARY_DIR, '地理设计');
const GEO_FILE = path.join(GEO_DIR, 'geo.json');

app.get('/api/geo', async (req, res) => {
  try {
    await fs.ensureDir(GEO_DIR);
    if (!fs.existsSync(GEO_FILE)) return res.json({ success: true, currentNation: '', currentCity: '', nations: [], cities: [] });
    const doc = await fs.readJson(GEO_FILE).catch(() => null);
    if (!doc || typeof doc !== 'object') return res.json({ success: true, currentNation: '', currentCity: '', nations: [], cities: [] });
    res.json({
      success: true,
      currentNation: String(doc.currentNation || ''),
      currentCity: String(doc.currentCity || ''),
      nations: Array.isArray(doc.nations) ? doc.nations : [],
      cities: Array.isArray(doc.cities) ? doc.cities : []
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/geo', async (req, res) => {
  try {
    const body = req.body || {};
    if (!Array.isArray(body.nations) || !Array.isArray(body.cities)) {
      return res.status(400).json({ success: false, error: '数据格式不对（需要 nations 和 cities 两个列表）' });
    }
    await fs.ensureDir(GEO_DIR);
    await fs.writeJson(GEO_FILE, {
      currentNation: String(body.currentNation || ''),
      currentCity: String(body.currentCity || ''),
      nations: body.nations.slice(0, 300),
      cities: body.cities.slice(0, 600)
    }, { spaces: 2 });
    // 保存后顺手同步成「世界观写作」里的文档；同步失败不影响保存本身
    let synced = null;
    try { synced = await geoSyncDocs(); } catch (e) { synced = { error: e.message }; }
    res.json({ success: true, synced });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ---------- 📤 同步：把设计台里的国家 / 城市写成「世界观写作」里的文档 ----------
// 产物（以国家「帝国」为例；每座城一个小目录；按 地图 › 域 › 区 分层，空层自动省略）：
//   website/docs/帝国/国家名片.md
//   website/docs/帝国/地图/地图总览.md
//   website/docs/帝国/地图/西隆域/因特莱斯区/茵特莱斯城/概况.md、街区.md、关键地点.md
//   website/docs/帝国/地图/西隆域/赛肯斯区/赛肯斯城/概况.md
//   website/docs/帝国/法律/            （占位大目录，等你自己往里放文章）
// 规则：单向同步（设计台 → 文档）。保存设计台时自动刷新；在写作里手改的内容，下次同步会被覆盖。
// 只删「本插件上次生成、这次不再需要」的文件（记录在 library/地理设计/geoSync.json），绝不动用户自己的文档。
const GEO_SYNC_FILE = path.join(GEO_DIR, 'geoSync.json');
const GEO_LEGACY_REL = '世界观/城国志';          // 旧版同步位置：迁走后顺手清掉
const GEO_PLACEHOLDER_DIRS = ['法律'];           // 国家下面先建好的空「大目录」
const GEO_RESERVED = ['世界观', 'novel', 'components', 'public', 'assets', '.vitepress', 'index'];
const GEO_NOTE = '> 📌 本文由后台「城国设计台」自动生成。要改内容请回设计台里改，直接在写作里改的部分会在下次同步时被覆盖。';
const GEO_RADAR_NATION = ['军事', '经济', '宗教', '魔法', '民心', '外交'];
const GEO_RADAR_CITY = ['治安', '商贸', '防御', '魔法', '交通', '繁华'];

function geoHas(v) { return String(v == null ? '' : v).trim() !== ''; }
function geoPlain(v) { return String(v == null ? '' : v).replace(/\r\n?/g, ' ').replace(/\s+/g, ' ').trim(); }
function geoTxt(v) {
  return String(v == null ? '' : v).replace(/\r\n?/g, '\n')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\{\{/g, '&#123;&#123;').replace(/\n/g, '<br>');
}
function geoCell(v) { return geoTxt(v).replace(/\|/g, '\\|'); }
function geoFileName(name, fallback) {
  const s = geoPlain(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/^[.\s]+|[.\s]+$/g, '');
  return (s || fallback).slice(0, 40);
}
function geoNum(v) { const n = Number(v); return isFinite(n) ? Math.max(0, Math.min(10, Math.round(n))) : 0; }
function geoRadarLine(label, v) { return '- **' + label + '**　' + '█'.repeat(geoNum(v)) + '░'.repeat(10 - geoNum(v)) + ' ' + geoNum(v); }
// 生成文档之间的互链：相对路径用尖括号包住，名字里带空格 / 括号也不会断
function geoMdLink(label, rel) { return '[' + String(label).replace(/[\[\]]/g, '') + '](<' + String(rel).replace(/%/g, '%25').replace(/</g, '%3C').replace(/>/g, '%3E').replace(/\s/g, '%20') + '>)'; }
function geoCityName(c) { return geoPlain(c.name) || '未命名城市'; }
function geoCityDistricts(c) { return Array.isArray(c.districts) ? c.districts.filter((d) => d && (geoHas(d.name) || geoHas(d.note))) : []; }
function geoCitySpots(c) { return Array.isArray(c.spots) ? c.spots.filter((s) => s && (geoHas(s.name) || geoHas(s.note))) : []; }

function geoNationMd(n, entries) {
  const name = geoPlain(n.name) || '未命名国家';
  const L = ['# ' + (geoHas(n.icon) ? geoPlain(n.icon) + ' ' : '') + name, '', GEO_NOTE, ''];
  if (geoHas(n.logline)) L.push('**一句话定位**：' + geoTxt(n.logline), '');
  const rows = [];
  const push = (k, v) => { if (geoHas(v)) rows.push('| ' + k + ' | ' + geoCell(v) + ' |'); };
  push('政体', n.gov); push('首都', n.capital); push('人口', n.pop); push('主要种族', n.races); push('主体信仰', n.religion);
  if (rows.length) L.push('## 国家名片', '', '| 项目 | 内容 |', '| --- | --- |', ...rows, '');
  const radar = n.radar || {};
  const lines = GEO_RADAR_NATION.filter((k) => geoHas(radar[k])).map((k) => geoRadarLine(k, radar[k]));
  if (lines.length) L.push('## 实力六维（0–10）', '', ...lines, '');
  if (geoHas(n.tension)) L.push('## 最大的隐患 / 内部矛盾', '', geoTxt(n.tension), '');
  if (geoHas(n.resources)) L.push('## 资源与产业', '', geoTxt(n.resources), '');
  if (geoHas(n.army)) L.push('## 军力', '', geoTxt(n.army), '');
  if (geoHas(n.history)) L.push('## 历史沿革', '', geoTxt(n.history), '');
  if (geoHas(n.free)) L.push('## 自由描述', '', geoTxt(n.free), '');
  const rels = Array.isArray(n.relations) ? n.relations.filter((r) => r && (geoHas(r.to) || geoHas(r.kind) || geoHas(r.note))) : [];
  if (rels.length) {
    L.push('## 外交关系', '', '| 对象 | 关系 | 说明 |', '| --- | --- | --- |');
    rels.forEach((r) => L.push('| ' + geoCell(r.to || '—') + ' | ' + geoCell(r.kind || '—') + ' | ' + geoCell(r.note || '') + ' |'));
    L.push('');
  }
  if (entries.length) {
    L.push('## 名下城市', '', '> 每座城市在 `地图/<域>/<区>/<城名>/` 里各有一个小目录：概况、街区、关键地点。没有填域或区的城市会直接放在上一层。', '');
    entries.forEach(({ c, rel }) => {
      const bits = [geoPlain(c.kind), geoPlain(c.pop)].filter(geoHas);
      L.push('- ' + geoMdLink(geoCityName(c), './' + rel + '/概况') + (bits.length ? '（' + bits.join(' · ') + '）' : '') + (geoHas(c.position) ? '：' + geoTxt(c.position) : ''));
    });
    L.push('');
  }
  return L.join('\n');
}

function geoMapMd(n, entries) {
  const name = geoPlain(n.name) || '未命名国家';
  const L = ['# 🗺️ ' + name + ' · 地图总览', '', GEO_NOTE, ''];
  if (!entries.length) { L.push('（' + name + '名下还没有写城市。）', ''); return L.join('\n'); }
  // 按 域 › 区 分组，顺序跟着设计台里城市的先后走
  const groups = [];
  entries.forEach((e) => {
    const r = geoPlain(e.c.region), a = geoPlain(e.c.area);
    let g = groups.find((x) => x.r === r);
    if (!g) { g = { r, areas: [] }; groups.push(g); }
    let ar = g.areas.find((x) => x.a === a);
    if (!ar) { ar = { a, list: [] }; g.areas.push(ar); }
    ar.list.push(e);
  });
  groups.forEach((g) => {
    L.push('## ' + (g.r || '未划入域'), '');
    g.areas.forEach((ar) => {
      if (ar.a) L.push('### ' + ar.a, '');
      ar.list.forEach(({ c, rel }) => {
        const bits = [geoPlain(c.kind), geoPlain(c.pop)].filter(geoHas);
        // 总览自己就在「地图」目录里，链接要相对它写，去掉开头的 地图/
        L.push('- ' + geoMdLink(geoCityName(c), './' + rel.replace(/^地图\//, '') + '/概况') + (bits.length ? '（' + bits.join(' · ') + '）' : '') + (geoHas(c.position) ? '：' + geoTxt(c.position) : ''));
      });
      L.push('');
    });
  });
  L.push('---', '', '共 ' + entries.length + ' 座城市。每座城市一个小目录，里面有「概况」「街区」「关键地点」。', '');
  return L.join('\n');
}

function geoCityMd(c, nationName) {
  const name = geoCityName(c);
  const L = ['# 🏙️ ' + name, '', GEO_NOTE, ''];
  const meta = [];
  const push = (k, v) => { if (geoHas(v)) meta.push('- **' + k + '**：' + geoTxt(v)); };
  push('归属国家', geoHas(c.nationId) ? (nationName || '（归属的国家已不在名单里）') : '不属于任何国家（独立城邦 / 自由市）');
  push('所在域', c.region); push('所在区', c.area);
  push('城市类型', c.kind); push('地形', c.terrain); push('人口', c.pop); push('城墙', c.wall);
  if (geoHas(c.gates) && Number(c.gates) > 0) meta.push('- **城门数**：' + geoTxt(c.gates) + ' 座');
  push('位置与交通', c.position);
  if (meta.length) L.push(...meta, '');
  if (geoHas(c.impression)) L.push('## 第一印象（气味、声音、第一眼）', '', geoTxt(c.impression), '');
  if (geoHas(c.tension)) L.push('## 一句话核心矛盾', '', geoTxt(c.tension), '');
  if (geoHas(c.free)) L.push('## 自由描述', '', geoTxt(c.free), '');
  const hz = Array.isArray(c.hazards) ? c.hazards.map(geoPlain).filter(geoHas) : [];
  if (hz.length) L.push('## 危险', '', hz.map((h) => '「' + h + '」').join('　'), '');
  const radar = c.radar || {};
  const lines = GEO_RADAR_CITY.filter((k) => geoHas(radar[k])).map((k) => geoRadarLine(k, radar[k]));
  if (lines.length) L.push('## 城市底子（0–10）', '', ...lines, '');
  const sub = [];
  if (geoCityDistricts(c).length) sub.push(geoMdLink('街区', './街区'));
  if (geoCitySpots(c).length) sub.push(geoMdLink('关键地点', './关键地点'));
  if (sub.length) L.push('---', '', '另见：' + sub.join(' · '), '');
  return L.join('\n');
}

function geoCityDistrictsMd(c) {
  const name = geoCityName(c);
  const L = ['# 🏘️ ' + name + ' · 街区', '', GEO_NOTE, '', '> 所属城市：' + geoMdLink(name + ' · 概况', './概况'), '', '| 街区 | 说明 |', '| --- | --- |'];
  geoCityDistricts(c).forEach((d) => L.push('| ' + geoCell(d.name || '—') + ' | ' + geoCell(d.note || '') + ' |'));
  L.push('');
  return L.join('\n');
}

function geoCitySpotsMd(c) {
  const name = geoCityName(c);
  const L = ['# 📍 ' + name + ' · 关键地点', '', GEO_NOTE, '', '> 所属城市：' + geoMdLink(name + ' · 概况', './概况'), '', '| 地点 | 类型 | 说明 |', '| --- | --- | --- |'];
  geoCitySpots(c).forEach((s) => L.push('| ' + geoCell(s.name || '—') + ' | ' + geoCell(s.kind || '—') + ' | ' + geoCell(s.note || '') + ' |'));
  L.push('');
  return L.join('\n');
}

function geoPushCity(desired, dir, c, nationName, hasDistricts, hasSpots) {
  desired.set(dir + '/概况.md', geoCityMd(c, nationName));
  if (hasDistricts) desired.set(dir + '/街区.md', geoCityDistrictsMd(c));
  if (hasSpots) desired.set(dir + '/关键地点.md', geoCitySpotsMd(c));
}

async function geoSyncDocs() {
  await fs.ensureDir(GEO_DIR);
  let doc = { nations: [], cities: [] };
  if (fs.existsSync(GEO_FILE)) {
    try { const j = await fs.readJson(GEO_FILE); if (j && typeof j === 'object') doc = j; } catch (e) { /* 读不到就按空数据同步 */ }
  }
  const nations = (Array.isArray(doc.nations) ? doc.nations : []).filter((n) => n && typeof n === 'object');
  const cities = (Array.isArray(doc.cities) ? doc.cities : []).filter((c) => c && typeof c === 'object');

  const desired = new Map();   // relPath(相对 docs，正斜杠) -> 内容
  const usedNation = new Set();

  // 每个国家 = docs 下的一个大目录，名字就用国家名（避开系统目录）
  const nationFolders = new Map();
  nations.forEach((n, idx) => {
    let base = geoFileName(n.name, '未命名国家-' + (idx + 1));
    if (GEO_RESERVED.includes(base)) base += '-国';
    let fn = base, k = 2;
    while (usedNation.has(fn)) fn = base + '-' + (k++);
    usedNation.add(fn);
    nationFolders.set(n.id, fn);
  });

  // 把一组城市放进 baseDir/地图/[域]/[区]/<城名>/；域或区没填就跳过那一层
  const placeCities = (baseDir, list, nationName) => {
    const entries = [];
    const used = new Map();     // 某一层目录已占用的名字（防止重名打架）
    const assigned = new Map(); // 同一个父目录下，同名的「域」「区」必须复用同一个文件夹
    const claim = (parentDir, base) => {
      const key = parentDir + '\u0000' + base;
      if (assigned.has(key)) return assigned.get(key);
      if (!used.has(parentDir)) used.set(parentDir, new Set());
      const set = used.get(parentDir);
      let fn = base, k = 2;
      while (set.has(fn)) fn = base + '-' + (k++);
      set.add(fn);
      assigned.set(key, fn);
      return fn;
    };
    list.forEach(({ c, idx }) => {
      const segs = ['地图'];
      let parent = baseDir + '/地图';
      const region = geoPlain(c.region);
      const area = geoPlain(c.area);
      if (region) {
        let rf = geoFileName(region, '未命名域');
        if (rf === '地图总览') rf += '-域';
        rf = claim(parent, rf); parent += '/' + rf; segs.push(rf);
      }
      if (area) {
        let af = geoFileName(area, '未命名区');
        if (af === '地图总览') af += '-区';
        af = claim(parent, af); parent += '/' + af; segs.push(af);
      }
      let base = geoFileName(c.name, '未命名城市-' + (idx + 1));
      if (base === '地图总览') base += '-城';
      const fn = claim(parent, base);
      segs.push(fn);
      entries.push({ c, folder: fn, rel: segs.join('/'), hasDistricts: geoCityDistricts(c).length > 0, hasSpots: geoCitySpots(c).length > 0 });
    });
    entries.forEach(({ c, rel, hasDistricts, hasSpots }) => geoPushCity(desired, baseDir + '/' + rel, c, nationName, hasDistricts, hasSpots));
    return entries;
  };

  nations.forEach((n) => {
    const nf = nationFolders.get(n.id);
    const nationName = geoPlain(n.name) || '未命名国家';
    const list = [];
    cities.forEach((c, idx) => { if (c.nationId === n.id) list.push({ c, idx }); });
    const entries = placeCities(nf, list, nationName);
    desired.set(nf + '/国家名片.md', geoNationMd(n, entries));
    desired.set(nf + '/地图/地图总览.md', geoMapMd(n, entries));
  });

  // 不属于任何国家的城市 → 无所属-独立城邦/地图/[域]/[区]/<城名>/
  const orphans = [];
  cities.forEach((c, idx) => { if (!nationFolders.has(c.nationId)) orphans.push({ c, idx }); });
  if (orphans.length) {
    let root = '无所属-独立城邦';
    if (usedNation.has(root)) root = '无所属-独立城邦-2';
    usedNation.add(root);
    const entries = placeCities(root, orphans, '');
    desired.set(root + '/地图/地图总览.md', geoMapMd({ name: '无所属（独立城邦 / 自由市）' }, entries));
  }

  // 读旧清单（上一次同步生成过哪些文件）
  let oldFiles = [];
  try {
    if (fs.existsSync(GEO_SYNC_FILE)) {
      const m = await fs.readJson(GEO_SYNC_FILE);
      if (m && Array.isArray(m.files)) oldFiles = m.files;
    }
  } catch (e) { oldFiles = []; }

  const docsRoot = path.resolve(DOCS_DIR) + path.sep;
  const legacyStop = path.resolve(DOCS_DIR, '世界观');
  const legacyRoot = path.resolve(DOCS_DIR, GEO_LEGACY_REL) + path.sep;
  const forbidden = ['components', 'public', 'assets', '.vitepress', 'novel', 'index.md'];
  const pruneEmptyParents = async (fromDir, stopAt) => {
    let d = path.resolve(fromDir);
    while (d.startsWith(stopAt) && d !== stopAt) {
      try {
        if (!fs.existsSync(d)) { d = path.dirname(d); continue; }
        if ((await fs.readdir(d)).length > 0) break;
        await fs.rmdir(d);
      } catch (e) { break; }
      d = path.dirname(d);
    }
  };

  // 删除：只删清单里记过的、这次不再需要的 .md；其余（手写文章、.gitkeep）一律不动
  const removed = [];
  for (const rel of oldFiles) {
    if (typeof rel !== 'string' || desired.has(rel)) continue;
    if (!/\.md$/i.test(rel) || rel.includes('..') || rel.startsWith('/')) continue;
    const parts = rel.split('/');
    if (parts.length < 2 || forbidden.includes(parts[0])) continue;
    const abs = path.resolve(DOCS_DIR, rel);
    if (!abs.startsWith(docsRoot)) continue;
    const isLegacy = abs.startsWith(legacyRoot);
    try { if (fs.existsSync(abs)) { await fs.remove(abs); removed.push(rel); } } catch (e) { /* ignore */ }
    // 顺手清掉因此空掉的文件夹（新版只清到 docs 下第一层；旧版把 城国志 整棵清掉）
    await pruneEmptyParents(path.dirname(abs), isLegacy ? legacyStop : docsRoot);
  }

  // 旧清单里的国家目录这次不再需要（改名/删除/合并），清掉当初放的占位 .gitkeep 与空目录；
  // 里面若有手写文章则保留（目录非空就不删）
  let oldDirs = [];
  try {
    if (fs.existsSync(GEO_SYNC_FILE)) { const m = await fs.readJson(GEO_SYNC_FILE); if (m && Array.isArray(m.dirs)) oldDirs = m.dirs; }
  } catch (e) { oldDirs = []; }
  const newDirs = new Set([...desired.keys()].map((f) => f.split('/')[0]));
  const cleanEmptyTree = async (dir) => {
    if (!fs.existsSync(dir)) return;
    let st; try { st = await fs.stat(dir); } catch (e) { return; }
    if (!st.isDirectory()) return;
    for (const name of await fs.readdir(dir)) {
      const sub = path.join(dir, name);
      let sst; try { sst = await fs.stat(sub); } catch (e) { continue; }
      if (sst.isDirectory()) await cleanEmptyTree(sub);
    }
    try { if ((await fs.readdir(dir)).length === 0) await fs.rmdir(dir); } catch (e) { /* ignore */ }
  };
  for (const d of oldDirs) {
    if (typeof d !== 'string' || newDirs.has(d) || d.includes('..') || d.includes('/') || d.includes('\\')) continue;
    const absDir = path.resolve(DOCS_DIR, d);
    if (!absDir.startsWith(docsRoot)) continue;
    for (const sub of GEO_PLACEHOLDER_DIRS) { try { await fs.remove(path.join(absDir, sub, '.gitkeep')); } catch (e) { /* ignore */ } }
    await cleanEmptyTree(absDir);
  }

  // 写新文件
  for (const [rel, content] of desired) {
    const abs = path.join(DOCS_DIR, rel);
    await fs.ensureDir(path.dirname(abs));
    await fs.writeFile(abs, content.endsWith('\n') ? content : content + '\n', 'utf-8');
  }

  // 给每个国家先建好空的「大目录」（如 法律）；放个 .gitkeep 让空目录也能留下
  for (const n of nations) {
    const nf = nationFolders.get(n.id);
    for (const sub of GEO_PLACEHOLDER_DIRS) {
      const d = path.join(DOCS_DIR, nf, sub);
      try {
        await fs.ensureDir(d);
        if ((await fs.readdir(d)).length === 0) await fs.writeFile(path.join(d, '.gitkeep'), '', 'utf-8');
      } catch (e) { /* ignore */ }
    }
  }

  const files = [...desired.keys()];
  const at = new Date().toISOString();
  const dirs = [...new Set(files.map((f) => f.split('/')[0]))];
  await fs.writeJson(GEO_SYNC_FILE, { at, dir: dirs.join('、'), dirs, files }, { spaces: 2 });
  return { count: files.length, files, removed: removed.length, dir: dirs.join('、'), dirs, at };
}

app.post('/api/geo/sync', async (req, res) => {
  try {
    const r = await geoSyncDocs();
    res.json({ success: true, ...r });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ================= 🌳 科技树（多世界） =================
// 目录结构：
//   library/科技树/worlds.json        ← 世界清单（名字 + 关联书籍）
//   library/科技树/<世界>/进度.json    ← 这个世界里点了哪些科技
//   library/科技树/<世界>/数据.json    ← 这个世界选的路线 / 自定义时代
const TECH_DIR = path.join(LIBRARY_DIR, '科技树');
const TECH_WORLDS_FILE = path.join(TECH_DIR, 'worlds.json');
const DEFAULT_WORLD_ID = 'default';

function techWorldDir(worldId) {
  const id = String(worldId || DEFAULT_WORLD_ID).replace(/[\\/:*?"<>|.]/g, '-');
  return path.join(TECH_DIR, id);
}

async function loadTechWorlds() {
  await fs.ensureDir(TECH_DIR);
  let doc = null;
  if (fs.existsSync(TECH_WORLDS_FILE)) {
    try { doc = await fs.readJson(TECH_WORLDS_FILE); } catch (e) { doc = null; }
  }
  if (!doc || !Array.isArray(doc.worlds) || !doc.worlds.length) {
    doc = {
      worlds: [{ id: DEFAULT_WORLD_ID, name: '默认世界', books: [], createdAt: new Date().toISOString() }],
      current: DEFAULT_WORLD_ID
    };
    await fs.writeJson(TECH_WORLDS_FILE, doc, { spaces: 2 });
  }
  return doc;
}

async function saveTechWorlds(doc) {
  await fs.ensureDir(TECH_DIR);
  await fs.writeJson(TECH_WORLDS_FILE, doc, { spaces: 2 });
}

// 旧版单文件 → 迁移到「默认世界」
async function migrateTechLegacy() {
  const oldProgress = path.join(TECH_DIR, '进度.json');
  const oldData = path.join(TECH_DIR, '数据.json');
  const dir = techWorldDir(DEFAULT_WORLD_ID);
  if (fs.existsSync(oldProgress) || fs.existsSync(oldData)) {
    await fs.ensureDir(dir);
    if (fs.existsSync(oldProgress) && !fs.existsSync(path.join(dir, '进度.json'))) {
      await fs.move(oldProgress, path.join(dir, '进度.json'), { overwrite: true });
      console.log('[tech] 旧进度已迁移到「默认世界」');
    }
    if (fs.existsSync(oldData) && !fs.existsSync(path.join(dir, '数据.json'))) {
      await fs.move(oldData, path.join(dir, '数据.json'), { overwrite: true });
      console.log('[tech] 旧数据已迁移到「默认世界」');
    }
  }
}

// 世界列表
app.get('/api/tech/worlds', async (req, res) => {
  try {
    await migrateTechLegacy();
    const doc = await loadTechWorlds();
    res.json({ success: true, worlds: doc.worlds, current: doc.current || doc.worlds[0].id });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message, worlds: [], current: '' });
  }
});

// 新建 / 改名 / 关联书籍 / 删除 / 设为当前
app.post('/api/tech/worlds', async (req, res) => {
  try {
    await migrateTechLegacy();
    const doc = await loadTechWorlds();
    const body = req.body || {};
    const action = String(body.action || 'create');

    if (action === 'create') {
      const name = String(body.name || '').trim() || '未命名世界';
      const id = 'w_' + Date.now().toString(36);
      doc.worlds.push({
        id, name,
        books: Array.isArray(body.books) ? body.books.map(String) : [],
        createdAt: new Date().toISOString()
      });
      doc.current = id;
      await fs.ensureDir(techWorldDir(id));
      await saveTechWorlds(doc);
      return res.json({ success: true, worlds: doc.worlds, current: doc.current });
    }

    if (action === 'update') {
      const w = doc.worlds.find((x) => x.id === body.id);
      if (!w) return res.status(404).json({ success: false, error: '世界不存在' });
      if (body.name !== undefined) w.name = String(body.name).trim() || w.name;
      if (Array.isArray(body.books)) w.books = body.books.map(String);
      await saveTechWorlds(doc);
      return res.json({ success: true, worlds: doc.worlds, current: doc.current });
    }

    if (action === 'delete') {
      const id = String(body.id || '');
      if (id === DEFAULT_WORLD_ID) return res.status(400).json({ success: false, error: '默认世界不能删' });
      const before = doc.worlds.length;
      doc.worlds = doc.worlds.filter((x) => x.id !== id);
      if (doc.worlds.length === before) return res.status(404).json({ success: false, error: '世界不存在' });
      const dir = techWorldDir(id);
      if (fs.existsSync(dir)) await fs.remove(dir);
      if (doc.current === id) doc.current = doc.worlds[0].id;
      await saveTechWorlds(doc);
      return res.json({ success: true, worlds: doc.worlds, current: doc.current });
    }

    if (action === 'current') {
      const id = String(body.id || '');
      if (!doc.worlds.some((x) => x.id === id)) return res.status(404).json({ success: false, error: '世界不存在' });
      doc.current = id;
      await saveTechWorlds(doc);
      return res.json({ success: true, worlds: doc.worlds, current: doc.current });
    }

    res.status(400).json({ success: false, error: '未知操作' });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 读取世界 id（?world= 或当前世界）
async function resolveTechWorld(req) {
  const doc = await loadTechWorlds();
  const q = String((req.query && req.query.world) || '') || String((req.body && req.body.world) || '');
  const id = q || doc.current || doc.worlds[0].id;
  return { doc, id, dir: techWorldDir(id) };
}

app.get('/api/tech/progress', async (req, res) => {
  try {
    await migrateTechLegacy();
    const { id, dir } = await resolveTechWorld(req);
    const file = path.join(dir, '进度.json');
    let progress = {};
    if (fs.existsSync(file)) {
      const d = await fs.readJson(file);
      progress = (d && d.progress) || {};
    }
    res.json({ success: true, world: id, progress });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message, progress: {} });
  }
});

app.post('/api/tech/progress', async (req, res) => {
  try {
    await migrateTechLegacy();
    const { id, dir } = await resolveTechWorld(req);
    const progress = (req.body && req.body.progress) || {};
    if (typeof progress !== 'object') return res.status(400).json({ success: false, error: '参数不合法' });
    await fs.ensureDir(dir);
    await fs.writeJson(path.join(dir, '进度.json'), { progress, updatedAt: new Date().toISOString() }, { spaces: 2 });
    res.json({ success: true, world: id });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 自定义时代 / 当前路线
app.get('/api/tech/data', async (req, res) => {
  try {
    await migrateTechLegacy();
    const { id, dir } = await resolveTechWorld(req);
    const file = path.join(dir, '数据.json');
    let d = {};
    if (fs.existsSync(file)) d = await fs.readJson(file);
    res.json({ success: true, world: id, custom: d.custom || {}, routeId: d.routeId || '', routeIds: d.routeIds || [] });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message, custom: {}, routeId: '' });
  }
});

app.post('/api/tech/data', async (req, res) => {
  try {
    await migrateTechLegacy();
    const { id, dir } = await resolveTechWorld(req);
    const body = req.body || {};
    const custom = body.custom || {};
    const routeId = String(body.routeId || '');
    const routeIds = Array.isArray(body.routeIds) ? body.routeIds.map(String) : [];
    await fs.ensureDir(dir);
    await fs.writeJson(path.join(dir, '数据.json'), { custom, routeId, routeIds, updatedAt: new Date().toISOString() }, { spaces: 2 });
    res.json({ success: true, world: id });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 科技的目录（前台页面用：显示进度/当前路线）
app.get('/api/tech/catalog', async (req, res) => {
  try {
    const dataFile = path.join(__dirname, 'plugin', 'tech-data.js');
    if (!fs.existsSync(dataFile)) return res.status(404).json({ success: false, error: '缺少 tech-data.js' });
    const code = fs.readFileSync(dataFile, 'utf-8');
    const sandbox = { window: {} };
    // 只执行数据文件（不联网、不碰文件），拿它的 window.TECH_ROUTES
    new Function('window', code)(sandbox.window);
    const routes = (sandbox.window.TECH_ROUTES || []).map((r) => ({
      id: r.id,
      name: r.name,
      theme: r.theme,
      themeName: r.themeName,
      themeIcon: r.themeIcon,
      variant: r.variant,
      traveler: !!r.traveler,
      eras: (r.eras || []).map((e) => ({
        id: e.id, name: e.name, icon: e.icon, year: e.year, politics: e.politics,
        nodes: (e.nodes || []).map((n) => ({ id: n.id, name: n.name, icon: n.icon }))
      }))
    }));
    res.json({ success: true, warning: sandbox.window.TECH_WARNING || '', routes });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 把科技树写成前台站点页面（VitePress 直接渲染 md）
app.post('/api/tech/export', async (req, res) => {
  try {
    const name = String((req.body && req.body.name) || '科技树').slice(0, 60);
    const markdown = String((req.body && req.body.markdown) || '');
    if (!markdown.trim()) return res.status(400).json({ success: false, error: '内容是空的' });

    // 统一放进 docs/科技树/ 目录：VitePress 侧边栏按目录自动收录
    const safe = name.replace(/[\\/:*?"<>|]/g, '-').replace(/\.\./g, '');
    const shortName = safe.replace(/^科技树-/, '') || safe;
    const fileName = shortName + '.md';
    const dir = path.join(DOCS_DIR, '科技树');
    await fs.ensureDir(dir);
    const full = path.join(dir, fileName);

    const header = `---\ntitle: ${shortName}\n---\n\n`;
    await fs.writeFile(full, header + markdown, 'utf-8');

    res.json({ success: true, path: 'website/docs/科技树/' + fileName, file: fileName });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/announcement/default', (req, res) => {
  res.json(emptyAnnouncement());
});

app.post('/api/announcement', async (req, res) => {
  try {
    if (!firewallConfig.localOnly && !isAuthed(req)) return res.status(401).json({ error: '请先登录' });
    const a = await publishAnnouncement({
      title: req.body && req.body.title,
      body: req.body && req.body.body,
      level: req.body && req.body.level
    });
    res.json({ success: true, announcement: a });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ================= 🔤 阅读字体 =================
// 💡 只提供 5 种常见中文字体：都不需要下载，用系统已装的字体名，前端靠 CSS 变量生效。
const READING_FONT_FILE = path.join(PUBLIC_DIR, 'reading-font.json');
const READING_FONTS = {
  default:  { label: '系统默认', css: '' },
  songti:   { label: '宋体', css: '"Source Han Serif SC", "Noto Serif SC", SimSun, "Songti SC", serif' },
  heiti:    { label: '黑体', css: '"PingFang SC", "Microsoft YaHei", "Hiragino Sans GB", sans-serif' },
  kaiti:    { label: '楷体', css: 'KaiTi, "Kaiti SC", STKaiti, "楷体", serif' },
  fangsong: { label: '仿宋', css: 'FangSong, "FangSong_GB2312", STFangsong, "仿宋", serif' }
};

app.get('/api/reading-font', async (req, res) => {
  let key = 'default';
  try {
    if (fs.existsSync(READING_FONT_FILE)) {
      const d = await fs.readJson(READING_FONT_FILE);
      if (d && d.key && READING_FONTS[d.key]) key = d.key;
    }
  } catch (e) { /* 忽略 */ }
  res.json({
    success: true,
    key,
    css: READING_FONTS[key].css,
    presets: Object.keys(READING_FONTS).map((k) => ({ key: k, label: READING_FONTS[k].label, css: READING_FONTS[k].css }))
  });
});

app.post('/api/reading-font', async (req, res) => {
  try {
    if (!firewallConfig.localOnly && !isAuthed(req)) return res.status(401).json({ error: '请先登录' });
    const key = String((req.body && req.body.key) || 'default');
    if (!READING_FONTS[key]) return res.status(400).json({ error: '不支持的字体' });
    await fs.writeJson(READING_FONT_FILE, { key }, { spaces: 2 });
    res.json({ success: true, key, css: READING_FONTS[key].css });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 💡 手机访问信息：局域网地址 + 前后台是否已对外开放
app.get('/api/firewall/lan-info', async (req, res) => {
  const info = collectLanInfo();
  let lanIps = info.lanIps;

  // 💡 网卡列表里找不到可用地址时，用 UDP 探测兜底
  if (!lanIps.length) {
    const probed = await probePrimaryIp();
    if (probed && !probed.startsWith('127.')) lanIps = [probed];
  }

  // 探测 5173 是否已绑定到 0.0.0.0（局域网可见）
  const frontPublic = await new Promise((resolve) => {
    try {
      require('child_process').exec('netstat -ano', { windowsHide: true }, (err, stdout) => {
        if (err) return resolve(false);
        const line = String(stdout).split('\n').find((l) => l.includes(':5173') && l.includes('LISTENING'));
        if (!line) return resolve(false);
        resolve(/0\.0\.0\.0:5173|\[::\]:5173/.test(line));
      });
    } catch (e) { resolve(false); }
  });

  const ip = lanIps[0] || '';
  const ip6 = (info.ipv6Global || [])[0] || '';

  // 有 IPv4 用 IPv4；只有 IPv6 就用 IPv6（地址要加方括号）
  const host = ip || (ip6 ? `[${ip6}]` : '');
  const usingV6 = !ip && !!ip6;

  let hint = '';
  if (!ip && !ip6) {
    hint = '没检测到可用的局域网地址。校园网常见原因：需要先登录认证、或者网线/Wi-Fi 没连上。';
  } else if (info.linkLocalOnly || ip.startsWith('169.254.')) {
    hint = '当前只有 169.254 开头的临时地址，说明这台电脑还没真正入网（校园网要先登录认证）。';
  } else if (usingV6) {
    hint = '当前只有 IPv6 地址。手机也必须连同一个 IPv6 网络才能访问（有些手机热点/移动网络不支持）。';
  }

  res.json({
    lanIps,
    ipv6Global: info.ipv6Global || [],
    interfaces: info.interfaces,
    usingV6,
    hint,
    backendUrl: host ? `http://${host}:3001` : '',
    frontUrl: host ? `http://${host}:5173` : '',
    backendPublic: !firewallConfig.localOnly,
    frontPublic,
    localOnly: firewallConfig.localOnly
  });
});

// 📱 一键开启 / 关闭手机访问（会重启前后台）
app.post('/api/firewall/lan', async (req, res) => {
  try {
    const enable = !!(req.body && req.body.enable);
    const pw = String((req.body && req.body.password) || '');

    if (enable) {
      // 🔐 对外开放必须先有密码，否则整个校园网都能进
      if (pw) {
        if (pw.length < 4) return res.status(400).json({ error: '远程访问码至少 4 位' });
        firewallConfig = { ...firewallConfig, remotePassHash: hashRemotePassword(pw) };
      } else if (!firewallConfig.remotePassHash) {
        return res.status(400).json({ error: '开启手机访问前必须先设置一个远程访问码', needPassword: true });
      }
    }

    firewallConfig = { ...firewallConfig, localOnly: !enable };
    await fs.writeJson(FIREWALL_CONFIG_FILE, firewallConfig, { spaces: 2 });

    // 先重启前台（让新的 host 生效），再重启后台（会断开当前连接）
    restartFrontendDev();

    if (!enable) {
      // 关闭对外访问：清空所有登录状态
      AUTH_SESSIONS.clear();
    }

    res.json({ success: true, enable, restarting: true });

    setTimeout(() => scheduleSelfRestart(1200, '切换手机访问'), 600);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 重启前台 dev server（VitePress）：只杀监听 5173 的那个进程
function restartFrontendDev() {
  const { exec, spawn } = require('child_process');
  exec('netstat -ano', { windowsHide: true }, (err, stdout) => {
    if (err) return;
    const pids = new Set();
    for (const line of String(stdout).split('\n')) {
      if (!line.includes(':5173') || !line.includes('LISTENING')) continue;
      const parts = line.trim().split(/\s+/);
      const pid = parts[parts.length - 1];
      if (pid && pid !== '0') pids.add(pid);
    }
    const kill = () => {
      // 💡 用 wscript 隐藏启动，避免弹出 cmd 黑框
      const vbs = path.join(__dirname, '__start_front.vbs');
      const lines = [
        'Set ws = CreateObject("WScript.Shell")',
        'ws.CurrentDirectory = "' + __dirname.replace(/"/g, '""') + '"',
        'ws.Run "cmd /c npm run dev >> dev_log.txt 2>&1", 0, False'
      ];
      fs.writeFileSync(vbs, '\ufeff' + lines.join('\r\n') + '\r\n', 'utf16le');
      const child = spawn('wscript.exe', ['//nologo', vbs], {
        cwd: __dirname,
        windowsHide: true,
        detached: true,
        stdio: 'ignore'
      });
      child.unref();
      console.log('[lan] 已重启前台 dev server（隐藏窗口）');
    };
    if (!pids.size) return kill();
    let left = pids.size;
    pids.forEach((pid) => {
      exec(`taskkill /F /PID ${pid}`, { windowsHide: true }, () => {
        left--;
        if (left <= 0) setTimeout(kill, 1200);
      });
    });
  });
}

// 保存开关
app.post('/api/firewall/config', async (req, res) => {
  try {
    const body = req.body || {};
    // 💡 保留已有字段（remotePassHash 等），否则保存开关会把访问码清掉
    // 💡 只更新「这次真的传了」的字段：
    //    以前保存访客码时只传 {guestCode}，会把 localOnly 变成 false —— 等于悄悄开了局域网访问
    const next = { ...firewallConfig };
    if (body.localOnly !== undefined) next.localOnly = !!body.localOnly;
    if (body.strictCors !== undefined) next.strictCors = body.strictCors !== false;
    if (body.logRequests !== undefined) next.logRequests = body.logRequests !== false;
    // 👀 访客只读码：显式传了才改（空字符串 = 关闭访客访问）
    if (body.guestCode !== undefined) next.guestCode = String(body.guestCode || '').trim();
    firewallConfig = next;
    await fs.writeJson(FIREWALL_CONFIG_FILE, next, { spaces: 2 });
    res.json({ success: true, needRestart: true, config: next });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 访问记录
app.get('/api/firewall/logs', (req, res) => {
  res.json({ logs: accessLog.slice().reverse(), count: accessLog.length });
});

app.post('/api/firewall/logs/clear', (req, res) => {
  accessLog.length = 0;
  res.json({ success: true });
});

// 1. 获取导航数据
// 💡 默认导航（含作用范围 scope）：
//    both=共用 / site=前台专用 / admin=后端专用 / hidden=都隐藏
// ================= 🗂️ 导航分组 =================
// 顺序即下拉栏的显示顺序；插件工厂里可以给每个插件改分组
const NAV_GROUPS = [
  { id: 'write', name: '写作', icon: '✍️' },
  { id: 'world', name: '设定', icon: '🌍' },
  { id: 'safety', name: '安全', icon: '🛡️' },
  { id: 'publish', name: '发布', icon: '🚀' },
  { id: 'system', name: '系统', icon: '⚙️' }
];

// 默认分组：没写 group 的老数据按这里归类
const NAV_GROUP_DEFAULTS = {
  write: ['writer', 'writer-preview', 'article', 'screenplay', 'novel', 'plotline', 'timeline', 'deduction', 'rules-horror', 'geo', 'character-score'],
  world: ['world-tree', 'characters', 'graph', 'map', 'epoch-map', 'history', 'tech-tree'],
  safety: ['firewall', 'backup', 'audit', 'protection'],
  publish: ['github', 'home-editor'],
  system: ['plugin-builder', 'dashboard', 'finance']
};

function groupOfNavId(id) {
  for (const g of Object.keys(NAV_GROUP_DEFAULTS)) {
    if (NAV_GROUP_DEFAULTS[g].includes(id)) return g;
  }
  return 'system';
}

function defaultNavigation() {
  const list = [
    { id: 'writer', title: '沉浸码字', desc: '系统内置', icon: '✍️', link: '/writer', isSystem: true, scope: 'both' },
    { id: 'backup', title: '数据安全', desc: '快照备份 / 回收站 / 历史版本', icon: '🛟', link: '/backup', isSystem: true, scope: 'admin' },
    { id: 'tech-tree', title: '科技树', desc: '石器到信息时代，什么时候该点什么', icon: '🌳', link: '/tech-tree', isSystem: true, scope: 'admin' },
    { id: 'screenplay', title: '剧本写作', desc: '场景 / 对白 / 转场，Fountain 语法', icon: '🎬', link: '/screenplay', isSystem: true, scope: 'both' },
    { id: 'deduction', title: '推理设局台', desc: '先写死真相，再让角色去撞：线索 / 推理链 / 谁抢先', icon: '🔍', link: '/deduction', isSystem: true, scope: 'admin' },
    { id: 'rules-horror', title: '规则怪谈', desc: '场地 / 区域 / 总规则与分区规则 / 逃脱条件 / 结局', icon: '🚪', link: '/rules-horror', isSystem: true, scope: 'admin' },
  { id: 'geo', title: '城国设计台', icon: '🏛️', link: '/geo', isSystem: true, scope: 'admin' },
    { id: 'plotline', title: '剧情大纲', desc: '系统内置', icon: '🎬', link: '/plotline', isSystem: true, scope: 'both' },
    { id: 'timeline', title: '时间线', desc: '系统内置', icon: '⏳', link: '/timeline', isSystem: true, scope: 'both' },
    { id: 'characters', title: '人物档案', desc: '系统内置', icon: '👤', link: '/characters', isSystem: true, scope: 'both' },
    { id: 'graph', title: '关系图谱', desc: '系统内置', icon: '🕸️', link: '/graph', isSystem: true, scope: 'both' },
    { id: 'finance', title: '金融中心', desc: '系统内置', icon: '💰', link: '/finance', isSystem: true, scope: 'both' },
    { id: 'world-tree', title: '世界观树', desc: '系统内置', icon: '🌍', link: '/world-tree', isSystem: true, scope: 'both' },
    { id: 'map', title: '世界地图', desc: '系统内置', icon: '🗺️', link: '/map', isSystem: true, scope: 'both' },
    { id: 'epoch-map', title: '纪元地图', desc: '系统内置', icon: '🕰️', link: '/epoch-map', isSystem: true, scope: 'both' },
    { id: 'audit', title: '防吃书校验', desc: '系统内置', icon: '🕵️', link: '/audit', isSystem: true, scope: 'admin' },
    { id: 'protection', title: '版权与目标', desc: '系统内置', icon: '🎯', link: '/protection', isSystem: true, scope: 'admin' },
    { id: 'github', title: '一键推送', desc: '系统内置', icon: '🚀', link: '/github', isSystem: true, scope: 'admin' },
    { id: 'home-editor', title: '首页设计与导出', desc: '系统内置', icon: '🎨', link: '/home-editor', isSystem: true, scope: 'admin' },
    { id: 'plugin-builder', title: '插件工厂', desc: '系统内置', icon: '🏭', link: '#', isSystem: true, scope: 'admin' },
    { id: 'novel', title: '小说书架', desc: '阅读你写下的故事。', icon: '📖', link: '/novel/', isSystem: true, scope: 'site' },
    { id: 'firewall', title: '防火墙', desc: '控制谁能访问这台电脑上的服务。', icon: '🛡️', link: '/firewall', isSystem: true, scope: 'admin' }
  ];
  return list.map((n) => ({ ...n, group: n.group || groupOfNavId(n.id) }));
}

// 💡 把 scope 和 hideBackend/hideFrontend 对齐（老数据只有两个布尔值，这里自动补 scope）
function normalizeNavScopes(list) {
  let changed = false;
  (Array.isArray(list) ? list : []).forEach((n) => {
    if (!n) return;
    const valid = n.scope === 'both' || n.scope === 'site' || n.scope === 'admin' || n.scope === 'hidden';
    if (!valid) {
      const hb = !!n.hideBackend, hf = !!n.hideFrontend;
      n.scope = (hb && hf) ? 'hidden' : hb ? 'site' : hf ? 'admin' : 'both';
      changed = true;
    }
    n.hideBackend = (n.scope === 'site' || n.scope === 'hidden');
    n.hideFrontend = (n.scope === 'admin' || n.scope === 'hidden');
    if (n.id === 'plugin-builder') n.hideBackend = false;   // 工厂永久常驻后台
    // 🗂️ 分组：老数据没有 group 的按默认表归类
    if (!n.group || !NAV_GROUPS.some((g) => g.id === n.group)) {
      n.group = groupOfNavId(n.id);
      changed = true;
    }
  });
  return changed;
}

// 💡 确保 navigation.json 存在：前端导航页直接读这个静态文件，
//    缺了它就会显示「没有任何导航数据」
async function seedNavigation() {
  if (fs.existsSync(NAVIGATION_FILE)) return;
  const list = defaultNavigation();
  normalizeNavScopes(list);
  await fs.writeJson(NAVIGATION_FILE, list, { spaces: 2 });
  console.log('[init] 已生成默认 navigation.json');
}
app.get('/api/navigation', async (req, res) => {
  await seedNavigation();

  
  let navList = await fs.readJson(NAVIGATION_FILE);
  
  // 💡 自动修复历史遗留的英文导航数据（把英文名全部覆盖为中文）
  let needSave = false;
  navList.forEach(n => {
    if (systemPluginMap[n.id]) {
      n.title = systemPluginMap[n.id].name;
      n.icon = systemPluginMap[n.id].icon;
      needSave = true;
    }
  });
  // 💡 清掉误注册进来的 xxx.mobile 条目（手机版页面不是独立插件）
  const beforeLen = navList.length;
  navList = navList.filter(n => !(n && typeof n.id === 'string' && n.id.endsWith('.mobile')));
  if (navList.length !== beforeLen) needSave = true;

  // 🔒 防火墙必须常驻：被删掉也要补回来
  if (!navList.some(n => n && n.id === 'firewall')) {
    navList.push({ id: 'firewall', title: '防火墙', desc: '控制谁能访问这台电脑上的服务。', icon: '🛡️', link: '/firewall', isSystem: true, scope: 'admin', hideBackend: false, hideFrontend: true });
    needSave = true;
  }

  // 💡 老版本留下的 navigation.json 可能缺新加的系统入口（比如「小说」）：
  //    按 id 补齐，已有的不动，用户自定义的也不动
  const haveIds = new Set(navList.map((n) => n && n.id).filter(Boolean));
  for (const d of defaultNavigation()) {
    if (!haveIds.has(d.id)) {
      navList.push(d);
      needSave = true;
    }
  }
  if (normalizeNavScopes(navList)) needSave = true;
  if (needSave) await fs.writeJson(NAVIGATION_FILE, navList, { spaces: 2 });
  
  res.json(navList);
});

// 2. 保存导航数据
app.post('/api/navigation', async (req, res) => {
  let navList = Array.isArray(req.body) ? req.body : [];
  normalizeNavScopes(navList);

  // 💡 前端可见的条目必须有对应页面：没有 website/docs/<slug>.md 就现场生成一份薄壳，
  //    否则前台点进去就是 VitePress 的 404（典型场景：先勾了「仅后台」后来又改成共用）
  const createdPages = [];
  const missingPlugins = [];
  for (const item of navList) {
    if (!item || item.hideFrontend) continue;
    let link = String(item.link || '').trim();
    if (!link.startsWith('/') || link === '/' || link === '#') continue;

    // 💡 链接规范化：/map.html、/plugin/map.html 指的是插件文件本身，
    //    前台并没有这个路由，统一纠正成 /<id>
    if (/\.html?$/i.test(link) || /^\/plugin\//i.test(link)) {
      if (!item.id) continue;
      link = '/' + String(item.id).trim();
      item.link = link;
    }

    const rawPath = link.split('?')[0];
    const isDirLink = rawPath.endsWith('/');          // /novel/ 这种目录式链接对应 index.md
    const rel = rawPath.replace(/^\//, '').replace(/\/+$/, '');
    if (!rel) continue;
    // 去掉误写的扩展名，避免生成 map.html.md 这种文件名
    const baseRel = rel.replace(/\.(html?|md|markdown)$/i, '');
    const docRel = isDirLink ? `${baseRel}/index.md` : `${baseRel}.md`;
    const docAbs = path.join(DOCS_DIR, docRel);
    if (fs.existsSync(docAbs)) continue;

    const pluginFile = path.join(__dirname, 'plugin', `${item.id}.html`);
    if (!fs.existsSync(pluginFile)) { missingPlugins.push(item.id); continue; }

    const md = `---
title: ${item.title || item.id}
aside: false
prev: false
next: false
---

<ClientOnly>
  <iframe src="http://localhost:3001/plugin/${item.id}.html?view=front" style="width: 100%; height: calc(100vh - 60px); border: none; border-radius: 8px;"></iframe>
</ClientOnly>
`;
    try {
      await fs.outputFile(docAbs, md, 'utf-8');
      createdPages.push(docRel);
      console.log('[nav] 已为前台补生成页面：' + docRel);
    } catch (e) { /* 忽略单个失败 */ }
  }
  // 🔒 插件工厂是后台的唯一入口，必须常驻后台：
  //    无论前端传什么，都强制 hideBackend = false；缺失就补一条。
  const builder = navList.find(n => n && n.id === 'plugin-builder');
  if (builder) {
    builder.hideBackend = false;
  }

  // 🔒 防火墙同样锁定：永远后端专用、不可隐藏、不上前台
  const firewallNav = navList.find(n => n && n.id === 'firewall');
  if (firewallNav) {
    firewallNav.scope = 'admin';
    firewallNav.hideBackend = false;
    firewallNav.hideFrontend = true;
  }

  if (!builder) {
    navList.unshift({
      id: 'plugin-builder', title: '插件工厂', icon: '🏭', desc: '自定义',
      link: '#', isSystem: true, hideBackend: false, hideFrontend: true
    });
  }
  // 💡 按 id 去重（保留第一次出现的位置），避免重复条目越积越多
  const seen = new Set();
  navList = navList.filter((n) => {
    if (!n || !n.id) return false;
    if (seen.has(n.id)) return false;
    seen.add(n.id);
    return true;
  });

  await fs.writeJson(NAVIGATION_FILE, navList, { spaces: 2 });
  res.json({ success: true, createdPages, missingPlugins });
});

// 3. 获取已存在的插件列表（用于后台动态菜单）
app.get('/api/plugins/list', async (req, res) => {
  try {
    const pluginDir = path.join(__dirname, 'plugin');
    if (!fs.existsSync(pluginDir)) return res.json([]);
    
    // 读取导航配置，获取前/后台的显隐状态和顺序
    const navList = fs.existsSync(NAVIGATION_FILE) ? await fs.readJson(NAVIGATION_FILE) : [];
    
    // 获取物理目录下的所有 html 文件，并加上虚拟的 article
    // 💡 排除 *.mobile.html：那是同一个插件的手机版页面，不是独立插件
    const files = fs.readdirSync(pluginDir)
      .filter(f => f.endsWith('.html') && !f.endsWith('.mobile.html'));
    let allPlugins = files.map(f => f.replace('.html', ''));
    allPlugins = [...new Set([...allPlugins, 'article', 'dashboard', 'plugin-builder'])];

    // 💡 自动注册：扫描到但导航里没有的插件（比如作者新加、更新后落到本地的），
    //    自动补进 navigation.json，否则它会被默认隐藏、后台看不到按钮。
    let navChanged = false;
    const privateNav = []; // 私人插件：只放进这次返回，不写进 navigation.json
    for (const id of allPlugins) {
      if (navList.findIndex(n => n && n.id === id) >= 0) continue;
      if (!systemPluginMap[id] && !files.includes(id + '.html')) continue;

      if (PRIVATE_PLUGIN_IDS.includes(id)) {
        const pinfo = systemPluginMap[id] || {};
        privateNav.push({
          id: id,
          title: pinfo.name || id,
          desc: '按正文里的证据给每个角色打分：谁立住了，下一步补什么。',
          icon: pinfo.icon || '🧩',
          link: '#',
          isSystem: !!systemPluginMap[id],
          hideFrontend: true,
          hideBackend: false,
          group: 'write'
        });
        continue;
      }

      let title = systemPluginMap[id] ? systemPluginMap[id].name : '';
      const icon = systemPluginMap[id] ? systemPluginMap[id].icon : '🧩';
      if (!title) {
        // 从插件 html 的 <title> 里抠一个名字出来
        try {
          const html = fs.readFileSync(path.join(pluginDir, id + '.html'), 'utf-8');
          const t = html.match(/<title>([^<]+)<\/title>/i);
          title = t ? t[1].trim() : '';
        } catch (e) { /* ignore */ }
      }
      if (!title) title = id;

      navList.push({
        id: id,
        title: title,
        desc: '自动注册的插件',
        icon: icon,
        link: '#',
        isSystem: !!systemPluginMap[id],
        hideFrontend: true,   // 只进后台，不默认暴露到前台导航
        hideBackend: false,
        autoRegistered: true
      });
      navChanged = true;
      console.log(`[PLUGIN] 自动注册新插件: ${id} → ${title}`);
    }
    if (navChanged) {
      try { await fs.writeJson(NAVIGATION_FILE, navList, { spaces: 2 }); } catch (e) { /* ignore */ }
    }

    const plugins = allPlugins.map(id => {
      const isSys = !!systemPluginMap[id];
      const navIdx = navList.findIndex(n => n && n.id === id);
      const privIdx = privateNav.findIndex(n => n.id === id);
      const navItem = navIdx >= 0 ? navList[navIdx] : (privIdx >= 0 ? privateNav[privIdx] : null);
      
      // 获取中文字典里的名字和图标
      let name = id.toUpperCase() + ' 插件';
      let icon = '🧩';
      if (isSys) {
        name = systemPluginMap[id].name;
        icon = systemPluginMap[id].icon;
      }
      // 导航里改过的标题优先（否则非系统插件永远显示 "XXX 插件"）
      if (navItem && navItem.title) name = navItem.title;
      if (navItem && navItem.icon) icon = navItem.icon;
      
      return {
        id: id,
        name: name,
        icon: icon,
        isSystem: isSys,
        // 如果不在 navList 里，说明还没被注册进导航，默认处于隐藏状态
        hideFrontend: navItem ? !!navItem.hideFrontend : true,
        hideBackend: navItem ? !!navItem.hideBackend : true,
        // 💡 这几个字段必须回传，否则插件工厂一保存就把它们重置了
        mobileReady: mobileInfo(id).ready,
        mobileFile: mobileInfo(id).file,
        scope: navItem ? navItem.scope : undefined,
        featured: navItem ? (navItem.featured !== false) : true,
        link: navItem ? navItem.link : undefined,
        desc: navItem ? navItem.desc : undefined,
        group: navItem && navItem.group ? navItem.group : groupOfNavId(id),
        navIdx: navIdx >= 0 ? navIdx : (privIdx >= 0 ? 9000 + privIdx : 9999) // 未注册的排在最后；私人插件排其后
      };
    });

    // 💡 有些导航项不是插件文件（比如「小说书架」指向站内页面）：
    //    必须一起列出来，否则在插件工厂里保存一次就会被从 navigation.json 里抹掉
    const pluginIdSet = new Set(allPlugins);
    for (const n of navList) {
      if (!n || !n.id || pluginIdSet.has(n.id)) continue;
      plugins.push({
        id: n.id,
        name: n.title || n.id,
        icon: n.icon || '📄',
        isSystem: !!n.isSystem,
        hideFrontend: !!n.hideFrontend,
        hideBackend: !!n.hideBackend,
        scope: n.scope,
        featured: n.featured !== false,
        link: n.link,
        desc: n.desc,
        group: n.group || groupOfNavId(n.id),
        isNavOnly: true,
        navIdx: navList.findIndex((x) => x && x.id === n.id)
      });
    }
    
    // 按照 navIdx 排序，这样后台右侧列表的顺序就完美对齐了顶部导航
    plugins.sort((a, b) => a.navIdx - b.navIdx);
    
    res.json(plugins);
  } catch (error) { 
    console.error('获取插件列表失败:', error);
    res.json([]); 
  }
});

// 4. 创建或读取自定义插件
const SAFE_PLUGIN_ID = /^[a-zA-Z0-9_-]+$/; // 💡 新增：防止路径穿越攻击

app.get('/api/plugins/file', async (req, res) => {
  const id = String(req.query.id || '');
  if (!SAFE_PLUGIN_ID.test(id)) return res.status(400).json({ error: '非法插件 ID' });
  
  const filePath = path.join(__dirname, 'plugin', `${id}.html`);
  if (fs.existsSync(filePath)) res.json({ content: await fs.readFile(filePath, 'utf-8') });
  else res.json({ content: '' });
});

app.post('/api/plugins/file', async (req, res) => {
  try {
    const id = String(req.body.id || '');
    if (!SAFE_PLUGIN_ID.test(id)) return res.status(400).json({ success: false, error: '非法插件 ID' });
    
    const filePath = path.join(__dirname, 'plugin', `${id}.html`);
    await fs.writeFile(filePath, req.body.content, 'utf-8');
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// 💡 新增：彻底删除插件接口
app.post('/api/plugins/delete', async (req, res) => {
  try {
    const id = String(req.body.id || '');
    if (!SAFE_PLUGIN_ID.test(id)) {
      return res.status(400).json({ success: false, error: '非法插件 ID' });
    }
    
    const filePath = path.join(__dirname, 'plugin', `${id}.html`);
    
    // 1. 删除物理文件
    if (fs.existsSync(filePath)) {
      await fs.remove(filePath);
    }

    // 2. 从导航配置中移除
    if (fs.existsSync(NAVIGATION_FILE)) {
      let navList = await fs.readJson(NAVIGATION_FILE);
      const initialLength = navList.length;
      navList = navList.filter(n => n.id !== id);
      
      if (navList.length !== initialLength) {
        await fs.writeJson(NAVIGATION_FILE, navList, { spaces: 2 });
      }
    }

    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// 5. 💡 环境疑难解答诊断
app.get('/api/diagnostic', async (req, res) => {
  const results = [];
  const check = (name, status, msg) => results.push({ name, status, msg });

  check('Node.js 运行环境', 'ok', `版本: ${process.version}`);

  try {
    const gitVersion = await new Promise((resolve, reject) => {
      exec('git --version', { windowsHide: true }, (err, stdout) => err ? reject(err) : resolve(stdout.trim()));
    });
    check('Git 命令行', 'ok', gitVersion);
  } catch (e) {
    check('Git 命令行', 'error', '未安装 Git 或未配置系统环境变量！');
  }

  if (fs.existsSync(path.join(__dirname, 'node_modules'))) {
    check('核心依赖包', 'ok', 'node_modules 目录已存在');
  } else {
    check('核心依赖包', 'error', '缺失 node_modules，请运行 npm install');
  }

  const checkPort = (port) => new Promise((resolve) => {
    const server = require('net').createServer();
    server.once('error', (err) => resolve(err.code === 'EADDRINUSE' ? 'occupied' : 'error'));
    server.once('listening', () => { server.close(); resolve('free'); });
    server.listen(port);
  });
  
  const port5173 = await checkPort(5173);
  check('前台端口 5173', port5173 === 'occupied' ? 'ok' : 'warning', port5173 === 'occupied' ? '前台服务正在运行' : '前台未启动');
  check('后台端口 3001', 'ok', '当前诊断接口就在此端口运行，正常');

  res.json(results);
});
// ================= 💡 无 Git 直接下载更新 (ZIP) =================
const https = require('https');


// 免 Token 的检测更新入口（浏览器直接打开也行，方便没有后台界面的老版本调用）
app.get('/api/update/check', async (req, res) => anonymousCheckUpdate(res));

// ================= 💡 更新任务（带实时进度，前端轮询取状态） =================
let updateJob = {
  id: 0, running: false, stage: 'idle', source: '', percent: null,
  message: '', logs: [], startedAt: 0, finishedAt: 0, ok: false, error: '',
  via: '', backup: '', skipped: [], speed: 0, file: '', filePercent: null
};

function updateJobReset() {
  updateJob = {
    id: Date.now(), running: true, stage: 'start', source: '', percent: null,
    message: '准备更新…', logs: [], startedAt: Date.now(), finishedAt: 0,
    ok: false, error: '', via: '', backup: '', skipped: [], speed: 0, file: '', filePercent: null, bytesDone: 0
  };
}
function updateJobSet(patch) { Object.assign(updateJob, patch); }
function updateJobLog(msg) {
  let text = String(msg == null ? '' : msg);
  if (text.length > 200) text = text.slice(0, 200) + '…';
  updateJob.logs.push(text);
  if (updateJob.logs.length > 40) updateJob.logs.shift();
  updateJob.message = text;
}
function updateJobSnapshot() {
  return {
    id: updateJob.id,
    running: updateJob.running,
    stage: updateJob.stage,
    source: updateJob.source,
    percent: updateJob.percent,
    message: updateJob.message,
    logs: updateJob.logs.slice(-10),
    elapsed: updateJob.startedAt ? Math.round((Date.now() - updateJob.startedAt) / 1000) : 0,
    ok: updateJob.ok,
    error: updateJob.error,
    via: updateJob.via,
    backup: updateJob.backup,
    skipped: updateJob.skipped,
    speed: updateJob.speed || 0,
    avgSpeed: (updateJob.startedAt && updateJob.bytesDone)
      ? Math.round(updateJob.bytesDone / Math.max(1, (Date.now() - updateJob.startedAt) / 1000))
      : 0,
    bytesDone: updateJob.bytesDone || 0,
    file: updateJob.file || '',
    filePercent: updateJob.filePercent,
    finishedAt: updateJob.finishedAt
  };
}

// 💡 更新完成后自动重启后台：直接拉起一个新的 node 进程（不经过 cmd/powershell，避免引号转义）
function scheduleSelfRestart(delayMs = 400, reason = '') {
  // 💡 这里刻意不再碰 server_log.txt：
  //    以前开头会 openSync 日志文件，一旦它被别的进程独占（EBUSY），
  //    整个重启直接失败，用户看到的就是「点重启没反应」。
  let spawned = false;
  let errMsg = '';

  try {
    // 💡 优先用仓库里的「外部重启脚本」：单一实现，双击也能用，
    //    服务自己重启时只是调用它，不再现场拼 VBS。
    const external = path.join(__dirname, 'restart.vbs');
    const vbs = fs.existsSync(external) ? external : path.join(__dirname, '__restart_launch.vbs');

    if (!fs.existsSync(external)) {
      // 兼容老版本：没有外部脚本时才现场生成（内容与 restart.vbs 等价）
      const esc = (s) => String(s).replace(/"/g, '""');
      const lines = [
        'Set ws = CreateObject("WScript.Shell")',
        'WScript.Sleep 1500',
        'ws.CurrentDirectory = "' + esc(__dirname) + '"',
        'ws.Run "cmd /c for /f ""tokens=5"" %a in (\'netstat -aon ^| findstr :3001 ^| findstr LISTENING\') do taskkill /F /PID %a", 0, True',
        'ws.Run "cmd /c node server.js >> server_log.txt 2>&1", 0, False'
      ];
      fs.writeFileSync(vbs, '\ufeff' + lines.join('\r\n') + '\r\n', 'utf16le');
    }

    // 💡 重启前先把自己以外的旧实例干掉，杜绝「两个 node 抢 3001」
    killStaleServerProcesses().catch(() => {});

    const child = require('child_process').spawn('wscript.exe', ['//nologo', vbs], {
      cwd: __dirname,
      detached: true,
      windowsHide: true,
      stdio: 'ignore'
    });
    child.unref();
    spawned = true;
    console.log('[restart] 已安排重启（外部脚本 ' + path.basename(vbs) + '）' + (reason ? '，原因：' + reason : ''));
  } catch (e) {
    errMsg = e.message;
    console.log('[restart] wscript 方式失败：' + e.message + '，改用直接拉起');
  }

  // 💡 兜底：wscript 不可用（策略限制等）时，直接起 node
  if (!spawned) {
    try {
      const child = require('child_process').spawn(process.execPath, [path.join(__dirname, 'server.js')], {
        cwd: __dirname,
        detached: true,
        windowsHide: true,
        stdio: 'ignore'
      });
      child.unref();
      spawned = true;
      console.log('[restart] 已用 node 直接拉起（兜底方式）');
    } catch (e2) {
      errMsg = errMsg || e2.message;
      console.log('[restart] 自动重启失败：' + errMsg);
    }
  }

  // 没成功就别退出：保住当前服务，让用户看到错误提示，而不是整个后台消失
  if (!spawned) return false;

  setTimeout(() => { process.exit(0); }, Math.max(200, delayMs));
  return true;
}

// 按文件清单逐个拉取（不依赖 zip 归档：Gitee 的归档下载已经需要登录）
async function applyRawUpdate(sources) {
  const FILE_LIST = 'update-files.txt';
  const MANIFEST = 'update-manifest.json';

  // ---------- 1) 先取「带哈希的清单」，只下载变过的文件 ----------
  const tried = [];
  let chosen = null;

  for (const s of sources) {
    for (const base of rawBaseUrls(s.repo, s.branch)) {
      try {
        const text = await httpsGetText(`${base}/${MANIFEST}`, 8000);
        const j = JSON.parse(text);
        if (j && Array.isArray(j.files) && j.files.length && typeof j.files[0] === 'object') {
          chosen = { base, source: s, manifest: j };
          break;
        }
      } catch (e) {
        tried.push(`${base} → ${e.message}`);
      }
    }
    if (chosen) break;
  }

  // ---------- 2) 老仓库没有新清单 → 退回纯文件列表（全量下载） ----------
  if (!chosen) {
    for (const s of sources) {
      for (const base of rawBaseUrls(s.repo, s.branch)) {
        try {
          const buf = await httpsGetBuffer(`${base}/${FILE_LIST}`, 15000);
          const list = buf.toString('utf8').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
          if (!list.length) throw new Error('清单为空');
          chosen = { base, source: s, list };
          break;
        } catch (e) {
          tried.push(`${base} → ${e.message}`);
        }
      }
      if (chosen) break;
    }
  }
  if (!chosen) throw new Error('所有通道都取不到更新清单：' + tried.join('  |  '));

  // 所有可用基底（换源用）
  const bases = [];
  for (const s of sources) {
    for (const b of rawBaseUrls(s.repo, s.branch)) {
      if (!bases.includes(b)) bases.push(b);
    }
  }
  if (!bases.includes(chosen.base)) bases.unshift(chosen.base);

  const deadBases = new Set();
  const optionalPaths = new Set(['安装与更新.bat', '一键启动.vbs']);

  // ---------- 3) 生成本次要下载的清单 ----------
  let entries;
  if (chosen.manifest) {
    entries = chosen.manifest.files
      .map((f) => ({
        path: String(f.path || '').replace(/\\/g, '/'),
        size: typeof f.size === 'number' ? f.size : -1,
        sha256: typeof f.sha256 === 'string' ? f.sha256 : ''
      }))
      .filter((e) => e.path && e.path.indexOf('..') === -1);
  } else {
    entries = chosen.list.filter((r) => r && r.indexOf('..') === -1)
      .map((path_) => ({ path: path_.replace(/\\/g, '/'), size: -1, sha256: '' }));
  }

  const total = entries.length;

  // 💡 清掉上次更新中断留下的临时文件（xxx.__tmp123456）
  try {
    const walk = async (dir) => {
      const list = await fs.readdir(dir);
      for (const name of list) {
        const abs = path.join(dir, name);
        if (name.includes('__tmp') && /__tmp\d+$/.test(name)) { await fs.remove(abs); continue; }
        const st = await fs.stat(abs);
        if (st.isDirectory() && !name.includes('node_modules') && name !== '.git' && name !== '.update_backup') {
          await walk(abs);
        }
      }
    };
    await walk(__dirname);
  } catch (e) { /* 清理失败不影响更新 */ }

  updateJobSet({ stage: 'compare' });
  updateJobLog(`清单共 ${total} 个文件，正在比对本地…`);

  // ---------- 4) 比对本地哈希：没变的不下载 ----------
  const pendingEntries = [];
  let skipped = 0;
  let needBytes = 0;
  for (const e of entries) {
    const abs = path.join(__dirname, e.path);
    let same = false;
    if (e.sha256) {
      try {
        const raw = await fs.readFile(abs);
        const buf = normalizeEol(raw);
        if (e.size < 0 || buf.length === e.size) {
          same = crypto.createHash('sha256').update(buf).digest('hex') === e.sha256;
          // 💡 比对时会忽略换行符，但 .bat/.vbs 必须是 CRLF 才能正常运行：
          //    如果本地已经被改成 LF，就强制重新下载一次（顺手把坏掉的文件修好）
          if (same && needsCrlf(e.path) && hasBareLf(raw)) same = false;
        }
      } catch (err) {
        same = false;
      }
    } else {
      // 没有哈希（老清单）：只要本地存在就先跳过不了，按需下载
      try { await fs.access(abs); same = false; } catch (err) { same = false; }
    }
    if (same) { skipped++; continue; }
    if (e.size > 0) needBytes += e.size;
    pendingEntries.push(e);
  }

  updateJobSet({ stage: 'download', skipped });
  const sizeText = needBytes > 0 ? `（约 ${(needBytes / 1024 / 1024).toFixed(1)} MB）` : '';
  updateJobLog(`✅ ${skipped} 个文件已是最新，需下载 ${pendingEntries.length} 个${sizeText}`);

  if (!pendingEntries.length) {
    updateJobLog('✨ 全部文件都是最新的，无需下载');
    return { base: chosen.base, source: chosen.source, total: total, failed: [], skipped };
  }

  // ---------- 5) 下载（保留原有的多轮重试 / 换源 / 限速检测） ----------
  let pending = pendingEntries.map((e) => e.path);
  const pendingTotal = pending.length;
  let finished = 0;
  const MAX_ROUNDS = 4;

  for (let round = 1; round <= MAX_ROUNDS && pending.length; round++) {
    if (round > 1) {
      updateJobLog(`第 ${round - 1} 次重试：还有 ${pending.length} 个文件没下到…`);
      await new Promise((r) => setTimeout(r, 800));
    }
    const still = [];
    for (let k = 0; k < pending.length; k++) {
      const rel = pending[k];
      const relUrl = rel.split('\\').join('/');
      let ok = false;
      for (let bi = 0; bi < bases.length; bi++) {
        const base = bases[bi];
        if (deadBases.has(base)) continue;
        const hostTag = String(base).replace(/^https:\/\//, '').split('/')[0];
        try {
          updateJobSet({ file: rel, filePercent: 0 });
          const buf = await httpsGetBuffer(`${base}/${encodeURI(relUrl)}`, 30000, {
            onProgress: (info) => {
              updateJobSet({
                speed: Math.round(info.speed || 0),
                filePercent: info.total ? Math.round((info.received / info.total) * 100) : null
              });
            }
          });
          if (!buf || !buf.length) throw new Error('空文件');
          const outBuf = needsCrlf(rel) ? toCrlf(buf) : buf;
          const dest = path.join(__dirname, rel);
          // 💡 先写临时文件再改名：写一半断电/被杀，也不会留下半个坏脚本
          const tmp = `${dest}.__tmp${Date.now()}`;
          try {
            await fs.outputFile(tmp, outBuf);
            await fs.move(tmp, dest, { overwrite: true });
          } catch (e) {
            try { await fs.remove(tmp); } catch (e2) { /* ignore */ }
            await fs.outputFile(dest, outBuf);   // 改名失败（如文件被占用）就直接覆盖
          }
          updateJobSet({ bytesDone: (updateJob.bytesDone || 0) + buf.length });
          ok = true;
          break;
        } catch (e) {
          const msg = String((e && e.message) || e);
          if (/certificate|self.signed|CERT_|unable to verify/i.test(msg)) {
            if (!deadBases.has(base)) {
              deadBases.add(base);
              updateJobLog(`⚠ ${hostTag} 证书校验失败，本次更新跳过这个源`);
            }
          } else {
            updateJobLog(`⚠ ${rel} 从 ${hostTag} 失败：${msg}`);
          }
        }
      }
      if (!ok) {
        // 💡 可选文件（如安装脚本）失败不影响整体更新
        if (optionalPaths.has(rel)) {
          updateJobLog(`⚠ ${rel} 没能更新（不影响使用）`);
        } else {
          still.push(rel);
        }
      }
      finished++;
      // 💡 不清零速度：让界面一直显示最近的速度，不会「闪一下就没」
      updateJobSet({ percent: Math.round((finished / pendingTotal) * 100), filePercent: 100 });
    }
    pending = still;
  }

  if (pending.length) {
    throw new Error(`${pending.length} 个文件多次重试仍下载失败：${pending.slice(0, 5).join(' / ')}`);
  }
  return { base: chosen.base, source: chosen.source, total: total, failed: [], skipped };
}

// 客户端要更新的文件白名单：显式枚举目录，避免把备份、日志、私人 md 带出去
async function collectUpdateFiles() {
  // 💡 全新电脑安装时，启动所需的一切都要能下载到：
  //    server/插件/站点 + 启动脚本（start.bat / loading.html / icon3.ico）。
  //    注意：清单里只放纯 ASCII 文件名——批处理按 GBK 读清单，
  //    中文名会变乱码（「一键启动.vbs」由安装脚本用百分号编码单独下载）。
  const roots = ['server.js', 'admin.html', 'login.html', 'package.json', 'version.json',
                 'update-config.json', 'start.vbs', 'start.bat', 'restart.vbs', 'loading.html', 'icon3.ico',
                 'announcement.json',
                 'lib',            // 公共模块，漏了客户端会启动失败
                 'plugin', 'website'];
  const out = [];

  const skipPath = (rel) => {
    const p = String(rel).replace(/\\/g, '/');
    // 🔒 私人插件：只在作者本机，绝不进更新清单（.gitignore 也写了）
    if (PRIVATE_PLUGIN_IDS.some((id) => p === `plugin/${id}.html` || p === `plugin/${id}.mobile.html`)) return true;
    if (p.indexOf('node_modules/') > -1) return true;
    if (p.indexOf('website/.vitepress/cache') === 0) return true;
    if (p.indexOf('website/.vitepress/dist') === 0) return true;
    // 📢 首页提示（更新说明）要能下发到客户端，否则推送时写的说明只有本机看得到
    //    ⚠️ 目录本身要放行，否则 walk 根本不进 public/，文件级例外永远走不到
    if (p === 'website/docs/public') return false;
    if (p === 'website/docs/public/site-notice.json') return false;
    if (p.indexOf('website/docs/public/') === 0) return true;
    if (p.indexOf('website/docs/novel/chapters/') === 0) return true;
    // 💡 小说「页面壳子」属于程序，要随更新下发（正文 chapters 才是个人的）
    //    注意：目录本身也要放行，否则 walk 不会进这个目录
    if (p === 'website/docs/novel') return false;
    if (p === 'website/docs/novel/index.md' || p === 'website/docs/novel/NovelPage.vue') return false;
    if (p.indexOf('website/docs/assets/') === 0) return true;
    // 💡 页面 md 分两类：
    //    根级（index.md 除外）= 站点页面薄壳，新插件依赖它们，必须同步
    //    子目录（法律/国家/武器/novel）= 真正的设定文章，不外发
    // 💡 组件目录必须整体放行：页面 md 里 import 了 ../components/*.vue，
    //    缺任何一个 VitePress 都会报 Failed to resolve import
    if (p === 'website/docs/components' || p.indexOf('website/docs/components/') === 0) return false;
    if (/^website\/docs\/[^\/]+\.md$/i.test(p)) {
      return /^website\/docs\/index\.md$/i.test(p);   // 只有 index.md 跳过（各人首页不同）
    }
    if (/^website\/docs\/.+\.md$/i.test(p)) return true;
    if (/^website\/docs\/.*\.json$/i.test(p)) return true; // 站点数据（纪元地图等）也不外发
    // 💡 其余 website/docs 下的东西（.gitkeep、图片、用户其它文件）一律不外发：
    //    一是属于各人内容，二是中文路径塞进清单会让 .bat 按 GBK 读成乱码
    if (p.indexOf('website/docs/') === 0) return true;
    if (/\.log$/i.test(p)) return true;
    if (/\.zip$/i.test(p)) return true;
    return false;
  };

  const walk = async (abs, rel) => {
    let st;
    try { st = await fs.stat(abs); } catch (e) { return; }
    if (st.isDirectory()) {
      let entries = [];
      try { entries = await fs.readdir(abs); } catch (e) { return; }
      for (const name of entries) {
        if (name === 'node_modules') continue;
        const childRel = rel ? `${rel}/${name}` : name;
        if (skipPath(childRel)) continue;
        await walk(path.join(abs, name), childRel);
      }
    } else if (!skipPath(rel)) {
      out.push(rel);
    }
  };

  for (const r of roots) await walk(path.join(__dirname, r), r);
  return out.sort();
}

async function runUpdateFlow() {
  // 💡 多源更新：按 update-config.json 里 sources 的顺序尝试
  const upCfg = await readUpdateConfig();
  const sources = upCfg.sources.slice();
  if (!sources.length && fs.existsSync(GIT_CONFIG_FILE)) {
    try {
      const r = parseRepoUrl((await fs.readJson(GIT_CONFIG_FILE)).repoUrl);
      if (r) sources.push({ repoUrl: r.pageUrl, branch: 'main', lastCommit: '', repo: r });
    } catch (e) { /* ignore */ }
  }
  if (!sources.length) throw new Error('未配置更新源：请在 update-config.json 的 sources 里填写仓库地址（GitHub / Gitee 公开仓库，不需要 Token）');

  const filesToUpdate = ['server.js', 'admin.html', 'login.html', 'package.json', 'version.json', 'lib', 'plugin', 'website'];
  const zipPath = path.join(__dirname, `update-${Date.now()}.zip`);
  const tempDir = path.join(__dirname, '.temp_update');

  // 0. 先备份（不管走哪条通道，都要在被覆盖前备份）
  updateJobSet({ stage: 'backup' });
  updateJobLog('正在备份当前代码…');
  let backup = { dir: '', saved: [] };
  try {
    backup = await backupBeforeUpdate(filesToUpdate);
  } catch (e) {
    backup = { dir: '', saved: [], error: e.message };
  }

  const failures = [];
  let applied = null;

  // 💡 先记住远端版本号，更新完用它校验：本地版本号没变就说明文件其实没更全
  let expectedVersionId = '';
  try {
    const rv = await fetchRemoteVersion(sources[0].repo, sources[0].branch);
    expectedVersionId = rv && rv.id ? rv.id : '';
  } catch (e) { /* 拿不到就不校验 */ }
  if (expectedVersionId) updateJobLog(`远端版本：${expectedVersionId}`);


  // 1. 首选：按文件清单逐个下载（Gitee raw / GitHub raw / jsDelivr 均可）
  updateJobSet({ stage: 'download', source: sources[0].repo.host, percent: 0 });
  updateJobLog('正在读取文件清单…');
  try {
    const r = await applyRawUpdate(sources);
    applied = { source: r.source, via: 'raw' };
  } catch (e) {
    failures.push('raw: ' + e.message);
    updateJobLog('⚠ 按文件更新失败，改用压缩包方式…');
  }

  // 2. 兜底：老的「下载 zip 归档」方式
  if (!applied) {
    for (let i = 0; i < sources.length; i++) {
      const s = sources[i];
      const host = s.repo.host;
      updateJobSet({ stage: 'download', source: host, percent: null });
      updateJobLog(`正在从 ${host} 下载压缩包…`);

      const onProgress = (p) => {
        if (typeof p.percent === 'number') {
          updateJobSet({ percent: Math.max(0, Math.min(100, Math.round(p.percent))) });
        } else if (p.total > 0) {
          updateJobSet({ percent: Math.max(0, Math.min(100, Math.round((p.received / p.total) * 100))) });
        }
      };

      try {
        const urls = buildArchiveUrls(s.repo, s.branch);
        const dl = await downloadWithFallback(urls, zipPath, onProgress);
        applied = { source: s, via: dl.via };
        updateJobSet({ percent: 100 });
        updateJobLog(`✅ 下载成功（${host}，通道 ${dl.via}）`);
        break;
      } catch (e) {
        failures.push(`${host}: ${e.message}`);
        updateJobSet({ percent: null });
        const next = sources[i + 1];
        updateJobLog(`⚠ ${host} 下载失败：${e.message}` + (next ? `，正在切换到 ${next.repo.host}…` : ''));
        try { await fs.remove(zipPath); } catch (err) { /* ignore */ }
      }
    }
    if (!applied) throw new Error('所有更新源都失败：' + failures.join('  |  '));

    // 解压 + 覆盖
    updateJobSet({ stage: 'extract', percent: null });
    updateJobLog('正在解压…');
    await fs.remove(tempDir);
    await fs.ensureDir(tempDir);
    await new Promise((resolve, reject) => {
      exec(`tar -xf "${zipPath}" -C "${tempDir}"`, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });

    const dirs = await fs.readdir(tempDir);
    const sourceDir = path.join(tempDir, dirs[0]);

    updateJobSet({ stage: 'apply' });
    updateJobLog('正在覆盖系统文件…');
    for (const item of filesToUpdate) {
      const src = path.join(sourceDir, item);
      const dest = path.join(__dirname, item);
      if (!fs.existsSync(src)) continue;
      if (item === 'website') {
        await fs.copy(src, dest, {
          filter: (s) => !s.includes('docs/public') && !s.includes('docs/novel/chapters')
        });
      } else {
        await fs.copy(src, dest);
      }
    }

    await fs.remove(tempDir);
    await fs.remove(zipPath);
  }

  // 3. 记录各源的最新 commit，作为 commit 比对模式的基准
  //    💡 只有真正成功才记录：失败时保持旧版本号不变，避免"看起来已更新"
  if (!applied || (applied.failed && applied.failed.length)) {
    updateJobSet({ stage: 'error', running: false, ok: false, error: '更新失败，请重试', finishedAt: Date.now() });
    updateJobLog('❌ 更新失败，请重试（版本号保持不变）');
    throw new Error('更新失败，请重试');
  }

  // 💡 兜底路径（压缩包）有时会「下成功但内容不全」：用版本号做最终校验
  if (expectedVersionId) {
    try {
      let local = await readLocalVersion();
      // 💡 版本文件没跟上（增量比对跳过 / 下载漏了）：单独补一次
      if (!local.id || local.id !== expectedVersionId) {
        for (const s of sources) {
          for (const base of rawBaseUrls(s.repo, s.branch)) {
            try {
              const buf = await httpsGetBuffer(`${base}/version.json`, 15000);
              const v = JSON.parse(buf.toString('utf8'));
              if (v && v.id) { await fs.writeJson(VERSION_FILE, v, { spaces: 2 }); local = await readLocalVersion(); }
              break;
            } catch (e) { /* 换下一个源 */ }
          }
          if (local.id === expectedVersionId) break;
        }
        if (local.id === expectedVersionId) updateJobLog(`版本号已补写为 ${local.id}`);
      }
      if (local && local.id && local.id !== expectedVersionId) {
        updateJobSet({ stage: 'error', running: false, ok: false, error: '更新失败，请重试', finishedAt: Date.now() });
        updateJobLog(`❌ 版本号未更新（本地 ${local.id} / 远端 ${expectedVersionId}），判定更新失败`);
        throw new Error('更新失败，请重试');
      }
    } catch (e) {
      if (String(e.message || '') === '更新失败，请重试') throw e;
      /* 读取失败不影响判定 */
    }
  }
  versionCache = { at: 0, data: null };   // 清缓存：下次查版本会重新读远端
  updateJobSet({ stage: 'record' });
  updateJobLog('正在记录版本信息…');
  const updated = [];
  for (const s of sources) {
    let sha = '';
    try { sha = (await fetchLatestCommit(s.repo, s.branch)).sha; } catch (e) { sha = ''; }
    updated.push({ repoUrl: s.repoUrl, branch: s.branch, lastCommit: sha || s.lastCommit || '' });
  }
  try {
    await fs.writeJson(UPDATE_CONFIG_FILE, { sources: updated }, { spaces: 2 });
  } catch (e) { /* ignore */ }

  // 💡 更新完成：自动重启后台，让新代码立刻生效
  updateJobSet({ stage: 'restart', message: '更新完成，正在重启服务…', restarting: true });
  updateJobLog('🔄 正在重启后台服务…');
  scheduleSelfRestart(1500, '更新完成');

  updateJobSet({
    stage: 'done', running: false, ok: true, percent: 100,
    finishedAt: Date.now(), via: applied.via, backup: backup.dir, skipped: failures
  });
  updateJobLog(`✅ 更新完成（来源 ${applied.source.repo.host}）—— 关掉窗口后重新双击桌面快捷方式`);
}

// 启动更新任务（立即返回，前端轮询 /api/update/status）
app.get('/api/update/start', async (req, res) => {
  if (updateJob.running) return res.json({ success: true, job: updateJobSnapshot(), already: true });

  updateJobReset();
  updateJobLog('准备更新…');
  res.json({ success: true, job: updateJobSnapshot() });

  runUpdateFlow().catch((e) => {
    updateJobSet({ running: false, ok: false, error: e.message, stage: 'error', finishedAt: Date.now() });
    updateJobLog('❌ ' + e.message);
  });
});

// 💡 修复接口：不判定版本，直接把本地和远端清单逐个比对，
//    缺的、坏的文件重新下载（.bat 变成 LF 之类的问题就靠它修）
app.post('/api/update/repair', async (req, res) => {
  if (updateJob.running) return res.json({ success: true, job: updateJobSnapshot(), already: true });

  updateJobReset();
  updateJobSet({ repairMode: true });
  updateJobLog('开始修复：正在核对本地文件…');
  res.json({ success: true, job: updateJobSnapshot() });

  runUpdateFlow().catch((e) => {
    updateJobSet({ running: false, ok: false, error: e.message, stage: 'error', finishedAt: Date.now() });
    updateJobLog('❌ ' + e.message);
  });
});

// 🔪 结束残留后台进程（前端「重启后台」会先调这个）
app.post('/api/system/kill-stale', async (req, res) => {
  try {
    const killed = await killStaleServerProcesses();
    res.json({ success: true, killed });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 💡 手动重启后台（更新完自动调用，也可以单独点）
// 💡 手动重启后台（更新完自动调用，也可以单独点）
//    必须带 manual=1：防止刷新页面、误点链接、别的网页 no-cors 请求把服务重启掉
app.get('/api/update/restart', (req, res) => {
  // 💡 只挡「别的网站偷偷发起的请求」，不挡自己的页面：
  //    浏览器会给跨站请求带上 sec-fetch-site: cross-site；
  //    老页面（缓存里没有 manual=1）仍然能正常重启。
  const site = String(req.headers['sec-fetch-site'] || '');
  const manual = String(req.query.manual || '') === '1';
  if (!manual && site === 'cross-site') {
    return res.status(403).json({
      success: false,
      restarting: false,
      error: '拒绝来自其他网站的跨站重启请求'
    });
  }
  console.log('[restart] 来源：用户手动点击');
  const ok = scheduleSelfRestart(400, '手动重启');
  if (!ok) {
    return res.status(500).json({
      success: false,
      restarting: false,
      error: '自动重启失败：无法拉起新进程。请手动结束所有 node.exe 后重新双击「一键启动.vbs」。'
    });
  }
  res.json({ success: true, restarting: true });
});

// 🩺 自检：客户端/前端用它判断「服务到底有没有真的重启过」
app.get('/api/ping', (req, res) => {
  res.json({
    success: true,
    pid: process.pid,
    startedAt: BOOT_T0,
    uptimeSec: Math.round((Date.now() - BOOT_T0) / 1000),
    version: (() => { try { return JSON.parse(fs.readFileSync(VERSION_FILE, 'utf-8')).id || ''; } catch (e) { return ''; } })()
  });
});

// 查询更新进度
app.get('/api/update/status', (req, res) => {
  res.json({ success: true, job: updateJobSnapshot() });
});

// 老的「一次性」更新接口（兼容 .bat 和旧客户端）：跑完整流程再返回
app.get('/api/update/zip', async (req, res) => {
  try {
    if (updateJob.running) {
      const t0 = Date.now();
      while (updateJob.running && Date.now() - t0 < 300000) {
        await new Promise((r) => setTimeout(r, 500));
      }
    } else {
      updateJobReset();
      try {
        await runUpdateFlow();
      } catch (e) {
        updateJobSet({ running: false, ok: false, error: e.message, stage: 'error', finishedAt: Date.now() });
      }
    }

    if (updateJob.ok) {
      return res.json({
        success: true,
        message: `更新完成啦（来源 ${updateJob.source}）✨ 把后台黑色窗口关掉，重新双击桌面上的快捷方式就能用上新版本咯～你的数据都好好留着呢`,
        source: updateJob.source,
        via: updateJob.via,
        backup: updateJob.backup,
        skipped: updateJob.skipped
      });
    }
    return res.status(500).json({ success: false, error: updateJob.error || '更新失败' });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ================= 首页 Markdown 生成器（后台可配置） =================
const HOME_DEFAULTS = {
  // 💡 全新安装的首页从空白开始，不预填作者的「幻想域」内容
  siteTitle: '我的幻想世界',
  siteIcon: '/icon.svg',
  name: '我的幻想世界',
  text: '',
  tagline: '在这里搭起你自己的世界。',
  btn1Text: '',
  btn1Link: '',
  btn2Text: '',
  btn2Link: '',
  features: [],
  modulesTitle: '世界导览',
  modulesLead: '',
  modules: [],
  routesTitle: '入门路线',
  routesLead: '',
  routes: [],
  navEntry: {
    enabled: false,
    icon: '🧭',
    text: '快捷导航中心',
    desc: '',
    link: '/navigation'
  }
};

const HOME_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
function homeEsc(v) {
  return String(v == null ? '' : v).replace(/[&<>"]/g, (c) => HOME_ESCAPES[c]);
}
function yamlEsc(v) {
  return String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildHomeMarkdown(raw) {
  const hd = Object.assign({}, HOME_DEFAULTS, raw || {});

  const acts = [];
  if (String(hd.btn1Text || '').trim()) {
    acts.push(`    - theme: brand\n      text: "${yamlEsc(hd.btn1Text)}"\n      link: "${hd.btn1Link || '#'}"`);
  }
  if (String(hd.btn2Text || '').trim()) {
    acts.push(`    - theme: alt\n      text: "${yamlEsc(hd.btn2Text)}"\n      link: "${hd.btn2Link || '#'}"`);
  }
  const actionsYaml = acts.length ? `  actions:\n${acts.join('\n')}` : '';
  const featYaml = (Array.isArray(hd.features) ? hd.features : [])
    .filter((f) => f && String(f.title || '').trim())
    .map((f) => `  - title: "${yamlEsc(f.title)}"\n    details: "${yamlEsc(f.desc)}"`)
    .join('\n');

  // ---------- 世界导览卡片 ----------
  const modules = (Array.isArray(hd.modules) ? hd.modules : []).filter((m) => m && String(m.title || '').trim());
  const moduleCards = modules.map((m) => [
    `    <a class="home-card" href="${homeEsc(m.href || '#')}">`,
    `      <span class="home-card-icon">${homeEsc(m.icon || '•')}</span>`,
    `      <span class="home-card-body">`,
    `        <span class="home-card-name">${homeEsc(m.title)}</span>`,
    `        <span class="home-card-desc">${homeEsc(m.desc)}</span>`,
    `      </span>`,
    `    </a>`
  ].join('\n')).join('\n');

  const modulesSection = modules.length ? `<section class="home-section">
  <h2 class="home-heading">${homeEsc(hd.modulesTitle || '世界导览')}</h2>
  <p class="home-lead">${homeEsc(hd.modulesLead)}</p>
  <div class="home-grid">
${moduleCards}
  </div>
</section>` : '';

  // ---------- 入门路线 ----------
  const routes = (Array.isArray(hd.routes) ? hd.routes : []).filter((r) => r && String(r.name || '').trim());
  const routeCards = routes.map((r, i) => [
    `    <div class="home-route">`,
    `      <div class="home-route-step">${homeEsc(r.step || String(i + 1).padStart(2, '0'))}</div>`,
    `      <div class="home-route-name">${homeEsc(r.name)}</div>`,
    `      <p class="home-route-desc">${homeEsc(r.desc)}</p>`,
    `      <a class="home-route-link" href="${homeEsc(r.href || '#')}">${homeEsc(r.linkText || '进入 →')}</a>`,
    `    </div>`
  ].join('\n')).join('\n');

  const routesSection = routes.length ? `<section class="home-section">
  <h2 class="home-heading">${homeEsc(hd.routesTitle || '入门路线')}</h2>
  <p class="home-lead">${homeEsc(hd.routesLead)}</p>
  <div class="home-route-grid">
${routeCards}
  </div>
</section>` : '';

  // ---------- 导航页入口（可关闭） ----------
  const ne = Object.assign({}, HOME_DEFAULTS.navEntry, hd.navEntry || {});
  const entryHtml = ne.enabled === false ? '' : `<a class="home-entry" href="${homeEsc(ne.link || '/navigation')}">
  <span class="home-entry-icon">${homeEsc(ne.icon || '🧭')}</span>
  <span class="home-entry-body">
    <span class="home-entry-name">${homeEsc(ne.text || '快捷导航中心')}</span>
    <span class="home-entry-desc">${homeEsc(ne.desc)}</span>
  </span>
  <span class="home-entry-go">进入 →</span>
</a>`;

  const bodyHtml = `
${modulesSection}
${routesSection}
${entryHtml}

<style scoped>
/* ---------- 版式基础 ---------- */
.home-section {
  margin-top: 64px;
}

.home-heading {
  margin: 0 0 8px;
  padding-top: 0;
  border-top: none;
  font-size: 24px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-align: center;
  color: var(--vp-c-text-1);
}

.home-heading .header-anchor {
  display: none;
}

.home-lead {
  margin: 0;
  font-size: 14px;
  line-height: 1.7;
  text-align: center;
  color: var(--vp-c-text-3);
}

/* ---------- 导览卡片 ---------- */
.home-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 16px;
  margin-top: 32px;
}

.home-card {
  display: flex;
  align-items: flex-start;
  gap: 14px;
  padding: 18px 20px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 14px;
  background: var(--vp-c-bg-soft);
  text-decoration: none;
  color: var(--vp-c-text-1);
  transition: transform 0.18s ease, border-color 0.18s ease,
    box-shadow 0.18s ease, background-color 0.18s ease;
}

.home-card:hover {
  transform: translateY(-3px);
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-bg-alt);
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.18);
}

.home-card-icon {
  flex: none;
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  border-radius: 12px;
  background: var(--vp-c-brand-soft);
  font-size: 20px;
  line-height: 1;
}

.home-card-body {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.home-card-name {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--vp-c-text-1);
}

.home-card-desc {
  margin-top: 6px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--vp-c-text-2);
}

/* ---------- 入门路线 ---------- */
.home-route-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 16px;
  margin-top: 32px;
}

.home-route {
  position: relative;
  padding: 20px 22px 18px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 14px;
  background: var(--vp-c-bg-soft);
  transition: border-color 0.18s ease;
}

.home-route:hover {
  border-color: var(--vp-c-brand-1);
}

.home-route-step {
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.16em;
  color: var(--vp-c-brand-1);
}

.home-route-name {
  margin-top: 6px;
  font-size: 15px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.home-route-desc {
  margin: 8px 0 14px;
  font-size: 13px;
  line-height: 1.65;
  color: var(--vp-c-text-2);
}

.home-route-link {
  font-size: 13px;
  font-weight: 500;
  color: var(--vp-c-brand-1);
  text-decoration: none;
}

.home-route-link:hover {
  text-decoration: underline;
}

/* ---------- 导航页入口 ---------- */
.home-entry {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-top: 56px;
  padding: 18px 24px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 14px;
  background: var(--vp-c-bg-soft);
  text-decoration: none;
  color: var(--vp-c-text-1);
  transition: transform 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease;
}

.home-entry:hover {
  transform: translateY(-2px);
  border-color: var(--vp-c-brand-1);
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.18);
}

.home-entry-icon {
  flex: none;
  display: grid;
  place-items: center;
  width: 42px;
  height: 42px;
  border-radius: 12px;
  background: var(--vp-c-brand-soft);
  font-size: 20px;
  line-height: 1;
}

.home-entry-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
}

.home-entry-name {
  font-size: 15px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.home-entry-desc {
  margin-top: 4px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--vp-c-text-2);
}

.home-entry-go {
  flex: none;
  font-size: 13px;
  font-weight: 500;
  color: var(--vp-c-brand-1);
}

@media (max-width: 640px) {
  .home-section {
    margin-top: 48px;
  }
  .home-heading {
    font-size: 20px;
  }
  .home-grid,
  .home-route-grid {
    grid-template-columns: 1fr;
  }
}
</style>
`;

  const fullMd = `---
layout: home
aside: false
outline: false

hero:
  name: "${yamlEsc(hd.name)}"
  text: "${yamlEsc(hd.text)}"
  tagline: "${yamlEsc(hd.tagline)}"
${actionsYaml}
features:
${featYaml}
---
${bodyHtml}`;

  return fullMd;
}

// 生成并写入 website/docs/index.md
app.post('/api/generate-index-md', async (req, res) => {
  try {
    const configPath = path.join(PUBLIC_DIR, 'home-config.json');
    const hd = fs.existsSync(configPath) ? await fs.readJson(configPath) : {};
    const fullMd = buildHomeMarkdown(hd);
    await fs.writeFile(path.join(DOCS_DIR, 'index.md'), fullMd, 'utf-8');
    return res.json({ success: true, msg: 'index.md 已由后端自动生成写入磁盘' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 按当前配置返回首页源码（后台「复制源码」用，不写盘）
app.post('/api/home-source', (req, res) => {
  try {
    const hd = (req.body && req.body.config) ? req.body.config : {};
    return res.json({ success: true, markdown: buildHomeMarkdown(hd) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});


// 启动服务
// 💡 端口重试：自动重启时新旧进程会短暂抢同一个端口，抢不到就等一会儿再试
// ================= 🔪 清理残留进程 =================
// 💡 场景：更新完文件、点「重启」却没生效 —— 因为还有一个旧的 node 进程占着端口。
//    这里自动找出「跑着 server.js 但不是当前进程」的 node，结束掉。

function listPidsOnPort(port) {
  return new Promise((resolve) => {
    try {
      require('child_process').exec('netstat -ano', { windowsHide: true, maxBuffer: 1024 * 1024 * 4 }, (err, stdout) => {
        if (err || !stdout) return resolve([]);
        const pids = new Set();
        for (const line of String(stdout).split('\n')) {
          if (!line.includes(':' + port) || !/LISTENING/i.test(line)) continue;
          const parts = line.trim().split(/\s+/);
          const pid = parts[parts.length - 1];
          if (/^\d+$/.test(pid) && pid !== '0') pids.add(Number(pid));
        }
        resolve([...pids]);
      });
    } catch (e) { resolve([]); }
  });
}

function getProcessCmdline(pid) {
  // 💡 用 wmic 取命令行最简单（没有引号转义地狱），新系统没有 wmic 时退回 PowerShell -EncodedCommand
  return new Promise((resolve) => {
    const cp = require('child_process');
    const tryWmic = () => {
      cp.exec(`wmic process where processid=${pid} get CommandLine /value`, { windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        if (!err && stdout && /CommandLine=/i.test(stdout)) {
          const line = String(stdout).split('\r\n').find((l) => /^CommandLine=/i.test(l.trim()));
          return resolve(line ? line.replace(/^CommandLine=/i, '').trim() : String(stdout).trim());
        }
        tryPowerShell();
      });
    };
    const tryPowerShell = () => {
      try {
        const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $p.CommandLine }`;
        const b64 = Buffer.from(script, 'utf16le').toString('base64');
        cp.exec(`powershell -NoProfile -NonInteractive -EncodedCommand ${b64}`, { windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
          if (err || !stdout) return resolve('');
          resolve(String(stdout).trim());
        });
      } catch (e) { resolve(''); }
    };
    tryWmic();
  });
}

// 结束「跑 server.js 的其它 node 进程」；返回被杀掉的 PID 列表
async function killStaleServerProcesses() {
  if (process.platform !== 'win32') return [];
  const killed = [];
  const pids = await listPidsOnPort(3001);
  for (const pid of pids) {
    if (pid === process.pid) continue;
    const info = await getProcessCmdline(pid);
    if (!info) continue;
    const lower = info.toLowerCase();
    if (!lower.includes('node')) continue;
    if (!lower.includes('server.js')) continue;
    await new Promise((resolve) => {
      require('child_process').exec(`taskkill /F /PID ${pid}`, { windowsHide: true }, (err) => {
        if (!err) {
          killed.push(pid);
          console.log(`[cleanup] 已结束残留进程 PID=${pid}`);
        }
        resolve();
      });
    });
  }
  if (killed.length) {
    // 等端口真正释放，最多 3 秒
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const left = await listPidsOnPort(3001);
      if (!left.some((x) => x !== process.pid)) break;
    }
  }
  return killed;
}

function listenWithRetry(port, retries = 60) {
  // 💡 防火墙：仅本机绑 127.0.0.1；对外开放绑 '::'（双栈，IPv4 与 IPv6 都能连）
  //    校园网经常只有 IPv6，绑 0.0.0.0 的话手机就连不上
  const bindHost = firewallConfig.localOnly ? '127.0.0.1' : '::';
  const server = app.listen(port, bindHost);
  server.once('listening', () => { onListening(); });
  server.once('error', async (err) => {
    if (err && err.code === 'EADDRINUSE' && retries > 0) {
      // 💡 第一次遇到占用时先清理旧实例，避免"永远是老代码在服务"
      if (retries === 60) {
        console.log('[boot] 端口被占用，尝试结束残留的旧进程…');
        const killed = await killStaleServerProcesses();
        if (killed.length) console.log('[boot] 已清理 ' + killed.length + ' 个旧进程');
      }
      setTimeout(() => listenWithRetry(port, retries - 1), 500);
      return;
    }
    console.log('[boot] 监听失败：' + (err && err.message));
    process.exit(1);
  });
}

listenWithRetry(3001);

function onListening() {
  const bootMs = Date.now() - BOOT_T0;
  console.log('=================================');
  console.log('SUCCESS! Server is running on port 3001');
  console.log('URL: http://localhost:3001');
  console.log(`[boot] 端口就绪，用时 ${bootMs}ms`);
  console.log('=================================');

  // 💡 下面这些是「清理/加固」性质的工作，跟对外服务无关：
  //    放到 1.5 秒后再做，避免它们（尤其是 git 子进程）拖慢启动观感
  setTimeout(() => {

  // 🛟 数据安全：启动后拍一份快照，之后每 30 分钟一份（最多保留 10 份）
  (async () => {
    try {
      await snapshotAll('boot');
      console.log('[backup] 启动快照完成');
    } catch (e) { console.log('[backup] 启动快照失败：' + e.message); }

    const timer = setInterval(async () => {
      try {
        const id = await snapshotAll('auto');
        console.log('[backup] 定时快照 ' + id);
      } catch (e) { console.log('[backup] 定时快照失败：' + e.message); }
    }, 30 * 60 * 1000);
    timer.unref();
  })();

  // 💡 启动时自动清理：把 .git/config 里历史遗留的明文 Token 换成干净地址
  (async () => {
    try {
      if (!fs.existsSync(GIT_CONFIG_FILE)) return;
      const cfg = await fs.readJson(GIT_CONFIG_FILE);
      const clean = cleanGitUrl(cfg.repoUrl);
      if (!clean) return;
      const runCmd = (cmd) => new Promise((resolve) => {
        exec(cmd, { cwd: __dirname }, (error, stdout, stderr) => {
          resolve({ success: !error, output: String(stdout || stderr || '') });
        });
      });
      const cur = await runCmd('git remote get-url origin');
      const curUrl = String(cur.output || '').trim();
      if (cur.success && curUrl && curUrl !== clean) {
        await runCmd(`git remote set-url origin "${clean}"`);
        console.log('[SECURITY] 已从 origin 远程地址中移除明文 Token');
        console.log('[SECURITY] origin =', clean);
      }
    } catch (e) { /* 静默：清理失败不影响启动 */ }
  })();

  // 💡 启动时清理历史遗留的 update*.zip（以前下载失败留下的 0 字节残骸，
  //    有些会被句柄锁住导致删不掉，能删就删，删不掉也不影响新的更新流程）
  (async () => {
    try {
      const files = await fs.readdir(__dirname);
      let removed = 0;
      for (const f of files) {
        if (/^update[\s\S]*\.zip$/i.test(f)) {
          try { await fs.remove(path.join(__dirname, f)); removed++; } catch (e) { /* 被锁住，跳过 */ }
        }
      }
      if (removed) console.log(`[CLEANUP] 已清理 ${removed} 个残留的 update*.zip`);
    } catch (e) { /* ignore */ }
  })();
  }, 1500);
}
// ================= 💡 兜底：缺少首页文件时自动生成 =================
// 全新安装的目录里没有 website/docs/index.md（首页属于各人自定义，不在更新清单里），
// 缺了它 VitePress 访问 / 会直接 404。启动时发现缺失就按空白模板补一份。
// 💡 启动时把更新备份目录设成隐藏：老版本创建的备份也要隐藏掉
function hideUpdateBackup() {
  if (process.platform !== 'win32') return;
  try {
    const dir = path.join(__dirname, '.update_backup');
    if (fs.existsSync(dir)) exec(`attrib +H "${dir}"`, { windowsHide: true }, () => {});
  } catch (e) { /* ignore */ }
}

async function ensureHomeIndex() {
  const f = path.join(DOCS_DIR, 'index.md');
  try {
    if (fs.existsSync(f)) return;
    await fs.writeFile(f, buildHomeMarkdown({}), 'utf-8');
    console.log('[init] 缺少 website/docs/index.md，已生成空白首页');
  } catch (e) {
    console.log('[init] 生成默认首页失败：' + e.message);
  }
}
hideUpdateBackup();
ensureHomeIndex();
// 💡 启动时清理历史 bug 留下的畸形页面：website/docs/**/xxx.html.md
//    （早期版本把 /plugin/xxx.html 当成前台路由，生成了 map.html.md 之类的文件）
async function cleanupBrokenPages() {
  const docsDir = path.join(__dirname, 'website', 'docs');
  const removed = [];
  const walk = async (dir) => {
    let entries = [];
    try { entries = await fs.readdir(dir); } catch (e) { return; }
    for (const name of entries) {
      if (name.startsWith('.')) continue;
      const full = path.join(dir, name);
      let st; try { st = await fs.stat(full); } catch (e) { continue; }
      if (st.isDirectory()) {
        await walk(full);
        // 💡 只清理垃圾目录（plugin / __pycache__ 这类），绝不动用户自己建的空分类
        const junkName = ['plugin', '__pycache__', 'node_modules'].includes(name);
        if (junkName) {
          try {
            const left = await fs.readdir(full);
            if (!left.length) await fs.remove(full);
          } catch (e) { /* ignore */ }
        }
      } else if (/\.html?\.md$/i.test(name)) {
        try { await fs.remove(full); removed.push(path.relative(docsDir, full)); } catch (e) { /* ignore */ }
      }
    }
  };
  await walk(docsDir);
  if (removed.length) console.log('[init] 已清理畸形页面：' + removed.join(', '));
}
cleanupBrokenPages();
// 💡 前台侧边栏是 VitePress 启动时扫描 docs 生成的快照：
//    后台新建/删除分类后，不重启前台就看不到。
//    这里每 5 秒比对一次 docs 的结构签名，结构变了就"碰一下" config.mjs 的修改时间，
//    触发 VitePress 自己的「配置变更 → 重启」机制，侧边栏随之重建。
//    （不用 fs.watch：Windows 上句柄不持有会被 GC 回收，反而时灵时不灵）
function watchDocsStructure() {
  const docsDir = path.join(__dirname, 'website', 'docs');
  const configFile = path.join(__dirname, 'website', '.vitepress', 'config.mjs');
  const IGNORE_ROOT = ['public', 'assets', 'components', 'node_modules', '.vitepress'];

  const signature = () => {
    const out = [];
    const walk = (dir, prefix) => {
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const e of ents) {
        if (e.name.startsWith('.')) continue;
        if (!prefix && IGNORE_ROOT.includes(e.name)) continue;
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.isDirectory()) {
          out.push('D:' + rel);
          walk(path.join(dir, e.name), rel);
        } else if (/\.md$/i.test(e.name)) {
          out.push('F:' + rel);
        }
      }
    };
    walk(docsDir, '');
    return out.sort().join('|');
  };

  let last = signature();
  setInterval(() => {
    let now = '';
    try { now = signature(); } catch (e) { return; }
    if (now === last) return;
    last = now;
    try {
      fs.utimes(configFile, new Date(), new Date(), () => {});
      console.log('[sidebar] docs 结构变化，已通知前台重建侧边栏');
    } catch (e) { /* ignore */ }
  }, 5000);
}
watchDocsStructure();