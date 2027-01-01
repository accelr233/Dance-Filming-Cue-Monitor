const express = require('express');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');

const app = express();
app.set('trust proxy', 1);
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  transports: ['websocket'],
  pingTimeout: 60000,
  pingInterval: 25000
});

// Serve static files from current directory
app.use(express.static(__dirname));

// Keep-alive endpoint (prevents Render free tier from sleeping)
app.get('/ping', (req, res) => res.send('ok'));

// Health / environment diagnostics (helps verify Cloud Run Dockerfile deployment)
app.get('/api/health', (req, res) => {
  const ytdlpBin = resolveYtDlpBin();
  res.json({
    ok: true,
    node: process.version,
    ytdlpBin,
    ytdlpFileExists: fs.existsSync('/usr/local/bin/yt-dlp'),
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
    hasMongoUri: Boolean(process.env.MONGODB_URI),
    hasAdminKey: Boolean(process.env.ADMIN_KEY),
    hasGcsBucket: Boolean(process.env.GCS_BUCKET),
    gcsBucket: process.env.GCS_BUCKET || '',
    mongoReadyState: mongoose.connection.readyState,
    mongoLastError
  });
});

// POST /api/admin/verify — verify admin key before unlocking admin UI
app.post('/api/admin/verify', adminOnly, (req, res) => {
  res.json({ ok: true });
});

// ── Lyrics Auto-Fetch API (LRCLIB primary + NetEase fallback) ────────────────
async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) throw new Error(`上游返回 HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// GET /api/lyrics/search?q=keyword&source=lrclib|netease
app.get('/api/lyrics/search', async (req, res) => {
  const q = (req.query.q || '').trim();
  const source = (req.query.source || 'lrclib').toLowerCase();
  if (!q) return res.status(400).json({ error: '请输入歌名或歌手关键词' });

  try {
    if (source === 'netease') {
      const url = `https://music.163.com/api/search/get/web?s=${encodeURIComponent(q)}&type=1&limit=15`;
      const data = await fetchJsonWithTimeout(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Referer': 'https://music.163.com/'
        }
      });
      const songs = data?.result?.songs || [];
      const results = songs.map(s => ({
        id: String(s.id),
        source: 'netease',
        title: s.name || '',
        artist: (s.artists || []).map(a => a.name).join(' / '),
        album: s.album?.name || '',
        duration: Math.round((s.duration || 0) / 1000),
        hasSynced: true,
        syncedLyrics: ''
      }));
      return res.json(results);
    }

    // Default: LRCLIB
    const url = `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`;
    const items = await fetchJsonWithTimeout(url, {
      headers: { 'User-Agent': 'DanceFilmingCueMonitor/2.0 (https://lrclib.net)' }
    });
    const results = (Array.isArray(items) ? items : [])
      .map(item => ({
        id: String(item.id),
        source: 'lrclib',
        title: item.trackName || item.name || '',
        artist: item.artistName || '',
        album: item.albumName || '',
        duration: Math.round(item.duration || 0),
        hasSynced: Boolean(item.syncedLyrics),
        syncedLyrics: item.syncedLyrics || ''
      }))
      .sort((a, b) => Number(b.hasSynced) - Number(a.hasSynced))
      .slice(0, 20);
    res.json(results);
  } catch (e) {
    res.status(502).json({ error: `歌词搜索失败：${e.message || '网络异常'}` });
  }
});

// GET /api/lyrics/netease/:id — fetch LRC for a specific NetEase song ID
app.get('/api/lyrics/netease/:id', async (req, res) => {
  const id = String(req.params.id || '').replace(/[^0-9]/g, '');
  if (!id) return res.status(400).json({ error: '无效的歌曲 ID' });
  try {
    const url = `https://music.163.com/api/song/lyric?id=${id}&lv=1&kv=1&tv=-1`;
    const data = await fetchJsonWithTimeout(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Referer': 'https://music.163.com/'
      }
    });
    const syncedLyrics = data?.lrc?.lyric || '';
    if (!syncedLyrics) return res.status(404).json({ error: '该歌曲暂无带时间轴的歌词' });
    res.json({ syncedLyrics });
  } catch (e) {
    res.status(502).json({ error: `获取网易云歌词失败：${e.message || '网络异常'}` });
  }
});

// ── Video Extraction (yt-dlp) & AI Shot Analysis (Gemini) ──────────────────────
function resolveYtDlpBin() {
  if (process.env.YTDLP_BIN) return process.env.YTDLP_BIN;
  if (fs.existsSync('/usr/local/bin/yt-dlp')) return '/usr/local/bin/yt-dlp';
  return 'yt-dlp';
}

function runYtDlp(args, cwd) {
  return new Promise((resolve, reject) => {
    const bin = resolveYtDlpBin();
    execFile(bin, args, { cwd, timeout: 120000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === 'ENOENT') {
          return reject(new Error(`服务器未找到 yt-dlp（尝试路径: ${bin}），说明当前运行的容器不是用 Dockerfile 构建的`));
        }
        const msg = (stderr || err.message || '').trim().split('\n').slice(-2).join(' ');
        return reject(new Error(msg || '视频提取失败'));
      }
      resolve({ stdout, stderr });
    });
  });
}

// POST /api/video/fetch  { url } -> streams compact MP4 back to browser for local caching
app.post('/api/video/fetch', async (req, res) => {
  const rawUrl = String(req.body?.url || '').trim();
  if (!rawUrl) return res.status(400).json({ error: '请先粘贴 YouTube 或 B站视频链接' });

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('bad protocol');
  } catch {
    return res.status(400).json({ error: '无效的视频链接格式' });
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuevid-'));
  const cleanup = () => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  };

  try {
    const host = parsedUrl.hostname.toLowerCase();
    const isBilibili = host.includes('bilibili.com') || host.includes('b23.tv');
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

    const args = [
      '--no-playlist',
      '--no-warnings',
      '--retries', '3',
      '--fragment-retries', '3',
      '--max-filesize', '80M',
      '--user-agent', ua,
      '-f', 'best[height<=480][ext=mp4]/bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[height<=480]/best',
      '--merge-output-format', 'mp4',
      '--print-to-file', 'title', 'title.txt',
      '-o', 'video.%(ext)s'
    ];

    if (isBilibili) {
      // Workaround for Bilibili CDN HTTP 567 error on cloud servers
      args.push('--add-headers', 'Range:bytes=0-');
      args.push('--add-headers', 'Referer:https://www.bilibili.com/');
    }

    args.push('--', parsedUrl.toString());

    await runYtDlp(args, tmpDir);

    const files = fs.readdirSync(tmpDir).filter(f => f.startsWith('video.') && !f.endsWith('.part'));
    if (!files.length) throw new Error('未能提取到视频文件（可能视频过大超过 80MB 或需要登录）');

    const videoPath = path.join(tmpDir, files[0]);
    const stat = fs.statSync(videoPath);
    let title = '舞蹈视频';
    const titlePath = path.join(tmpDir, 'title.txt');
    if (fs.existsSync(titlePath)) {
      title = fs.readFileSync(titlePath, 'utf8').trim() || title;
    }

    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('X-Video-Title', encodeURIComponent(title));
    res.setHeader('Access-Control-Expose-Headers', 'X-Video-Title');

    const stream = fs.createReadStream(videoPath);
    stream.on('error', () => { cleanup(); if (!res.headersSent) res.status(500).end(); });
    res.on('finish', cleanup);
    res.on('close', cleanup);
    stream.pipe(res);
  } catch (e) {
    cleanup();
    if (!res.headersSent) {
      const host = parsedUrl.hostname.toLowerCase();
      const isYouTube = host.includes('youtube.com') || host.includes('youtu.be');
      if (isYouTube && /Sign in to confirm|bot|cookies/i.test(e.message || '')) {
        return res.status(422).json({
          code: 'YOUTUBE_BOT_CHECK',
          youtubeUrl: parsedUrl.toString(),
          error: 'YouTube 拦截了云服务器下载，将自动切换为 YouTube 直连分析模式'
        });
      }
      res.status(502).json({ error: `视频提取失败：${e.message}` });
    }
  }
});

