const express = require('express');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { Server } = require('socket.io');
const mongoose = require('mongoose');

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
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY)
  });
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
      // Put synced lyrics results first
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

// ── Video Extraction (yt-dlp) & AI Shot Analysis (Gemini 2.5 Flash) ──────────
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
  '你是一名专业的舞蹈翻跳摄影指导。请仔细观看整段舞蹈视频，按时间顺序分析每一次「镜头切换」或「明显运镜/构图变化」，生成拍摄分镜时间轴。',
  '请严格输出合法的 JSON 对象，格式如下（不要输出任何 Markdown 代码块或多余解释）：',
  '{',
  '  "shots": [',
  '    {',
  '      "time": 0.0,',
  '      "subject": "简短描述当前画面重点拍摄的人（用站位+衣着特征，如：全员、中间黑衣、左侧白T、右二红裙）",',
  '      "camera": "简短的景别与运镜手法（如：全景固定、中景推近、特写跟拍、左移横摇、拉远全景、低机位仰拍、切镜特写）"',
  '    }',
  '  ]',
  '}',
  '要求：',
  '1. time 为数字（单位：秒，可保留1位小数），按从小到大排列，从视频开始一直覆盖到结尾。',
  '2. 如果视频有硬切镜头，精准标出每次切镜的秒数；如果是一镜到底跟拍，在焦点人物切换或运镜手法明显变化时分段。',
  '3. 同一段视频中，尽量对同一个舞者保持一致的衣着特征称呼（例如一直叫「黑衣短发」或「白T」），方便摄影师后续一键替换成真实舞者名字。',
  '4. subject 和 camera 必须精炼（每个不超过12个中文字），适合拍摄现场手机屏幕快速扫视。'
].join('\n');

function parseGeminiShots(genJson) {
  const rawText = genJson?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
  const parsed = JSON.parse(cleaned);
  const rawShots = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.shots) ? parsed.shots : []);
  return rawShots
    .map(s => ({
      time: Math.max(0, Number(s.time) || 0),
      subject: String(s.subject || '').trim(),
      camera: String(s.camera || '').trim()
    }))
    .filter(s => s.subject || s.camera)
    .sort((a, b) => a.time - b.time);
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

// POST /api/video/analyze-url  { url, model? } -> Gemini direct YouTube URL analysis (zero download!)
app.post('/api/video/analyze-url', async (req, res) => {
  const apiKey = (process.env.GEMINI_API_KEY || req.headers['x-gemini-key'] || '').trim();
  if (!apiKey) {
    return res.status(503).json({
      error: '服务器未配置 GEMINI_API_KEY 环境变量'
    });
  }
  const rawUrl = String(req.body?.url || '').trim();
  if (!rawUrl) return res.status(400).json({ error: '缺少视频链接' });

  const model = resolveGeminiModel(req.body?.model);

  try {
    const genRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              { file_data: { mime_type: 'video/mp4', file_uri: rawUrl } },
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
    res.json({ shots });
  } catch (e) {
    res.status(502).json({ error: e.message || 'AI 分镜分析失败' });
  }
});

// POST /api/video/analyze  (raw video/* body) -> Gemini 2.5 Flash storyboard JSON
app.post(
  '/api/video/analyze',
  express.raw({ type: ['video/*', 'application/octet-stream'], limit: '80mb' }),
  async (req, res) => {
    const apiKey = (process.env.GEMINI_API_KEY || req.headers['x-gemini-key'] || '').trim();
    if (!apiKey) {
      return res.status(503).json({
        error: '服务器未配置 GEMINI_API_KEY 环境变量（请在 Cloud Run 环境变量中配置你的 Gemini API Key）'
      });
    }

    const videoBuf = req.body;
    if (!Buffer.isBuffer(videoBuf) || !videoBuf.length) {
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

      // 4. Ask Gemini 3.5 Flash Lite to analyze dance shots & camera movements
      const prompt = [
        '你是一名专业的舞蹈翻跳摄影指导。请仔细观看整段舞蹈视频，按时间顺序分析每一次「镜头切换」或「明显运镜/构图变化」，生成拍摄分镜时间轴。',
        '请严格输出合法的 JSON 对象，格式如下（不要输出任何 Markdown 代码块或多余解释）：',
        '{',
        '  "shots": [',
        '    {',
        '      "time": 0.0,',
        '      "subject": "简短描述当前画面重点拍摄的人（用站位+衣着特征，如：全员、中间黑衣、左侧白T、右二红裙）",',
        '      "camera": "简短的景别与运镜手法（如：全景固定、中景推近、特写跟拍、左移横摇、拉远全景、低机位仰拍、切镜特写）"',
        '    }',
        '  ]',
        '}',
        '要求：',
        '1. time 为数字（单位：秒，可保留1位小数），按从小到大排列，从视频开始一直覆盖到结尾。',
        '2. 如果视频有硬切镜头，精准标出每次切镜的秒数；如果是一镜到底跟拍，在焦点人物切换或运镜手法明显变化时分段。',
        '3. 同一段视频中，尽量对同一个舞者保持一致的衣着特征称呼（例如一直叫「黑衣短发」或「白T」），方便摄影师后续一键替换成真实舞者名字。',
        '4. subject 和 camera 必须精炼（每个不超过12个中文字），适合拍摄现场手机屏幕快速扫视。'
      ].join('\n');

      const model = resolveGeminiModel(req.query?.model || req.headers['x-gemini-model']);
      const genRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { file_data: { mime_type: fileObj.mimeType || mimeType, file_uri: fileObj.uri } },
                { text: prompt }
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
      const rawText = genJson?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
      const parsed = JSON.parse(cleaned);
      const rawShots = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.shots) ? parsed.shots : []);

      const shots = rawShots
        .map(s => ({
          time: Math.max(0, Number(s.time) || 0),
          subject: String(s.subject || '').trim(),
          camera: String(s.camera || '').trim()
        }))
        .filter(s => s.subject || s.camera)
        .sort((a, b) => a.time - b.time);

      res.json({ shots });
    } catch (e) {
      res.status(502).json({ error: e.message || 'AI 分镜分析失败' });
    } finally {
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
if (process.env.MONGODB_URI) {
  mongoose.connect(process.env.MONGODB_URI)
    .then(() => console.log('MongoDB connected'))
    .catch(err => console.error('MongoDB connection error:', err));
} else {
  console.warn('MONGODB_URI not set — song library API disabled');
}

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

// Admin auth middleware — requires X-Admin-Key header matching ADMIN_KEY env var
function adminOnly(req, res, next) {
  const key = req.headers['x-admin-key'];
  const expected = process.env.ADMIN_KEY;
  if (!expected) return res.status(503).json({ error: 'ADMIN_KEY not configured on server' });
  if (key !== expected) return res.status(401).json({ error: '管理员密钥不正确' });
  next();
}

function dbRequired(req, res, next) {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({ error: '数据库未连接，请设置 MONGODB_URI 环境变量' });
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
