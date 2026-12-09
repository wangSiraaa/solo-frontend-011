/**
 * 地方档案馆口述史对听站点 —— 纯 Node HTTP 服务
 * 能力：静态资源 + Range 音频、请求留痕、签收/修订 API、
 *       可注入网络延迟（?netdelay=ms 或 x-net-delay 头）用于两种网络时序演练
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const DATA = path.join(ROOT, 'data');
const PORT = Number(process.env.PORT || 8090);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
};

const LOG_FILE = path.join(DATA, 'requests.log');
function logRequest(rec) {
  // 追加打开：演练可随时截断日志文件，服务无需重启即可继续留痕
  fs.appendFile(LOG_FILE, JSON.stringify({ t: Date.now(), ...rec }) + '\n', () => {});
}
function sockBytes(res) { return res.socket ? res.socket.bytesWritten : 0; }

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'content-type': MIME['.json'], 'content-length': body.length });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => {
      chunks.push(c);
      if (Buffer.concat(chunks).length > 1e6) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

/** 带延迟的静态文件响应，支持 Range；返回实际写出字节数 */
function serveFile(req, res, filePath, extraHeaders = {}) {
  const delay = Number(req.headers['x-net-delay'] || 0);
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) { sendJson(res, 404, { error: 'not found' }); return; }
    const go = () => {
      if (res.writableEnded) return;
      const range = req.headers.range;
      const ext = path.extname(filePath);
      const headers = { 'content-type': MIME[ext] || 'application/octet-stream', 'accept-ranges': 'bytes', ...extraHeaders };
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        let start = m && m[1] ? Number(m[1]) : 0;
        let end = m && m[2] ? Number(m[2]) : stat.size - 1;
        if (isNaN(start) || start < 0) start = 0;
        if (isNaN(end) || end >= stat.size) end = stat.size - 1;
        if (start > end) { res.writeHead(416, { 'content-range': `bytes */${stat.size}` }); res.end(); return; }
        headers['content-range'] = `bytes ${start}-${end}/${stat.size}`;
        headers['content-length'] = end - start + 1;
        res.writeHead(206, headers);
        const stream = fs.createReadStream(filePath, { start, end });
        stream.on('error', () => res.destroy());
        stream.pipe(res);
        res.on('close', () => stream.destroy());
      } else {
        headers['content-length'] = stat.size;
        res.writeHead(200, headers);
        const stream = fs.createReadStream(filePath);
        stream.on('error', () => res.destroy());
        stream.pipe(res);
        res.on('close', () => stream.destroy());
      }
      res.on('finish', () => {
        logRequest({ method: req.method, url: req.url, status: res.statusCode, bytes: sockBytes(res),
          range: req.headers.range || '' });
      });
    };
    if (delay > 0) setTimeout(go, delay); else go();
  });
}