const STORYBOARD_PROMPT = [
  '你是一名专业的舞蹈翻拍现场摄影指导。请仔细观看整段舞蹈视频，为「单机位摄影师实拍提词器」生成精炼、可实操的拍摄分镜时间轴（不要做成逐秒剪辑切镜表）。',
  '请严格输出合法的 JSON 对象，格式如下（不要输出任何 Markdown 代码块或多余解释）：',
  '{',
  '  "dancers": [',
  '    { "id": "A·白衣长发", "desc": "白色上衣、长直发（仅用于识别的外观特征）" }',
  '  ],',
  '  "shots": [',
  '    {',
  '      "start": 0.0,',
  '      "end": 5.0,',
  '      "subject": "全员",',
  '      "framing": "全景",',
  '      "movement": "由远到近稍微推进→全景定机"',
  '    },',
  '    {',
  '      "start": 5.0,',
  '      "end": 9.0,',
  '      "subject": "A·白衣长发",',
  '      "framing": "特写",',
  '      "movement": "由远到近推到半身→自由半身游机"' ,
  '    }',
  '  ]',
  '}',
  '严格要求：',
  '1. 【先识别固定人物】先在 dancers 数组中列出视频里所有舞者，每人分配一个唯一且固定的短代号，格式为「字母·外观特征」（如 A·白衣长发、B·黑卫衣短发、C·红裙马尾）。禁止使用「左/中/右/前/后/C位」等会随走位变化的词，确保同一个人从头到尾代号 100% 一致，方便后续一键分组替换成真实舞者名字。',
  '2. 【统一 subject 格式】每条 shot 的 subject 只能填以下三种之一：「全员」、单个舞者代号（如「A·白衣长发」）、或多人组合（按字母顺序用顿号连接，如「A·白衣长发、B·黑卫衣短发」）。',
  '3. 【绝不遗漏人物切换】从 0 秒一直完整分析到视频结尾，只要拍摄主体（人或组合）发生切换——哪怕只有 0.8～1 秒的单人特写或副歌快速轮切——都必须准确标出 start/end 并单独记录，严禁为了减少条数而跳过任何舞者的镜头！',
  '4. 【仅合并连续同一主体】只有当连续一段时间内都在拍同一个人或同一组人时，才合并为一条分镜，并在 framing 写主要景别（全景/全身/半身/近景/特写/半身特写），在 movement 里按时间顺序写清运镜轨迹。',
  '5. 【仅过滤无关画面】忽略「观众」「台下」「纯舞台空镜/灯光」这类非舞者镜头，不要让它们打断前后同一主体的连续拍摄。',
  '6. 【时间与文字规范】start 和 end 为数字（单位：秒，保留1位小数），按从小到大连续排列覆盖全曲。framing 与 movement 简洁精准，方便摄影师现场扫视。'
].join('\n');

const IGNORED_SUBJECT_RE = /^(观众|台下|观众席|空镜|舞台空镜|灯光|片头|片尾|字幕)$/;

function mergeCameraMoves(camA, camB) {
  const moves = [];
  for (const raw of [camA, camB]) {
    const parts = String(raw || '')
      .split(/[→\->,，、]+/)
      .map(s => s.trim())
      .filter(Boolean);
    for (const p of parts) {
      if (moves[moves.length - 1] !== p) moves.push(p);
    }
  }
  return moves.join('→');
}

function parseGeminiShots(genJson) {
  const rawText = genJson?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
  const parsed = JSON.parse(cleaned);
  const rawShots = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.shots) ? parsed.shots : []);
  const sorted = rawShots
    .map(s => {
      const start = Math.max(0, Math.round((Number(s.start ?? s.time) || 0) * 10) / 10);
      const endRaw = Number(s.end);
      const end = Number.isFinite(endRaw) && endRaw > start ? Math.round(endRaw * 10) / 10 : null;
      const subject = String(s.subject || s.title || '').trim();
      const framing = String(s.framing || '').trim();
      const movement = String(s.movement || s.camera || '').trim();
      return { time: start, start, end, subject, framing, movement, camera: movement };
    })
    .filter(s => (s.subject || s.framing || s.movement) && !IGNORED_SUBJECT_RE.test(s.subject))
    .sort((a, b) => a.start - b.start);

  // Merge consecutive shots with the same subject into a single filming segment
  const merged = [];
  for (const shot of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && prev.subject && prev.subject === shot.subject) {
      prev.movement = mergeCameraMoves(prev.movement, shot.movement);
      prev.camera = prev.movement;
      if (shot.end && (!prev.end || shot.end > prev.end)) prev.end = shot.end;
      if (!prev.framing && shot.framing) prev.framing = shot.framing;
    } else {
      merged.push({ ...shot });
    }
  }

  return merged.map((s, i) => ({
    ...s,
    id: `shot-${i + 1}`,
    index: i + 1,
    end: s.end ?? (merged[i + 1] ? merged[i + 1].start : Math.round((s.start + 3) * 10) / 10)
  }));
}

const ALLOWED_GEMINI_MODELS = new Set([
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-3.5-flash-lite'
]);

function resolveGeminiModel(requested) {
  const m = String(requested || '').trim();
  if (m && ALLOWED_GEMINI_MODELS.has(m)) return m;
  return (process.env.GEMINI_MODEL || 'gemini-4-hydrogen').trim();
}

function resolveVideoFps(requested) {
  const n = Number(requested);
  if (n === 1 || n === 2) return n;
  return 2;
}

// ── AI Access Key Quota Guard (default 10 uses per key, Admin unlimited) ────
let aiKeysMemory = [];
const inFlightAiKeys = new Set();

function isValidAdminHeader(req) {
  const expected = process.env.ADMIN_KEY;
  return Boolean(expected && req.headers['x-admin-key'] === expected);
}

function generateAiKeyCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const seg = (n) => Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  return `ACC-${seg(4)}-${seg(4)}`;
}

async function readAiKeys() {
  try {
    if (getGcsBucket()) {
      const list = await gcsReadJson('data/ai-keys.json', []);
      if (Array.isArray(list)) {
        aiKeysMemory = list;
        return list;
      }
    }
    if (mongoose.connection.readyState === 1) {
      const doc = await mongoose.connection.db.collection('configs').findOne({ key: 'ai-keys' });
      if (Array.isArray(doc?.items)) {
        aiKeysMemory = doc.items;
        return doc.items;
      }
    }
  } catch (e) {
    console.warn('readAiKeys:', e.message);
  }
  return aiKeysMemory;
}

async function writeAiKeys(list) {
  aiKeysMemory = list;
  if (getGcsBucket()) {
    await gcsWriteJson('data/ai-keys.json', list);
    return;
  }
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.db.collection('configs').updateOne(
      { key: 'ai-keys' },
      { $set: { key: 'ai-keys', items: list, updatedAt: new Date() } },
      { upsert: true }
    );
  }
}

async function verifyAndLockAiAccess(req) {
  if (isValidAdminHeader(req)) {
    return { ok: true, isAdmin: true };
  }
  const rawCode = String(req.headers['x-ai-key'] || req.body?.aiKey || req.query?.aiKey || '').trim().toUpperCase();
  if (!rawCode) {
    return {
      ok: false,
      status: 401,
      error: '请先输入 AI 体验码（请联系 Accelr 获取，每个体验码可用 10 次）'
    };
  }
  const keys = await readAiKeys();
  const entry = keys.find(k => String(k.code || '').toUpperCase() === rawCode);
  if (!entry) {
    return {
      ok: false,
      status: 403,
      error: 'AI 体验码无效，请核对后重试或联系 Accelr 获取'
    };
  }
  const maxUses = Math.max(1, Number(entry.maxUses) || 10);
  const usedCount = Math.max(0, Number(entry.usedCount) || 0);
  if (usedCount >= maxUses) {
    return {
      ok: false,
      status: 429,
      error: `该 AI 体验码的 ${maxUses} 次额度已用完，请联系 Accelr 获取新码`
    };
  }
  if (inFlightAiKeys.has(entry.code)) {
    return {
      ok: false,
      status: 429,
      error: '该体验码正在分析中，请等待本次完成后再试'
    };
  }
  inFlightAiKeys.add(entry.code);
  return { ok: true, isAdmin: false, code: entry.code, maxUses, usedCount };
}

async function consumeAiKeyUse(code) {
  const keys = await readAiKeys();
  const idx = keys.findIndex(k => k.code === code);
  if (idx < 0) return { remainingUses: 0, maxUses: 10, usedCount: 10 };
  const cur = keys[idx];
  const maxUses = Math.max(1, Number(cur.maxUses) || 10);
  const usedCount = Math.min(maxUses, (Number(cur.usedCount) || 0) + 1);
  keys[idx] = { ...cur, maxUses, usedCount, lastUsedAt: new Date().toISOString() };
  await writeAiKeys(keys);
  return { remainingUses: Math.max(0, maxUses - usedCount), maxUses, usedCount };
}

// POST /api/video/analyze-url  { url, model?, fps? } -> Gemini direct YouTube URL analysis (zero download!)
app.post('/api/video/analyze-url', async (req, res) => {
  const auth = await verifyAndLockAiAccess(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

  const apiKey = (process.env.GEMINI_API_KEY || req.headers['x-gemini-key'] || '').trim();
  if (!apiKey) {
    if (auth.code) inFlightAiKeys.delete(auth.code);
    return res.status(503).json({
      error: '服务器未配置 GEMINI_API_KEY 环境变量'
    });
  }
  const rawUrl = String(req.body?.url || '').trim();
  if (!rawUrl) {
    if (auth.code) inFlightAiKeys.delete(auth.code);
    return res.status(400).json({ error: '缺少视频链接' });
  }

  const model = resolveGeminiModel(req.body?.model);
  const fps = resolveVideoFps(req.body?.fps);

  try {
    const genRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              {
                file_data: { mime_type: 'video/mp4', file_uri: rawUrl },
                video_metadata: { fps }
              },
              { text: STORYBOARD_PROMPT }
            ]
          }],
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.2
          }
        })
      }
    );
    if (!genRes.ok) {
      const errText = await genRes.text();
      throw new Error(`Gemini 分析失败 (${genRes.status}): ${errText.slice(0, 200)}`);
    }
    const genJson = await genRes.json();
    const shots = parseGeminiShots(genJson);
    let quota = { isAdmin: true };
    if (!auth.isAdmin && auth.code) {
      quota = { isAdmin: false, ...(await consumeAiKeyUse(auth.code)) };
    }
    res.json({ shots, ...quota });
  } catch (e) {
    res.status(502).json({ error: e.message || 'AI 分镜分析失败' });
  } finally {
    if (auth.code) inFlightAiKeys.delete(auth.code);
  }
});

// POST /api/video/analyze  (raw video/* body) -> Gemini storyboard JSON
app.post(
  '/api/video/analyze',
  express.raw({ type: ['video/*', 'application/octet-stream'], limit: '80mb' }),
  async (req, res) => {
    const auth = await verifyAndLockAiAccess(req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    const apiKey = (process.env.GEMINI_API_KEY || req.headers['x-gemini-key'] || '').trim();
    if (!apiKey) {
      if (auth.code) inFlightAiKeys.delete(auth.code);
      return res.status(503).json({
        error: '服务器未配置 GEMINI_API_KEY 环境变量（请在 Cloud Run 环境变量中配置你的 Gemini API Key）'
      });
    }

    const videoBuf = req.body;
    if (!Buffer.isBuffer(videoBuf) || !videoBuf.length) {
      if (auth.code) inFlightAiKeys.delete(auth.code);
      return res.status(400).json({ error: '未收到视频数据' });
    }

    const mimeType = (req.headers['content-type'] || 'video/mp4').split(';')[0].trim();
    let uploadedFileName = null;

    try {
      // 1. Start Gemini Files API resumable upload
      const startRes = await fetch(
        `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: {
            'X-Goog-Upload-Protocol': 'resumable',
            'X-Goog-Upload-Command': 'start',
            'X-Goog-Upload-Header-Content-Length': String(videoBuf.length),
            'X-Goog-Upload-Header-Content-Type': mimeType,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ file: { display_name: 'dance-cue-video' } })
        }
      );
      if (!startRes.ok) {
        const errText = await startRes.text();
        throw new Error(`Gemini 上传初始化失败 (${startRes.status}): ${errText.slice(0, 160)}`);
      }
      const uploadUrl = startRes.headers.get('x-goog-upload-url');
      if (!uploadUrl) throw new Error('未获取到 Gemini 上传地址');

      // 2. Upload video bytes
      const upRes = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          'Content-Length': String(videoBuf.length),
          'X-Goog-Upload-Offset': '0',
          'X-Goog-Upload-Command': 'upload, finalize'
        },
        body: videoBuf
      });
      if (!upRes.ok) {
        const errText = await upRes.text();
        throw new Error(`Gemini 上传视频失败 (${upRes.status}): ${errText.slice(0, 160)}`);
      }
      const upJson = await upRes.json();
      let fileObj = upJson.file;
      if (!fileObj?.name || !fileObj?.uri) throw new Error('Gemini 返回文件信息异常');
      uploadedFileName = fileObj.name;

      // 3. Poll until file processing is ACTIVE
      const deadline = Date.now() + 90000;
      while (fileObj.state === 'PROCESSING') {
        if (Date.now() > deadline) throw new Error('Gemini 视频处理超时，请重试');
        await new Promise(r => setTimeout(r, 2000));
        const checkRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/${fileObj.name}?key=${encodeURIComponent(apiKey)}`
        );
        if (!checkRes.ok) throw new Error(`检查视频处理状态失败 (${checkRes.status})`);
        fileObj = await checkRes.json();
      }
      if (fileObj.state === 'FAILED') throw new Error('Gemini 无法解析该视频格式');

      // 4. Ask Gemini to analyze dance shots & camera movements (reusing shared prompt & merger)
      const model = resolveGeminiModel(req.query?.model || req.headers['x-gemini-model']);
      const fps = resolveVideoFps(req.query?.fps || req.headers['x-gemini-fps']);
      const genRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                {
                  file_data: { mime_type: fileObj.mimeType || mimeType, file_uri: fileObj.uri },
                  video_metadata: { fps }
                },
                { text: STORYBOARD_PROMPT }
              ]
            }],
            generationConfig: {
              responseMimeType: 'application/json',
              temperature: 0.2
            }
          })
        }
      );

      if (!genRes.ok) {
        const errText = await genRes.text();
        throw new Error(`Gemini 分析失败 (${genRes.status}): ${errText.slice(0, 200)}`);
      }

      const genJson = await genRes.json();
      const shots = parseGeminiShots(genJson);
      let quota = { isAdmin: true };
      if (!auth.isAdmin && auth.code) {
        quota = { isAdmin: false, ...(await consumeAiKeyUse(auth.code)) };
      }
      res.json({ shots, ...quota });
    } catch (e) {
      res.status(502).json({ error: e.message || 'AI 分镜分析失败' });
    } finally {
      if (auth.code) inFlightAiKeys.delete(auth.code);
      if (uploadedFileName) {
        fetch(
          `https://generativelanguage.googleapis.com/v1beta/${uploadedFileName}?key=${encodeURIComponent(apiKey)}`,
          { method: 'DELETE' }
        ).catch(() => {});
      }
    }
  }
);

// ── MongoDB ─────────────────────────────────────────────────────────────────
let mongoLastError = '';

function connectMongo() {
  if (!process.env.MONGODB_URI) {
    mongoLastError = 'MONGODB_URI 环境变量未设置';
    console.warn('MONGODB_URI not set — song library & works API disabled');
    return;
  }
  mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 })
    .then(() => {
      mongoLastError = '';
      console.log('MongoDB connected');
    })
    .catch(err => {
      mongoLastError = err.message || String(err);
      console.error('MongoDB connection error:', err);
    });
}
connectMongo();

const versionSchema = new mongoose.Schema({
  choreographer: { type: String, default: '' }, // 振付
  label:         { type: String, default: '' }, // 版本标签
  cues:          { type: String, default: '' }, // 提示词文本
  createdAt:     { type: Date, default: Date.now },
  updatedAt:     { type: Date, default: Date.now }
});

const songSchema = new mongoose.Schema({
  title:     { type: String, required: true },  // 歌名（搜索用）
  artist:    { type: String, default: '' },      // 歌手
  createdAt: { type: Date, default: Date.now },
  versions:  [versionSchema]
});

const Song = mongoose.model('Song', songSchema);

const workSchema = new mongoose.Schema({
  titleZh:      { type: String, required: true },
  titleJa:      { type: String, default: '' },
  creditZh:     { type: String, default: '' },
  creditJa:     { type: String, default: '' },
  category:     { type: String, default: 'K-pop' },
  tagsZh:       { type: [String], default: [] },
  tagsJa:       { type: [String], default: [] },
  bilibiliBvid: { type: String, default: '' },
  mp4Url:       { type: String, default: '' },
  posterUrl:    { type: String, default: '' },
  url:          { type: String, default: 'https://space.bilibili.com/294744' },
  order:        { type: Number, default: 100 },
  createdAt:    { type: Date, default: Date.now }
});

const Work = mongoose.model('Work', workSchema);

const profileSchema = new mongoose.Schema({
  key:       { type: String, unique: true, default: 'main' },
  nameZh:    { type: String, default: '' },
  nameJa:    { type: String, default: '' },
  roleZh:    { type: String, default: '' },
  roleJa:    { type: String, default: '' },
  bioZh:     { type: String, default: '' },
  bioJa:     { type: String, default: '' },
  statusZh:  { type: String, default: '' },
  statusJa:  { type: String, default: '' },
  wechatId:  { type: String, default: '' },
  updatedAt: { type: Date, default: Date.now }
});
const Profile = mongoose.model('Profile', profileSchema);

const bookingSchema = new mongoose.Schema({
  danceName:   { type: String, required: true },
  dateTime:    { type: String, required: true },
  location:    { type: String, default: '' },
  peopleCount: { type: String, required: true },
  needCamera:  { type: String, default: '' },
  refLink:     { type: String, default: '' },
  storyboard:  { type: String, default: '' },
  contact:     { type: String, default: '' },
  lang:        { type: String, default: 'zh' },
  createdAt:   { type: Date, default: Date.now }
});
const Booking = mongoose.model('Booking', bookingSchema);

// Admin auth middleware — requires X-Admin-Key header matching ADMIN_KEY env var
function adminOnly(req, res, next) {
  const key = req.headers['x-admin-key'];
  const expected = process.env.ADMIN_KEY;
  if (!expected) return res.status(503).json({ error: 'ADMIN_KEY not configured on server' });
  if (key !== expected) return res.status(401).json({ error: '管理员密钥不正确' });
  next();
}

// ── AI Access Keys Management API (10 uses per guest key) ───────────────────
app.get('/api/ai-keys/check', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  if (isValidAdminHeader(req)) {
    return res.json({ valid: true, isAdmin: true, unlimited: true });
  }
  const code = String(req.query.code || req.headers['x-ai-key'] || '').trim().toUpperCase();
  if (!code) return res.status(400).json({ valid: false, error: '请输入体验码' });
  const keys = await readAiKeys();
  const entry = keys.find(k => String(k.code || '').toUpperCase() === code);
  if (!entry) return res.status(404).json({ valid: false, error: '体验码无效' });
  const maxUses = Math.max(1, Number(entry.maxUses) || 10);
  const usedCount = Math.max(0, Number(entry.usedCount) || 0);
  res.json({
    valid: true,
    isAdmin: false,
    code: entry.code,
    label: entry.label || '',
    usedCount,
    maxUses,
    remaining: Math.max(0, maxUses - usedCount)
  });
});

app.get('/api/ai-keys', adminOnly, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  const keys = await readAiKeys();
  const sorted = [...keys].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  res.json(sorted);
});