function loadReceipts() { return JSON.parse(fs.readFileSync(path.join(DATA, 'receipts.json'), 'utf8')); }
function saveReceipts(list) { fs.writeFileSync(path.join(DATA, 'receipts.json'), JSON.stringify(list, null, 2)); }
function loadCorrections() { return JSON.parse(fs.readFileSync(path.join(DATA, 'corrections.json'), 'utf8')); }
function cuePath(segId, version) { return path.join(DATA, 'cues', `${segId}-v${version}.json`); }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  const delay = Number(url.searchParams.get('netdelay') || req.headers['x-net-delay'] || 0);
  if (delay > 0) req.headers['x-net-delay'] = String(delay);

  try {
    if (req.method === 'GET' && p === '/api/catalog') {
      return serveFile(req, res, path.join(DATA, 'catalog.json'));
    }

    if (req.method === 'GET' && p.startsWith('/api/cues/')) {
      const segId = p.slice('/api/cues/'.length);
      const version = Number(url.searchParams.get('version') || 1);
      const catalog = JSON.parse(fs.readFileSync(path.join(DATA, 'catalog.json'), 'utf8'));
      const seg = catalog.segments.find((s) => s.id === segId);
      if (!seg || ![1, 2].includes(version)) return sendJson(res, 404, { error: 'unknown segment/version' });
      return serveFile(req, res, cuePath(segId, version));
    }

    if (req.method === 'GET' && p.startsWith('/audio/')) {
      const name = path.basename(p);
      if (!/^seg-\d{3}-v[12]\.wav$/.test(name)) return sendJson(res, 400, { error: 'bad audio name' });
      const segId = name.slice(0, 7);
      const catalog = JSON.parse(fs.readFileSync(path.join(DATA, 'catalog.json'), 'utf8'));
      const seg = catalog.segments.find((s) => s.id === segId);
      if (!seg || seg.unplayable) {
        logRequest({ method: req.method, url: req.url, status: 409, bytes: 0, note: 'unplayable' });
        return sendJson(res, 409, { error: '该资料临时不可播' });
      }
      req.url = url.pathname + url.search;   // 留痕保留查询串
      return serveFile(req, res, path.join(DATA, 'audio', name), { 'cache-control': 'no-store' });
    }

    if (req.method === 'GET' && p === '/api/receipts') {
      const sessionId = url.searchParams.get('sessionId') || '';
      const all = loadReceipts().filter((r) => !sessionId || r.sessionId === sessionId);
      res.on('finish', () => logRequest({ method: req.method, url: req.url, status: 200, bytes: sockBytes(res) }));
      return sendJson(res, 200, all);
    }

    if (req.method === 'POST' && p === '/api/receipts') {
      const body = await readJsonBody(req);
      const catalog = JSON.parse(fs.readFileSync(path.join(DATA, 'catalog.json'), 'utf8'));
      const seg = catalog.segments.find((s) => s.id === body.segmentId);
      if (!seg || seg.unplayable) {
        logRequest({ method: req.method, url: req.url, status: 409, bytes: 0, note: 'refused: unplayable' });
        return sendJson(res, 409, { error: '资料不可播，不能签收' });
      }
      const cuesDoc = JSON.parse(fs.readFileSync(cuePath(body.segmentId, body.version), 'utf8'));
      const cue = cuesDoc.cues.find((c) => c.id === body.cueId);
      if (!cue) return sendJson(res, 400, { error: '句段不存在' });
      const receipt = {
        receiptId: `rcp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        at: new Date().toISOString(),
        sessionId: body.sessionId,
        segmentId: body.segmentId,
        version: body.version,
        cueId: cue.id,
        seq: cue.seq,
        start: cue.start,
        end: cue.end,
        text: body.text || cue.text,           // 快照：签收当时的字幕原文
        audioUrl: `/audio/${body.segmentId}-v${body.version}.wav`,
        audioClock: Number(body.audioClock) || 0,
      };
      const list = loadReceipts();
      list.push(receipt);
      saveReceipts(list);
      logRequest({ method: req.method, url: req.url, status: 201, bytes: 0, receiptId: receipt.receiptId });
      return sendJson(res, 201, receipt);
    }

    if (req.method === 'POST' && p === '/api/corrections') {
      const body = await readJsonBody(req);
      const file = cuePath(body.segmentId, body.version);
      if (!fs.existsSync(file)) return sendJson(res, 404, { error: 'version not found' });
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      const cue = doc.cues.find((c) => c.id === body.cueId);
      if (!cue) return sendJson(res, 400, { error: 'cue not found' });
      const before = cue.text;
      cue.text = String(body.text || '').slice(0, 500);
      cue.revisedAt = new Date().toISOString();
      fs.writeFileSync(file, JSON.stringify(doc, null, 1));
      const history = loadCorrections();
      (history[body.cueId] ||= []).push({ at: cue.revisedAt, before, after: cue.text });
      fs.writeFileSync(path.join(DATA, 'corrections.json'), JSON.stringify(history, null, 2));
      logRequest({ method: req.method, url: req.url, status: 200, bytes: 0, cueId: cue.id });
      return sendJson(res, 200, { ok: true, cue });
    }

    if (req.method === 'GET' && p === '/api/requests') {
      const lines = fs.readFileSync(path.join(DATA, 'requests.log'), 'utf8').trim();
      return sendJson(res, 200, lines ? lines.split('\n').map(JSON.parse) : []);
    }

    // 静态前端
    if (req.method === 'GET') {
      const safe = p === '/' ? '/index.html' : p;
      const filePath = path.join(PUBLIC, path.normalize(safe).replace(/^(\.\.[/\\])+/, ''));
      if (!filePath.startsWith(PUBLIC) || !fs.existsSync(filePath)) return sendJson(res, 404, { error: 'not found' });
      res.on('finish', () => logRequest({ method: req.method, url: req.url, status: res.statusCode, bytes: sockBytes(res) }));
      return serveFile(req, res, filePath, { 'cache-control': 'no-store' });
    }
    sendJson(res, 405, { error: 'method not allowed' });
  } catch (e) {
    logRequest({ method: req.method, url: req.url, status: 500, bytes: 0, error: String(e.message) });
    if (!res.writableEnded) sendJson(res, 500, { error: e.message });
  }
});

server.listen(PORT, () => console.log(`档案馆对听站点已启动: http://127.0.0.1:${PORT}`));