app.post('/api/ai-keys', adminOnly, async (req, res) => {
  try {
    const label = String(req.body?.label || '').trim().slice(0, 60);
    const maxUses = Math.min(1000, Math.max(1, parseInt(req.body?.maxUses, 10) || 10));
    const customCode = String(req.body?.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
    const keys = await readAiKeys();

    let code = customCode || generateAiKeyCode();
    while (!customCode && keys.some(k => k.code === code)) {
      code = generateAiKeyCode();
    }
    if (keys.some(k => String(k.code || '').toUpperCase() === code)) {
      return res.status(409).json({ error: '该体验码已存在，请换一个' });
    }

    const item = {
      code,
      label,
      maxUses,
      usedCount: 0,
      createdAt: new Date().toISOString(),
      lastUsedAt: ''
    };
    const next = [item, ...keys];
    await writeAiKeys(next);
    res.json({ ok: true, item, items: next });
  } catch (e) {
    res.status(500).json({ error: e.message || '生成体验码失败' });
  }
});

app.patch('/api/ai-keys/:code', adminOnly, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const keys = await readAiKeys();
    const idx = keys.findIndex(k => String(k.code || '').toUpperCase() === code);
    if (idx < 0) return res.status(404).json({ error: '体验码不存在' });

    const cur = { ...keys[idx] };
    if (req.body?.reset) cur.usedCount = 0;
    if (Number.isFinite(Number(req.body?.addUses))) {
      cur.maxUses = Math.min(1000, Math.max(1, (Number(cur.maxUses) || 10) + Number(req.body.addUses)));
    }
    if (req.body?.label !== undefined) cur.label = String(req.body.label).trim().slice(0, 60);
    keys[idx] = cur;
    await writeAiKeys(keys);
    res.json({ ok: true, item: cur, items: keys });
  } catch (e) {
    res.status(500).json({ error: e.message || '更新失败' });
  }
});

app.delete('/api/ai-keys/:code', adminOnly, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const keys = await readAiKeys();
    const next = keys.filter(k => String(k.code || '').toUpperCase() !== code);
    await writeAiKeys(next);
    res.json({ ok: true, items: next });
  } catch (e) {
    res.status(500).json({ error: e.message || '删除失败' });
  }
});

function dbRequired(req, res, next) {
  if (mongoose.connection.readyState !== 1) {
    const detail = mongoLastError ? `（原因：${mongoLastError}）` : '，请检查 MONGODB_URI 环境变量或 Atlas 白名单';
    return res.status(503).json({ error: `数据库未连接${detail}` });
  }
  next();
}

// ── Song Library API ─────────────────────────────────────────────────────────

// GET /api/songs?q=keyword  — search (public, no auth)
app.get('/api/songs', dbRequired, async (req, res) => {
  try {
    const q = req.query.q?.trim();
    const filter = q
      ? { $or: [
          { title:  { $regex: q, $options: 'i' } },
          { artist: { $regex: q, $options: 'i' } }
        ] }
      : {};
    const songs = await Song.find(filter)
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json(songs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/songs/:id  — full song (public)
app.get('/api/songs/:id', dbRequired, async (req, res) => {
  try {
    const song = await Song.findById(req.params.id).lean();
    if (!song) return res.status(404).json({ error: '未找到' });
    res.json(song);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/songs  — create song (admin)
app.post('/api/songs', dbRequired, adminOnly, async (req, res) => {
  try {
    const { title, artist } = req.body;
    if (!title?.trim()) return res.status(400).json({ error: '歌曲名不能为空' });
    const song = await Song.create({ title: title.trim(), artist: (artist || '').trim() });
    res.json(song);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /api/songs/:id  — update song title/artist (admin)
app.patch('/api/songs/:id', dbRequired, adminOnly, async (req, res) => {
  try {
    const { title, artist } = req.body;
    const song = await Song.findById(req.params.id);
    if (!song) return res.status(404).json({ error: '未找到' });
    if (title !== undefined) song.title = title.trim();
    if (artist !== undefined) song.artist = artist.trim();
    await song.save();
    res.json(song);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/songs/:id  — delete song (admin)
app.delete('/api/songs/:id', dbRequired, adminOnly, async (req, res) => {
  try {
    await Song.findByIdAndDelete(req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/songs/:id/versions  — add version (admin)
app.post('/api/songs/:id/versions', dbRequired, adminOnly, async (req, res) => {
  try {
    const { choreographer, label, cues } = req.body;
    const song = await Song.findById(req.params.id);
    if (!song) return res.status(404).json({ error: '未找到' });
    song.versions.push({ choreographer, label, cues });
    await song.save();
    res.json(song);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /api/songs/:id/versions/:vid  — edit version (admin)
app.patch('/api/songs/:id/versions/:vid', dbRequired, adminOnly, async (req, res) => {
  try {
    const song = await Song.findById(req.params.id);
    if (!song) return res.status(404).json({ error: '未找到' });
    const ver = song.versions.id(req.params.vid);
    if (!ver) return res.status(404).json({ error: '版本未找到' });
    const { choreographer, label, cues } = req.body;
    if (choreographer !== undefined) ver.choreographer = choreographer;
    if (label !== undefined) ver.label = label;
    if (cues !== undefined) ver.cues = cues;
    ver.updatedAt = new Date();
    await song.save();
    res.json(song);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/songs/:id/versions/:vid  — delete version (admin)
app.delete('/api/songs/:id/versions/:vid', dbRequired, adminOnly, async (req, res) => {
  try {
    const song = await Song.findById(req.params.id);
    if (!song) return res.status(404).json({ error: '未找到' });
    song.versions = song.versions.filter(v => v._id.toString() !== req.params.vid);
    await song.save();
    res.json(song);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Portfolio Works API (dynamic sample reels, no redeploy needed) ───────────
function normalizeWorkBody(body = {}) {
  const rawVideo = String(body.videoInput || body.bilibiliBvid || body.mp4Url || '').trim();
  let bilibiliBvid = String(body.bilibiliBvid || '').trim();
  let mp4Url = String(body.mp4Url || '').trim();
  let url = String(body.url || '').trim();

  if (rawVideo) {
    const bvMatch = rawVideo.match(/BV[0-9A-Za-z]{8,14}/);
    const gdMatch = rawVideo.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?.*id=)([a-zA-Z0-9_-]{15,})/);
    if (bvMatch) {
      bilibiliBvid = bvMatch[0];
      mp4Url = '';
      if (!url) url = `https://www.bilibili.com/video/${bilibiliBvid}`;
    } else if (gdMatch) {
      mp4Url = `/api/works/gdrive/${gdMatch[1]}`;
      bilibiliBvid = '';
    } else if (/^(https?:\/\/|\/api\/works\/(video|gdrive)\/)/i.test(rawVideo)) {
      mp4Url = rawVideo;
      bilibiliBvid = '';
    }
  }
  // Never auto-set external "原站打开" URL to raw GCS or internal proxy URL
  if (/storage\.googleapis\.com|^\/api\/works\//i.test(url)) {
    url = '';
  }
  if (!url && bilibiliBvid) {
    url = `https://www.bilibili.com/video/${bilibiliBvid}`;
  }

  const splitTags = v => Array.isArray(v)
    ? v.map(s => String(s).trim()).filter(Boolean)
    : String(v || '').split(/[,，、\s]+/).map(s => s.trim()).filter(Boolean);

  return {
    titleZh: String(body.titleZh || '').trim(),
    titleJa: String(body.titleJa || '').trim(),
    creditZh: String(body.creditZh || '').trim(),
    creditJa: String(body.creditJa || '').trim(),
    category: String(body.category || 'K-pop').trim() || 'K-pop',
    tagsZh: splitTags(body.tagsZh),
    tagsJa: splitTags(body.tagsJa),
    bilibiliBvid,
    mp4Url,
    posterUrl: String(body.posterUrl || '').trim(),
    url,
    order: Number.isFinite(Number(body.order)) ? Number(body.order) : 100
  };
}

// ── Google Cloud Storage Helpers (zero cold-start storage for works, profile & videos) ──
const getGcsBucket = () => (process.env.GCS_BUCKET || '').trim();

async function getGcpAccessToken() {
  const res = await fetch(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
    { headers: { 'Metadata-Flavor': 'Google' } }
  );
  if (!res.ok) throw new Error('无法获取 Cloud Run GCS 令牌');
  const data = await res.json();
  return data.access_token;
}

async function gcsReadJson(objectName, fallback) {
  const bucket = getGcsBucket();
  if (!bucket) return fallback;
  try {
    const token = await getGcpAccessToken();
    const encoded = encodeURIComponent(objectName);
    // 1. Fetch strongly-consistent object metadata to get exact latest generation (bypasses public bucket 3600s CDN cache!)
    const metaUrl = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encoded}?fields=generation`;
    const metaRes = await fetch(metaUrl, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-cache' }
    });
    if (metaRes.status === 404) return fallback;
    if (!metaRes.ok) throw new Error(`GCS 元数据读取失败 (${metaRes.status})`);
    const meta = await metaRes.json();
    const genParam = meta?.generation ? `&generation=${encodeURIComponent(meta.generation)}` : '';

    // 2. Fetch exact generation bytes
    const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encoded}?alt=media${genParam}`;
    const res = await fetch(url, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-cache' }
    });
    if (res.status === 404) return fallback;
    if (!res.ok) throw new Error(`GCS 读取失败 (${res.status})`);
    return await res.json();
  } catch (e) {
    console.warn(`gcsReadJson(${objectName}):`, e.message);
    return fallback;
  }
}

async function gcsWriteJson(objectName, data) {
  const bucket = getGcsBucket();
  const token = await getGcpAccessToken();
  // Use multipart upload so GCS object metadata explicitly sets cacheControl: no-store
  // (Prevents public bucket from caching data/works.json for 3600s!)
  const boundary = 'gcs_json_' + Date.now();
  const metadata = JSON.stringify({
    name: objectName,
    contentType: 'application/json',
    cacheControl: 'no-cache, no-store, max-age=0'
  });
  const payload = JSON.stringify(data, null, 2);
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${metadata}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json\r\n\r\n` +
    `${payload}\r\n` +
    `--${boundary}--`;

  const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=multipart`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/related; boundary=${boundary}`
    },
    body
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`GCS 写入失败 (${res.status}): ${txt.slice(0, 160)}`);
  }
}

async function gcsDeleteObject(objectName) {
  const bucket = getGcsBucket();
  if (!bucket || !objectName) return;
  const token = await getGcpAccessToken();
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(objectName)}`;
  const res = await fetch(url, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok && res.status !== 404) {
    const txt = await res.text().catch(() => '');
    throw new Error(`GCS 删除失败 (${res.status}): ${txt.slice(0, 160)}`);
  }
}

// GET /api/works — public list of sample reels (GCS primary, MongoDB fallback, never cached stale)
app.get('/api/works', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    if (getGcsBucket()) {
      const works = await gcsReadJson('data/works.json', []);
      works.sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
      return res.json(works);
    }
    if (mongoose.connection.readyState !== 1) return res.json([]);
    const works = await Work.find({}).sort({ order: 1, createdAt: -1 }).limit(100).lean();
    res.json(works);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/works — add new sample reel (admin)
app.post('/api/works', adminOnly, async (req, res) => {
  try {
    const doc = normalizeWorkBody(req.body);
    if (!doc.titleZh) return res.status(400).json({ error: '请输入样片标题' });
    if (getGcsBucket()) {
      const works = await gcsReadJson('data/works.json', []);
      const item = { _id: 'w_' + Date.now(), ...doc, createdAt: new Date().toISOString() };
      works.push(item);
      await gcsWriteJson('data/works.json', works);
      return res.json(item);
    }
    if (mongoose.connection.readyState !== 1) return res.status(503).json({ error: '请配置 GCS_BUCKET 或 MONGODB_URI' });
    const work = await Work.create(doc);
    res.json(work);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/works/gcs-files — list all video objects in GCS bucket works/ folder (admin)
// (Must be registered BEFORE /api/works/:id so Express doesn't match 'gcs-files' as :id!)
app.get('/api/works/gcs-files', adminOnly, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const bucket = getGcsBucket();
  if (!bucket) return res.json([]);
  try {
    const token = await getGcpAccessToken();
    const listUrl = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o?prefix=${encodeURIComponent('works/')}&maxResults=100`;
    const listRes = await fetch(listUrl, { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } });
    if (!listRes.ok) throw new Error(`列出存储桶失败 (${listRes.status})`);
    const listData = await listRes.json();
    const items = Array.isArray(listData.items) ? listData.items : [];

    const works = await gcsReadJson('data/works.json', []);
    const usedUrls = new Set(works.map(w => w.mp4Url || ''));

    const files = items
      .filter(o => o.name && !o.name.endsWith('/'))
      .map(o => {
        const publicUrl = `https://storage.googleapis.com/${bucket}/${o.name}`;
        return {
          name: o.name,
          shortName: o.name.replace(/^works\//, ''),
          size: Number(o.size) || 0,
          contentType: o.contentType || '',
          createdAt: o.timeCreated || '',
          publicUrl,
          inUse: usedUrls.has(publicUrl)
        };
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    res.json(files);
  } catch (e) {
    res.status(502).json({ error: e.message || '读取存储桶失败' });
  }
});

// DELETE /api/works/gcs-files?name=works/... — delete an orphan video object from GCS bucket (admin)
app.delete('/api/works/gcs-files', adminOnly, async (req, res) => {
  const objectName = String(req.query.name || req.body?.name || '').trim();
  if (!objectName.startsWith('works/')) {
    return res.status(400).json({ error: '仅允许删除 works/ 目录下的视频文件' });
  }
  try {
    await gcsDeleteObject(objectName);
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message || 'GCS 删除失败' });
  }
});

// PATCH /api/works/:id — update sample reel (admin)
app.patch('/api/works/:id', adminOnly, async (req, res) => {
  try {
    const doc = normalizeWorkBody(req.body);
    if (!doc.titleZh) return res.status(400).json({ error: '请输入样片标题' });
    if (getGcsBucket()) {
      const works = await gcsReadJson('data/works.json', []);
      const idx = works.findIndex(w => String(w._id) === String(req.params.id));
      if (idx < 0) return res.status(404).json({ error: '样片未找到' });
      works[idx] = { ...works[idx], ...doc };
      await gcsWriteJson('data/works.json', works);
      return res.json(works[idx]);
    }
    if (mongoose.connection.readyState !== 1) return res.status(503).json({ error: '请配置 GCS_BUCKET 或 MONGODB_URI' });
    const work = await Work.findByIdAndUpdate(req.params.id, doc, { new: true });
    if (!work) return res.status(404).json({ error: '样片未找到' });
    res.json(work);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/works/:id — delete sample reel + its GCS/GridFS video if any (admin)
app.delete('/api/works/:id', adminOnly, async (req, res) => {
  try {
    const targetId = decodeURIComponent(String(req.params.id || ''));
    if (getGcsBucket()) {
      const works = await gcsReadJson('data/works.json', []);
      const target = works.find(w => String(w._id) === targetId);
      const next = works.filter(w => String(w._id) !== targetId);
      await gcsWriteJson('data/works.json', next);
      let fileWarning = '';
      if (target?.mp4Url) {
        const prefix = `https://storage.googleapis.com/${getGcsBucket()}/`;
        if (target.mp4Url.startsWith(prefix)) {
          try {
            await gcsDeleteObject(decodeURIComponent(target.mp4Url.slice(prefix.length)));
          } catch (delErr) {
            fileWarning = delErr.message;
          }
        }
      }
      return res.json({ ok: true, remaining: next.length, warning: fileWarning });
    }
    if (mongoose.connection.readyState !== 1) return res.status(503).json({ error: '请配置 GCS_BUCKET 或 MONGODB_URI' });
    const work = await Work.findByIdAndDelete(targetId);
    if (work?.mp4Url) {
      const m = work.mp4Url.match(/^\/api\/works\/video\/([a-f0-9]{24})$/i);
      if (m) {
        const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'workVideos' });
        bucket.delete(new mongoose.Types.ObjectId(m[1])).catch(() => {});
      }
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function runFfmpeg(args, cwd) {
  return new Promise((resolve, reject) => {
    const bin = process.env.FFMPEG_BIN || 'ffmpeg';
    execFile(bin, args, { cwd, timeout: 180000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === 'ENOENT') return reject(new Error('服务器未安装 ffmpeg'));
        const msg = (stderr || err.message || '').trim().split('\n').slice(-2).join(' ');
        return reject(new Error(msg || 'ffmpeg 转码失败'));
      }
      resolve({ stdout, stderr });
    });
  });
}

function parseClipStartSec(val) {
  const raw = String(val ?? '').trim();
  if (!raw) return 0;
  if (raw.includes(':')) {
    const parts = raw.split(':').map(Number);
    if (parts.some(Number.isNaN)) return 0;
    return Math.max(0, parts.reduce((acc, p) => acc * 60 + p, 0));
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// POST /api/works/clip-from-url — fetch Bilibili/video URL, trim & transcode to 720p H.264 MP4, upload to GCS
app.post('/api/works/clip-from-url', adminOnly, async (req, res) => {
  const rawUrl = String(req.body?.url || '').trim();
  if (!rawUrl) return res.status(400).json({ error: '请输入 B站或其他视频链接' });

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('bad protocol');
  } catch {
    return res.status(400).json({ error: '无效的视频链接格式' });
  }

  const startSec = parseClipStartSec(req.body?.start);
  const durRaw = Number(req.body?.duration);
  const durationSec = Math.min(90, Math.max(5, Number.isFinite(durRaw) ? durRaw : 25));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cueclip-'));
  const cleanup = () => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  };

  try {
    const host = parsedUrl.hostname.toLowerCase();
    const isBilibili = host.includes('bilibili.com') || host.includes('b23.tv');
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

    const ytArgs = [
      '--no-playlist',
      '--no-warnings',
      '--retries', '3',
      '--fragment-retries', '3',
      '--user-agent', ua,
      '-f', 'best[height<=720][ext=mp4]/bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080]/best',
      '--merge-output-format', 'mp4',
      '--print-to-file', 'title', 'title.txt',
      '-o', 'source.%(ext)s'
    ];
    if (isBilibili) {
      ytArgs.push('--add-headers', 'Range:bytes=0-');
      ytArgs.push('--add-headers', 'Referer:https://www.bilibili.com/');
    }
    ytArgs.push('--', parsedUrl.toString());

    await runYtDlp(ytArgs, tmpDir);

    const files = fs.readdirSync(tmpDir).filter(f => f.startsWith('source.') && !f.endsWith('.part'));
    if (!files.length) throw new Error('未能下载到原视频');
    const sourcePath = path.join(tmpDir, files[0]);

    let title = '';
    const titlePath = path.join(tmpDir, 'title.txt');
    if (fs.existsSync(titlePath)) title = fs.readFileSync(titlePath, 'utf8').trim();

    // Trim & transcode to universal web-ready 720p H.264 MP4 with faststart
    const outPath = path.join(tmpDir, 'clip.mp4');
    await runFfmpeg([
      '-y',
      '-ss', String(startSec),
      '-i', sourcePath,
      '-t', String(durationSec),
      '-vf', "scale=-2:'min(720,ih)'",
      '-c:v', 'libx264',
      '-crf', '24',
      '-preset', 'veryfast',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-movflags', '+faststart',
      outPath
    ], tmpDir);

    const clipBuf = fs.readFileSync(outPath);
    if (!clipBuf.length) throw new Error('裁剪生成的视频为空（请检查开始时间是否超过视频总时长）');

    // Upload to GCS (preferred) or MongoDB GridFS
    const bucket = getGcsBucket();
    let mp4Url = '';
    if (bucket) {
      const token = await getGcpAccessToken();
      const objectName = `works/${Date.now()}_clip720p.mp4`;
      const upUrl = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${encodeURIComponent(objectName)}`;
      const upRes = await fetch(upUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'video/mp4',
          'Content-Length': String(clipBuf.length)
        },
        body: clipBuf
      });
      if (!upRes.ok) {
        const txt = await upRes.text().catch(() => '');
        throw new Error(`GCS 上传样片失败 (${upRes.status}): ${txt.slice(0, 160)}`);
      }
      mp4Url = `https://storage.googleapis.com/${bucket}/${objectName}`;
    } else if (mongoose.connection.readyState === 1) {
      const gfs = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'workVideos' });
      const uploadStream = gfs.openUploadStream('clip720p.mp4', { contentType: 'video/mp4' });
      await new Promise((resolve, reject) => {
        uploadStream.on('finish', resolve);
        uploadStream.on('error', reject);
        uploadStream.end(clipBuf);
      });
      mp4Url = `/api/works/video/${uploadStream.id}`;
    } else {
      throw new Error('未配置 GCS_BUCKET 或 MONGODB_URI');
    }

    res.json({
      mp4Url,
      title,
      size: clipBuf.length,
      startSec,
      durationSec,
      sourceUrl: parsedUrl.toString()
    });
  } catch (e) {
    res.status(502).json({ error: e.message || '云端裁剪样片失败' });
  } finally {
    cleanup();
  }
});

// POST /api/works/upload-session — creates a direct GCS Resumable Upload URL (bypasses Cloud Run 32MB limit!)
app.post('/api/works/upload-session', adminOnly, async (req, res) => {
  const bucket = getGcsBucket();
  if (!bucket) return res.status(400).json({ error: 'GCS_BUCKET 未配置', code: 'NO_GCS' });

  const rawName = String(req.body?.filename || 'sample.mp4').slice(0, 120);
  const contentType = String(req.body?.contentType || 'video/mp4').split(';')[0].trim();
  const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const objectName = `works/${Date.now()}_${safeName}`;
  const origin = req.headers.origin || '';

  try {
    const token = await getGcpAccessToken();
    const initUrl = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=resumable&name=${encodeURIComponent(objectName)}`;
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=utf-8',
      'X-Upload-Content-Type': contentType
    };
    if (origin) headers.Origin = origin;

    const initRes = await fetch(initUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        contentType,
        cacheControl: 'public, max-age=31536000'
      })
    });
    if (!initRes.ok) {
      const txt = await initRes.text();
      throw new Error(`初始化 GCS 直传失败 (${initRes.status}): ${txt.slice(0, 160)}`);
    }
    const uploadUrl = initRes.headers.get('location');
    if (!uploadUrl) throw new Error('GCS 未返回直传地址');

    res.json({
      uploadUrl,
      mp4Url: `https://storage.googleapis.com/${bucket}/${objectName}`
    });
  } catch (e) {
    res.status(502).json({ error: e.message || '创建直传会话失败' });
  }
});

// POST /api/works/upload — uploads to Google Cloud Storage (if GCS_BUCKET set) or MongoDB GridFS
app.post(
  '/api/works/upload',
  adminOnly,
  express.raw({ type: ['video/*', 'application/octet-stream'], limit: '100mb' }),
  async (req, res) => {
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) {
      return res.status(400).json({ error: '未收到视频文件' });
    }
    const contentType = (req.headers['content-type'] || 'video/mp4').split(';')[0].trim();
    const rawName = decodeURIComponent(String(req.headers['x-file-name'] || 'sample.mp4')).slice(0, 120);
    const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_');

    // Option A: Google Cloud Storage (recommended for large/many reels, 5GB free + $10 credit)
    const gcsBucket = (process.env.GCS_BUCKET || '').trim();
    if (gcsBucket) {
      try {
        const token = await getGcpAccessToken();
        const objectName = `works/${Date.now()}_${safeName}`;
        const upUrl = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(gcsBucket)}/o?uploadType=media&name=${encodeURIComponent(objectName)}`;
        const upRes = await fetch(upUrl, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': contentType,
            'Content-Length': String(buf.length)
          },
          body: buf
        });
        if (!upRes.ok) {
          const txt = await upRes.text();
          throw new Error(`GCS 上传失败 (${upRes.status}): ${txt.slice(0, 160)}`);
        }
        const publicUrl = `https://storage.googleapis.com/${gcsBucket}/${objectName}`;
        return res.json({
          storage: 'gcs',
          mp4Url: publicUrl,
          size: buf.length
        });
      } catch (e) {
        return res.status(502).json({ error: e.message || 'GCS 上传失败' });
      }
    }

    // Option B: Fallback to MongoDB GridFS
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ error: '数据库未连接且未配置 GCS_BUCKET' });
    }
    try {
      const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'workVideos' });
      const uploadStream = bucket.openUploadStream(rawName, { contentType });

      await new Promise((resolve, reject) => {
        uploadStream.on('finish', resolve);
        uploadStream.on('error', reject);
        uploadStream.end(buf);
      });

      const videoId = String(uploadStream.id);
      res.json({
        storage: 'gridfs',
        videoId,
        mp4Url: `/api/works/video/${videoId}`,
        size: buf.length
      });
    } catch (e) {
      res.status(500).json({ error: `视频上传失败：${e.message}` });
    }
  }
);

// GET /api/works/gdrive/:id — stream public Google Drive video with Range forwarding
app.get('/api/works/gdrive/:id', async (req, res) => {
  const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!id) return res.status(400).send('Invalid file id');
  try {
    const driveUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`;
    const headers = { 'User-Agent': 'Mozilla/5.0' };
    if (req.headers.range) headers.Range = req.headers.range;
    const upstream = await fetch(driveUrl, { headers, redirect: 'follow' });
    const ct = upstream.headers.get('content-type') || '';
    if (!upstream.ok || ct.includes('text/html')) {
      return res.status(502).send('Google Drive video unavailable (ensure file is shared publicly)');
    }
    res.status(upstream.status);
    ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach(h => {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    });
    res.setHeader('Cache-Control', 'public, max-age=3600');
    const reader = upstream.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.writableEnded) res.write(Buffer.from(value));
    }
    res.end();
  } catch {
    if (!res.headersSent) res.status(502).send('Stream error');
  }
});

// ── Editable Profile API (GCS primary, MongoDB fallback — zero cold start!) ──
app.get('/api/profile', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    if (getGcsBucket()) {
      const doc = await gcsReadJson('data/profile.json', {});
      return res.json(doc || {});
    }
    if (mongoose.connection.readyState !== 1) return res.json({});
    const doc = await Profile.findOne({ key: 'main' }).lean();
    res.json(doc || {});
  } catch {
    res.json({});
  }
});

app.put('/api/profile', adminOnly, async (req, res) => {
  try {
    const fields = ['nameZh', 'nameJa', 'roleZh', 'roleJa', 'bioZh', 'bioJa', 'statusZh', 'statusJa', 'wechatId', 'avatarUrl'];
    const update = { updatedAt: new Date().toISOString() };
    fields.forEach(k => {
      if (req.body[k] !== undefined) update[k] = String(req.body[k]).trim();
    });
    if (getGcsBucket()) {
      const prev = await gcsReadJson('data/profile.json', {});
      const merged = { ...prev, ...update };
      await gcsWriteJson('data/profile.json', merged);
      return res.json(merged);
    }
    if (mongoose.connection.readyState !== 1) return res.status(503).json({ error: '请配置 GCS_BUCKET 或 MONGODB_URI' });
    const doc = await Profile.findOneAndUpdate(
      { key: 'main' },
      { $set: update },
      { upsert: true, new: true }
    ).lean();
    res.json(doc);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/profile/avatar — upload profile avatar image to GCS (admin)
app.post(
  '/api/profile/avatar',
  adminOnly,
  express.raw({ type: ['image/*', 'application/octet-stream'], limit: '6mb' }),
  async (req, res) => {
    try {
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || !buf.length) {
        return res.status(400).json({ error: '未收到图片数据' });
      }
      const rawType = (req.headers['content-type'] || 'image/jpeg').split(';')[0].trim().toLowerCase();
      const mimeType = /^image\/(jpeg|jpg|png|webp|gif)$/.test(rawType) ? rawType : 'image/jpeg';
      const ext = mimeType === 'image/png' ? 'png' : (mimeType === 'image/webp' ? 'webp' : 'jpg');
      const bucket = getGcsBucket();

      if (bucket) {
        const token = await getGcpAccessToken();
        const objectName = `avatars/avatar_${Date.now()}.${ext}`;
        const upUrl = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${encodeURIComponent(objectName)}`;
        const upRes = await fetch(upUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': mimeType,
            'Cache-Control': 'public, max-age=31536000'
          },
          body: buf
        });
        if (!upRes.ok) {
          const txt = await upRes.text();
          throw new Error(`GCS 头像上传失败 (${upRes.status}): ${txt.slice(0, 140)}`);
        }
        const avatarUrl = `https://storage.googleapis.com/${encodeURIComponent(bucket)}/${objectName}`;
        return res.json({ ok: true, avatarUrl });
      }

      // Fallback when GCS_BUCKET is not set (local dev): return compact data URL
      const avatarUrl = `data:${mimeType};base64,${buf.toString('base64')}`;
      res.json({ ok: true, avatarUrl });
    } catch (e) {
      res.status(500).json({ error: e.message || '头像上传失败' });
    }
  }
);

// ── BTS Behind-the-Scenes Photo Marquee API (GCS primary, zero cold start) ──
app.get('/api/bts', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    if (getGcsBucket()) {
      const list = await gcsReadJson('data/bts.json', []);
      return res.json(Array.isArray(list) ? list : []);
    }
    if (mongoose.connection.readyState === 1) {
      const doc = await mongoose.connection.db.collection('configs').findOne({ key: 'bts-photos' });
      return res.json(Array.isArray(doc?.items) ? doc.items : []);
    }
    res.json([]);
  } catch {
    res.json([]);
  }
});

app.post(
  '/api/bts/upload',
  adminOnly,
  express.raw({ type: ['image/*', 'application/octet-stream'], limit: '8mb' }),
  async (req, res) => {
    try {
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || !buf.length) {
        return res.status(400).json({ error: '未收到图片数据' });
      }
      const rawType = (req.headers['content-type'] || 'image/jpeg').split(';')[0].trim().toLowerCase();
      const mimeType = /^image\/(jpeg|jpg|png|webp|gif)$/.test(rawType) ? rawType : 'image/jpeg';
      const ext = mimeType === 'image/png' ? 'png' : (mimeType === 'image/webp' ? 'webp' : 'jpg');
      const caption = decodeURIComponent(String(req.headers['x-caption'] || '')).trim().slice(0, 60);
      const id = `bts_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const bucket = getGcsBucket();

      let url = '';
      let objectName = '';
      if (bucket) {
        const token = await getGcpAccessToken();
        objectName = `bts/${id}.${ext}`;
        const upUrl = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${encodeURIComponent(objectName)}`;
        const upRes = await fetch(upUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': mimeType,
            'Cache-Control': 'public, max-age=31536000'
          },
          body: buf
        });
        if (!upRes.ok) {
          const txt = await upRes.text();
          throw new Error(`GCS 花絮上传失败 (${upRes.status}): ${txt.slice(0, 140)}`);
        }
        url = `https://storage.googleapis.com/${encodeURIComponent(bucket)}/${objectName}`;
        const prev = await gcsReadJson('data/bts.json', []);
        const next = [...(Array.isArray(prev) ? prev : []), { id, url, objectName, caption, createdAt: new Date().toISOString() }];
        await gcsWriteJson('data/bts.json', next);
        return res.json({ ok: true, items: next });
      }

      if (mongoose.connection.readyState !== 1) {
        return res.status(503).json({ error: '请配置 GCS_BUCKET 或 MONGODB_URI' });
      }
      url = `data:${mimeType};base64,${buf.toString('base64')}`;
      const doc = await mongoose.connection.db.collection('configs').findOne({ key: 'bts-photos' });
      const prev = Array.isArray(doc?.items) ? doc.items : [];
      const next = [...prev, { id, url, objectName: '', caption, createdAt: new Date().toISOString() }];
      await mongoose.connection.db.collection('configs').updateOne(
        { key: 'bts-photos' },
        { $set: { key: 'bts-photos', items: next, updatedAt: new Date() } },
        { upsert: true }
      );
      res.json({ ok: true, items: next });
    } catch (e) {
      res.status(500).json({ error: e.message || '花絮上传失败' });
    }
  }
);

app.delete('/api/bts/:id', adminOnly, async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id) return res.status(400).json({ error: '缺少照片 ID' });
  try {
    const bucket = getGcsBucket();
    if (bucket) {
      const prev = await gcsReadJson('data/bts.json', []);
      const list = Array.isArray(prev) ? prev : [];
      const target = list.find(x => x.id === id);
      const next = list.filter(x => x.id !== id);
      await gcsWriteJson('data/bts.json', next);

      // Clean up underlying GCS image object if present
      if (target?.objectName) {
        try {
          const token = await getGcpAccessToken();
          await fetch(
            `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(target.objectName)}`,
            { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }
          );
        } catch {}
      }
      return res.json({ ok: true, items: next });
    }
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ error: '请配置 GCS_BUCKET 或 MONGODB_URI' });
    }
    const doc = await mongoose.connection.db.collection('configs').findOne({ key: 'bts-photos' });
    const prev = Array.isArray(doc?.items) ? doc.items : [];
    const next = prev.filter(x => x.id !== id);
    await mongoose.connection.db.collection('configs').updateOne(
      { key: 'bts-photos' },
      { $set: { key: 'bts-photos', items: next, updatedAt: new Date() } },
      { upsert: true }
    );
    res.json({ ok: true, items: next });
  } catch (e) {
    res.status(500).json({ error: e.message || '删除失败' });
  }
});

// ── Google Calendar Public ICS Sync API (custom styled calendar on homepage) ─
const CALENDAR_ICS_URL = (process.env.GOOGLE_CALENDAR_ICS_URL || 'https://calendar.google.com/calendar/ical/accelr233%40gmail.com/public/basic.ics').trim();
let calendarCache = { ts: 0, events: [] };

function parseIcsDateToTokyo(rawVal, isDateOnly) {
  const s = String(rawVal || '').trim();
  const m = s.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  const [, Y, M, D, h, mi, se, isUtc] = m;
  if (isDateOnly || h === undefined) {
    return { date: `${Y}-${M}-${D}`, time: '', allDay: true };
  }
  if (isUtc) {
    const utcMs = Date.UTC(Number(Y), Number(M) - 1, Number(D), Number(h), Number(mi), Number(se || 0));
    // Asia/Tokyo is permanently UTC+9 (no DST)
    const jst = new Date(utcMs + 9 * 3600 * 1000);
    const pad = n => String(n).padStart(2, '0');
    return {
      date: `${jst.getUTCFullYear()}-${pad(jst.getUTCMonth() + 1)}-${pad(jst.getUTCDate())}`,
      time: `${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())}`,
      allDay: false
    };
  }
  return { date: `${Y}-${M}-${D}`, time: `${h}:${mi}`, allDay: false };
}

function shiftDateYmd(ymd, deltaDays) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const pad = n => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

function unescapeIcsText(str) {
  return String(str || '')
    .replace(/\\n/gi, ' ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

function parseIcsEvents(icsText) {
  // Unfold RFC 5545 folded lines
  const unfolded = String(icsText || '').replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);
  const events = [];
  let cur = null;

  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') {
      cur = {};
    } else if (line === 'END:VEVENT') {
      if (cur && cur.start) {
        const allDay = cur.start.allDay;
        let endDate = cur.end ? cur.end.date : cur.start.date;
        if (allDay && cur.end && endDate > cur.start.date) {
          // ICS DTEND for all-day events is exclusive
          endDate = shiftDateYmd(endDate, -1);
        }
        if (endDate < cur.start.date) endDate = cur.start.date;
        events.push({
          id: cur.uid || `ev_${events.length}`,
          summary: cur.summary || '已约 / 予定',
          startDate: cur.start.date,
          endDate,
          allDay,
          startTime: allDay ? '' : cur.start.time,
          endTime: allDay ? '' : (cur.end ? cur.end.time : '')
        });
      }
      cur = null;
    } else if (cur) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const keyPart = line.slice(0, idx);
      const val = line.slice(idx + 1);
      const key = keyPart.split(';')[0].toUpperCase();
      const isDateOnly = /VALUE=DATE\b/i.test(keyPart);
      if (key === 'UID') cur.uid = val.trim();
      else if (key === 'SUMMARY') cur.summary = unescapeIcsText(val);
      else if (key === 'DTSTART') cur.start = parseIcsDateToTokyo(val, isDateOnly);
      else if (key === 'DTEND') cur.end = parseIcsDateToTokyo(val, isDateOnly);
    }
  }

  events.sort((a, b) => (a.startDate + a.startTime).localeCompare(b.startDate + b.startTime));
  return events;
}

app.get('/api/calendar', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    const force = req.query.refresh === '1';
    const now = Date.now();
    if (!force && calendarCache.ts && (now - calendarCache.ts) < 120000) {
      return res.json({ ok: true, events: calendarCache.events, cached: true });
    }
    const r = await fetch(CALENDAR_ICS_URL, {
      cache: 'no-store',
      headers: { 'User-Agent': 'DanceFilmingCueMonitor/1.0' }
    });
    if (!r.ok) throw new Error(`Google 日历读取失败 (${r.status})`);
    const text = await r.text();
    const events = parseIcsEvents(text);
    calendarCache = { ts: now, events };
    res.json({ ok: true, events, cached: false });
  } catch (e) {
    if (calendarCache.events.length) {
      return res.json({ ok: true, events: calendarCache.events, stale: true });
    }
    res.status(502).json({ ok: false, error: e.message || '无法读取 Google 日历' });
  }
});

// ── Editable Pricing & Booking Config API (GCS primary, MongoDB fallback) ────
app.get('/api/booking-config', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    if (getGcsBucket()) {
      const doc = await gcsReadJson('data/booking-config.json', {});
      return res.json(doc || {});
    }
    if (mongoose.connection.readyState !== 1) return res.json({});
    const doc = await mongoose.connection.db.collection('configs').findOne({ key: 'booking-config' });
    res.json(doc?.data || {});
  } catch {
    res.json({});
  }
});

app.put('/api/booking-config', adminOnly, async (req, res) => {
  try {
    const data = req.body && typeof req.body === 'object' ? req.body : {};
    data.updatedAt = new Date().toISOString();
    if (getGcsBucket()) {
      await gcsWriteJson('data/booking-config.json', data);
      return res.json(data);
    }
    if (mongoose.connection.readyState !== 1) return res.status(503).json({ error: '请配置 GCS_BUCKET 或 MONGODB_URI' });
    await mongoose.connection.db.collection('configs').updateOne(
      { key: 'booking-config' },
      { $set: { key: 'booking-config', data, updatedAt: new Date() } },
      { upsert: true }
    );
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Temporary Booking Inquiry API (saves to DB + emails accelr233@gmail.com) ─
app.post('/api/booking', async (req, res) => {
  const b = req.body || {};
  const danceName   = String(b.danceName || '').trim();
  const dateTime    = String(b.dateTime || '').trim();
  const location    = String(b.location || '').trim();
  const peopleCount = String(b.peopleCount || '').trim();
  const needCamera  = String(b.needCamera || '').trim();
  const refLink     = String(b.refLink || '').trim();
  const storyboard  = String(b.storyboard || '').trim();
  const contact     = String(b.contact || '').trim();
  const lang        = String(b.lang || 'zh').trim();

  if (!danceName || !dateTime || !peopleCount) {
    return res.status(400).json({ error: lang === 'ja' ? '曲名・希望日時・人数を入力してください' : '请填写舞蹈名字、时间和人数' });
  }

  // 1. Save to MongoDB if connected (backup so inquiries are never lost)
  if (mongoose.connection.readyState === 1) {
    try {
      await Booking.create({ danceName, dateTime, location, peopleCount, needCamera, refLink, storyboard, contact, lang });
    } catch (e) {
      console.error('Booking DB save error:', e.message);
    }
  }

  // 2. Send formatted email to accelr233@gmail.com via Gmail SMTP
  const toEmail = (process.env.BOOKING_TO_EMAIL || 'accelr233@gmail.com').trim();
  const gmailUser = (process.env.GMAIL_USER || toEmail).trim();
  const gmailPass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');

  const lines = [
    `【新的录舞临时预约 / New Dance Filming Inquiry】`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `🎵 舞蹈名字：${danceName}`,
    `📅 预约时间：${dateTime}`,
    `📍 拍摄地点：${location || '未定'}`,
    `👥 参与人数：${peopleCount}`,
    `🎥 是否需要运镜：${needCamera || '未选择'}`,
    `🔗 参考舞蹈视频：${refLink || '未提供'}`,
    `🎬 分镜要求：${storyboard || '无特殊要求'}`,
    `💬 联系方式：${contact || '未填写'}`,
    `🌐 提交语言：${lang === 'ja' ? '日本語' : '中文'}`,
    `⏰ 提交时间：${new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })} (JST)`
  ];
  const textBody = lines.join('\n');

  if (!gmailPass) {
    return res.json({
      ok: true,
      emailed: false,
      message: lang === 'ja'
        ? '仮予約を受け付けました（※メール通知未設定のため、念のためWeChatにもご連絡ください）'
        : '预约已记录到后台（暂未配置 Gmail 应用密码，建议同时微信告知 Accelr）'
    });
  }

  try {
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: gmailUser, pass: gmailPass }
    });
    await transporter.sendMail({
      from: `"Dance Filming Booking" <${gmailUser}>`,
      to: toEmail,
      subject: `【录舞预约】${danceName} · ${dateTime} (${peopleCount})`,
      text: textBody
    });
    res.json({
      ok: true,
      emailed: true,
      message: lang === 'ja'
        ? '✓ 仮予約を送信しました！確認後ご連絡いたします。'
        : '✓ 临时预约已整理发送至 Accelr 邮箱，确认后会尽快联系你！'
    });
  } catch (e) {
    console.error('Booking email error:', e.message);
    res.status(502).json({
      error: lang === 'ja'
        ? `メール送信に失敗しました（${e.message}）。WeChat: Accelr まで直接ご連絡ください。`
        : `邮件发送失败（${e.message}），预约已存档，也可直接微信联系 Accelr`
    });
  }
});

// GET /api/works/video/:id — stream uploaded video with HTTP Range support (iOS Safari compatible)
app.get('/api/works/video/:id', dbRequired, async (req, res) => {
  const id = String(req.params.id || '');
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: '无效的视频 ID' });
  }
  try {
    const objectId = new mongoose.Types.ObjectId(id);
    const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'workVideos' });
    const files = await bucket.find({ _id: objectId }).toArray();
    if (!files.length) return res.status(404).send('Video not found');

    const file = files[0];
    const fileSize = file.length;
    const contentType = file.contentType || 'video/mp4';
    const range = req.headers.range;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

    if (range) {
      const match = range.match(/bytes=(\d*)-(\d*)/);
      const start = match && match[1] ? parseInt(match[1], 10) : 0;
      const end = match && match[2] ? Math.min(parseInt(match[2], 10), fileSize - 1) : fileSize - 1;
      if (start >= fileSize || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`);
        return res.end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', String(end - start + 1));
      res.setHeader('Content-Type', contentType);
      const stream = bucket.openDownloadStream(objectId, { start, end: end + 1 });
      stream.on('error', () => { if (!res.headersSent) res.status(500).end(); });
      stream.pipe(res);
    } else {
      res.status(200);
      res.setHeader('Content-Length', String(fileSize));
      res.setHeader('Content-Type', contentType);
      const stream = bucket.openDownloadStream(objectId);
      stream.on('error', () => { if (!res.headersSent) res.status(500).end(); });
      stream.pipe(res);
    }
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

// ── Room state (existing) ────────────────────────────────────────────────────
const roomCues    = new Map();
const roomState   = new Map();
const roomSockets = new Map();
const roomUsers   = new Map();

io.on('connection', (socket) => {
  // 1. Time Sync (NTP-like)
  socket.on('ping', (clientTime, callback) => { callback(Date.now()); });

  // 2. Room Management
  socket.on('joinRoom', ({ room, role, name }) => {
    socket.join(room);
    socket.data.room = room;
    socket.data.role = role;
    socket.data.name = name || (role === 'host' ? 'Host' : '摄影师');

    if (!roomSockets.has(room)) roomSockets.set(room, new Set());
    roomSockets.get(room).add(socket.id);
    io.to(room).emit('clientCount', roomSockets.get(room).size);

    if (!roomUsers.has(room)) roomUsers.set(room, new Map());
    roomUsers.get(room).set(socket.id, { name: socket.data.name, role });
    io.to(room).emit('userList', Array.from(roomUsers.get(room).values()));

    if (roomCues.has(room))  socket.emit('syncCues',  roomCues.get(room));
    if (roomState.has(room)) socket.emit('syncState', roomState.get(room));

    if (role === 'client') socket.to(room).emit('requestResync');
  });

  // 3. Cue List Updates (Host -> Clients)
  socket.on('updateCues', (cues) => {
    const room = socket.data.room;
    if (room && socket.data.role === 'host') {
      roomCues.set(room, cues);
      socket.to(room).emit('syncCues', cues);
    }
  });

  // 4. Playback State Updates (Host -> Clients)
  socket.on('updateState', (state) => {
    const room = socket.data.room;
    if (room && socket.data.role === 'host') {
      state.serverTime = Date.now();
      roomState.set(room, state);
      socket.to(room).emit('syncState', state);
    }
  });

  socket.on('disconnect', () => {
    const room = socket.data.room;
    if (room) {
      if (roomSockets.has(room)) {
        roomSockets.get(room).delete(socket.id);
        io.to(room).emit('clientCount', roomSockets.get(room).size);
      }
      if (roomUsers.has(room)) {
        roomUsers.get(room).delete(socket.id);
        io.to(room).emit('userList', Array.from(roomUsers.get(room).values()));
      }
    }
  });

  // 5. Client done relay (client -> host)
  socket.on('clientDone', (data) => {
    const room = socket.data.room;
    if (room) socket.to(room).emit('clientDone', data);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server listening on http://0.0.0.0:${PORT}`);
});
