/**
 * 端到端验收演练（Puppeteer + 全新 Chrome 会话）
 * 覆盖：
 *  T1 空闲目录：3s 内无音频/字幕传输，脚本 <=144KiB，请求留痕
 *  T2 打开+两次跳转：音频传输量、首句对齐延时、两种网络时序下区分读入范围与访问耗时
 *  T3 乱序（第一段慢、第二段先到）：只承诺最终确认选择，过期响应丢弃
 *  T4 连续切换 8 次后暂停回目录：音频网络字节停止增长
 *  T5 首次启播前后目录动作控件平移 <= 8 CSS px
 *  T6 播放时钟对齐 <=180ms：精确边界、相邻有声段、合法静音段、变速/暂停/重开
 *  T7 签收固化版本句段；修订后旧条复听旧内容，新条定位当前版
 *  T8 不可播资料：目录可导航，无虚假签收，服务端 409 留痕
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8090';
const DATA = path.join(__dirname, '..', 'data');
const LIMIT_180MS = 0.18;
const KIB144 = 144 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

/* CDP 网络追踪：按 URL 分类统计字节、Range/Content-Range 与耗时 */
class NetTracker {
  constructor(page) {
    this.page = page; this.reqs = new Map(); this.events = [];
  }
  async attach() {
    this.cdp = await this.page.target().createCDPSession();
    await this.cdp.send('Network.enable');
    this.cdp.on('Network.requestWillBeSent', (e) => {
      const r = { id: e.requestId, url: e.request.url, method: e.request.method,
        range: e.request.headers.Range || e.request.headers.range || '',
        sent: e.timestamp, status: 0, bytes: 0, encoded: 0, ttfb: 0, finished: 0, mime: '' };
      this.reqs.set(e.requestId, r); this.events.push(['sent', e.timestamp, r.url]);
    });
    this.cdp.on('Network.responseReceived', (e) => {
      const r = this.reqs.get(e.requestId);
      if (!r) return;
      r.status = e.response.status; r.mime = e.response.mimeType;
      r.contentRange = e.response.headers['content-range'] || '';
      r.ttfb = (e.timestamp - r.sent) * 1000;   // CDP 时间戳为秒，统一换算毫秒
    });
    this.cdp.on('Network.dataReceived', (e) => {
      const r = this.reqs.get(e.requestId);
      if (r) r.bytes += e.dataLength;
    });
    this.cdp.on('Network.loadingFinished', (e) => {
      const r = this.reqs.get(e.requestId);
      if (!r) return;
      r.finished = (e.timestamp - r.sent) * 1000;
      r.encoded = e.encodedDataLength || 0;
      if (!r.bytes) r.bytes = r.encoded;
    });
  }
  all() { return [...this.reqs.values()]; }
  by(part) { return this.all().filter((r) => r.url.includes(part)); }
  audioBytes() { return this.by('/audio/').reduce((s, r) => s + r.bytes, 0); }
  scriptBytes() { return this.all().filter((r) => /javascript/.test(r.mime) || r.url.endsWith('.js')).reduce((s, r) => s + r.bytes, 0); }
}

async function newPage(browser) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: 1360, height: 900 });
  return { context, page };
}
async function openSite(page) { await page.goto(BASE, { waitUntil: 'networkidle0' }); }

async function main() {
  // 清空留痕与签收，保证演练可重复
  fs.writeFileSync(path.join(DATA, 'requests.log'), '');
  fs.writeFileSync(path.join(DATA, 'receipts.json'), '[]');

  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: process.env.CHROME_BIN || '/tmp/chrome-linux-arm64/chrome',
    protocolTimeout: 60000,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required',
      '--allow-file-access-from-files', '--mute-audio', '--disable-gpu', '--disable-dev-shm-usage'],
  });

  /* ---------------- T1 空闲目录 ---------------- */
  {
    const { context, page } = await newPage(browser);
    const net = new NetTracker(page); await net.attach();
    const t0 = Date.now();
    await openSite(page);
    await sleep(3000);
    const audio = net.by('/audio/'), cues = net.by('/api/cues/'), js = net.scriptBytes();
    check('T1 空闲3s无音频传输', audio.length === 0, `音频请求数=${audio.length}`);
    check('T1 空闲3s无字幕/对听资源传输', cues.length === 0, `字幕请求数=${cues.length}`);
    check('T1 可执行脚本合计 ≤ 144 KiB', js <= KIB144, `${js} B / ${KIB144} B`);
    const log = await page.evaluate(async () => (await (await fetch('/api/requests')).json()));
    check('T1 空闲目录请求已留痕', log.length >= 3 && log.every((r) => !r.url.includes('/audio/') && !r.url.includes('/api/cues/')),
      `留痕 ${log.length} 条: ${[...new Set(log.map((r) => r.url))].join(', ')}`);
    check('T1 目录含 62 个片段', await page.evaluate(() => window.__APP.state.catalog.segments.length) === 62);
    check('T1 每片段至多两版、每版线索 ≤90', await page.evaluate(() => {
      const segs = window.__APP.state.catalog.segments;
      return segs.every((s) => s.versions.length === 2 && s.versions.every((v) => v.cueCount <= 90 && v.cueCount >= 1));
    }));
    await context.close();
  }

  /* ---------------- T2 打开 + 两次跳转，两种网络时序 ---------------- */
  async function jumpScenario(label, throttle) {
    const { context, page } = await newPage(browser);
    const net = new NetTracker(page); await net.attach();
    if (throttle) await net.cdp.send('Network.emulateNetworkConditions',
      { offline: false, latency: throttle.latency, downloadThroughput: throttle.down, uploadThroughput: 1e6 });
    await openSite(page);
    const idx = 5;
    const segId = `seg-${String(idx).padStart(3, '0')}`;

    await page.$$eval('.catalog-row .open-v1', (bs, i) => bs[i].click(), idx);
    await page.waitForFunction((id) => window.__APP.state.audioKey === id, { timeout: 15000 }, `${segId}:1`);
    const cues = await page.evaluate(() => window.__APP.state.cues);
    check(`${label} 字幕线索数在 1..90`, cues.length <= 90 && cues.length >= 1, `${cues.length} 条`);

    // 首句：点击第一条字幕（跳转），再由用户点击播放
    await page.$$eval('.cue-item', (els) => els[0].click());
    const alignT0 = Date.now();
    await page.click('#btn-play');
    await page.waitForFunction(() => { const a = document.querySelector('#audio'); return !a.paused && a.readyState >= 3; },
      { timeout: 15000 });
    const firstAlignMs = Date.now() - alignT0;

    // 两次合法跳转到中段与后段字幕
    const target1 = cues[Math.floor(cues.length * 0.4)];
    const target2 = cues[Math.floor(cues.length * 0.8)];
    await page.evaluate((id) => {
      const li = document.querySelector(`.cue-item[data-cue-id="${id}"]`); li.click();
    }, target1.id);
    await sleep(150);
    await page.evaluate((id) => {
      const li = document.querySelector(`.cue-item[data-cue-id="${id}"]`); li.click();
    }, target2.id);
    await page.waitForFunction((id) => window.__APP.state.activeCueId === id, { timeout: 5000 }, target2.id);
    const clock = await page.evaluate(() => ({ t: document.querySelector('#audio').currentTime, key: window.__APP.state.audioKey }));
    const inWindow = clock.t >= target2.start && clock.t <= target2.end + LIMIT_180MS;
    check(`${label} 连跳两次后声音时钟落在第二段字幕窗口`, inWindow,
      `t=${clock.t.toFixed(3)}s，窗口 ${target2.start}–${target2.end}s，key=${clock.key}`);

    await sleep(800);
    const audioReqs = net.by('/audio/');
    const totalAudio = net.audioBytes();
    const ranges = audioReqs.map((r) => `${r.range || '无Range'}→${r.contentRange || '完整'} ${r.bytes}B ttfb=${Math.round(r.ttfb)}ms 耗时=${Math.round(r.finished)}ms`);
    check(`${label} 实际音频已分范围传输`, totalAudio > 0 && audioReqs.some((r) => r.status === 206),
      `总 ${totalAudio} B，${audioReqs.length} 个请求`);
    if (!throttle) check(`${label} 首句对齐延时 ≤ 3000ms`, firstAlignMs <= 3000, `${firstAlignMs} ms`);
    else console.log(`   ↳ ${label} 首句对齐延时（受网络限速影响，仅量取）：${firstAlignMs} ms`);
    console.log(`   ↳ ${label} 读入范围 vs 访问耗时：${ranges.join(' | ')}`);
    await context.close();
    return { label, totalAudio, firstAlignMs, ranges };
  }
  const fast = await jumpScenario('T2a 局域网时序', null);
  const slow = await jumpScenario('T2b 高延迟时序(400ms/2Mbps)', { latency: 400, down: 256 * 1024 });
  const ttfbOf = (r) => Number((r.ranges.join(' ').match(/ttfb=(\d+)/) || [0, 0])[1]);
  check('T2 两种时序区分读入范围与访问耗时：慢网 TTFB 显著高于快网',
    ttfbOf(slow) > ttfbOf(fast) + 150,
    `快网 TTFB ${ttfbOf(fast)}ms / 慢网 TTFB ${ttfbOf(slow)}ms；传输 ${fast.totalAudio}B vs ${slow.totalAudio}B`);

  /* ---------------- T3 乱序：第一段延迟、第二段先到 ---------------- */
  {
    const { context, page } = await newPage(browser);
    await openSite(page);
    // 直接走应用函数，给第一次打开注入 1600ms 服务端延迟，随即打开第二段。
    // 注意 evaluate 会 await 返回的 Promise，因此用 void 丢弃，保证两个请求并发
    await page.evaluate(() => { void window.__APP.openSegment('seg-010', 1, { netdelay: 1600 }); });
    await sleep(120);
    await page.evaluate(() => { void window.__APP.openSegment('seg-011', 1); });
    await page.waitForFunction(() => window.__APP.state.audioKey === 'seg-011:1', { timeout: 8000 });
    const afterFast = await page.evaluate(() => ({
      key: window.__APP.state.audioKey, stale: window.__APP.state.metrics.staleResponses,
      title: document.querySelector('#player-meta').textContent,
    }));
    check('T3 第二段先确认时界面只承诺第二段', afterFast.key === 'seg-011:1' && afterFast.title.includes('seg-011'));
    await sleep(1900); // 等迟到的第一段响应返回
    const afterLate = await page.evaluate(() => ({
      key: window.__APP.state.audioKey, stale: window.__APP.state.metrics.staleResponses,
      title: document.querySelector('#player-meta').textContent,
      audioSrc: document.querySelector('#audio').getAttribute('src'),
    }));
    check('T3 迟到的第一段响应被令牌丢弃', afterLate.key === 'seg-011:1' && afterLate.stale >= 1,
      `stale=${afterLate.stale}，audioSrc=${afterLate.audioSrc}`);

    // 同段内连按两个字幕条目：最终时钟必须是第二次点击的位置
    await page.$$eval('.cue-item', (els) => { els[2].click(); });
    await sleep(60);
    await page.$$eval('.cue-item', (els) => { els[6].click(); });
    const cues = await page.evaluate(() => window.__APP.state.cues);
    await page.waitForFunction((id) => window.__APP.state.activeCueId === id, { timeout: 4000 }, cues[6].id);
    const t = await page.evaluate(() => document.querySelector('#audio').currentTime);
    check('T3 同段连按两次跳转，声音从第二次点击位置继续',
      Math.abs(t - cues[6].start) <= LIMIT_180MS, `currentTime=${t.toFixed(3)} vs ${cues[6].start}`);
    await context.close();
  }

  /* ---------------- T4 连续切换 8 次后回目录，音频字节停止 ---------------- */
  {
    const { context, page } = await newPage(browser);
    const net = new NetTracker(page); await net.attach();
    await openSite(page);
    for (let i = 0; i < 8; i++) {
      await page.$$eval('.catalog-row .open-v1', (bs, k) => bs[k].click(), 20 + i);
      await page.waitForFunction((id) => window.__APP.state.audioKey === id, { timeout: 8000 },
        `seg-${String(20 + i).padStart(3, '0')}:1`);
      await page.click('#btn-play').catch(() => {});
      await sleep(250);
      if (i < 7) await page.click('#btn-back');
    }
    await page.click('#btn-pause').catch(() => {});
    await page.click('#btn-back');
    await page.waitForSelector('#view-catalog:not(.hidden)');
    const bytesBefore = net.audioBytes();
    await sleep(3000);
    const bytesAfter = net.audioBytes();
    check('T4 暂停回目录后浏览器音频网络字节停止增长', bytesAfter === bytesBefore,
      `${bytesBefore} B → ${bytesAfter} B（8 次切换累计）`);
    await context.close();
  }

  /* ---------------- T5 启播前后目录动作控件平移 ≤8px ---------------- */
  {
    const { context, page } = await newPage(browser);
    await openSite(page);
    const rectBefore = await page.$eval('.catalog-row .open-v1', (el) => {
      const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    await page.$$eval('.catalog-row .open-v1', (bs) => bs[3].click());
    await page.waitForFunction(() => window.__APP.state.audioKey === 'seg-003:1');
    await page.click('#btn-play');
    await sleep(600);
    await page.click('#btn-pause');
    await page.click('#btn-back');
    await page.waitForSelector('#view-catalog:not(.hidden)');
    const rectAfter = await page.$eval('.catalog-row .open-v1', (el) => {
      const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    const dx = Math.abs(rectAfter.x - rectBefore.x), dy = Math.abs(rectAfter.y - rectBefore.y);
    const dw = Math.abs(rectAfter.w - rectBefore.w), dh = Math.abs(rectAfter.h - rectBefore.h);
    check('T5 目录动作控件平移 ≤ 8 CSS px', Math.max(dx, dy, dw, dh) <= 8,
      `Δx=${dx}px Δy=${dy}px Δw=${dw}px Δh=${dh}px`);
    await context.close();
  }

  /* ---------------- T6 播放时钟对齐：边界/相邻有声/静音/变速/暂停/重开 ---------------- */
  {
    const { context, page } = await newPage(browser);
    const net = new NetTracker(page); await net.attach();
    await openSite(page);
    await page.$$eval('.catalog-row .open-v1', (bs) => bs[0].click());
    await page.waitForFunction(() => window.__APP.state.audioKey === 'seg-000:1');
    const cues = await page.evaluate(() => window.__APP.state.cues);

    // 数据面：所有间隙 <=180ms，且存在静音段
    const maxGap = Math.max(...cues.slice(1).map((c, i) => +(c.start - cues[i].end).toFixed(3)));
    check('T6 字幕间隙均 ≤180ms', maxGap <= LIMIT_180MS, `最大间隙 ${maxGap}s`);
    const silent = cues.find((c) => c.silent);
    check('T6 存在一处合法静音段', !!silent, silent && `${silent.id} @ ${silent.start}–${silent.end}s`);

    // 静音段实际服务字节全零（通过 Range 取该段 PCM）
    const zeroOk = await page.evaluate(async (c) => {
      const sr = 16000, bps = 2, hdr = 44;
      const s = hdr + Math.floor(c.start * sr) * bps, e = hdr + Math.floor(c.end * sr) * bps - 1;
      const res = await fetch(`/audio/seg-000-v1.wav`, { headers: { Range: `bytes=${s}-${e}` } });
      const buf = new Int16Array(await res.arrayBuffer());
      return { status: res.status, len: buf.length, allZero: buf.every((v) => v === 0) };
    }, silent);
    check('T6 静音段经 Range 读入的 PCM 全零且 206', zeroOk.status === 206 && zeroOk.allZero,
      `${zeroOk.len} 个采样`);

    await page.click('#btn-play');
    await page.waitForFunction(() => !document.querySelector('#audio').paused);

    // 实时轮询：声音时钟必须始终落在当前字幕窗口（有声段）；
    // 间隙仅 0.10~0.16s，轮询采样可能整体跳过，间隙行为另以受控测量验证
    const live = await page.evaluate(async (limit) => {
      const audio = document.querySelector('#audio');
      const cueAt = window.__APP.cueAt;
      let maxOutside = 0, voiced = 0, inGap = 0;
      const t0 = performance.now();
      while (performance.now() - t0 < 6000) {
        const t = audio.currentTime, c = cueAt(t);
        if (c) {
          voiced++;
          maxOutside = Math.max(maxOutside, Math.max(0, c.start - t, t - c.end));
        } else {
          inGap++;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      return { maxOutside, voiced, inGap };
    }, LIMIT_180MS);
    check('T6 实时播放时钟与字幕窗口偏差 ≤180ms', live.maxOutside <= LIMIT_180MS && live.voiced > 20,
      `最大越界 ${live.maxOutside.toFixed(3)}s，有声采样 ${live.voiced} 次`);

    // 受控间隙测量：定位到相邻两句的正中间，时钟距最近字幕边界必须 ≤180ms
    const gap = await page.evaluate(async () => {
      const cues = window.__APP.state.cues;
      const mid = (cues[2].end + cues[3].start) / 2;
      const half = (cues[3].start - cues[2].end) / 2;
      await window.__APP.seekTo(mid, true);
      const t = document.querySelector('#audio').currentTime;
      const nearest = Math.min(Math.abs(t - cues[2].end), Math.abs(t - cues[3].start));
      return { mid, half, t, nearest, inside: window.__APP.cueAt(t) === null };
    });
    check('T6 合法静音间隙内时钟距最近边界 ≤180ms',
      gap.inside && gap.nearest <= LIMIT_180MS && gap.half <= LIMIT_180MS,
      `间隙中点 ${gap.mid.toFixed(3)}s，时钟 ${gap.t.toFixed(3)}s，距边界 ${gap.nearest.toFixed(3)}s`);

    // 精确边界：媒体时钟按音频帧量化，seek 可能越过边界数十毫秒，
    // 按规格以“距目标句段 ≤180ms”判定对齐（内侧点与末条右端闭合点）
    const boundary = await page.evaluate(async () => {
      const audio = document.querySelector('#audio');
      const cues = window.__APP.state.cues;
      const dist = (c, t) => (t < c.start ? c.start - t : t > c.end ? t - c.end : 0);
      const b = cues[3];
      await window.__APP.seekTo(b.end - 0.03, true);
      const tIn = audio.currentTime;
      const last = cues[cues.length - 1];
      await window.__APP.seekTo(last.end, true);
      const tLast = audio.currentTime;
      return {
        inDist: dist(b, tIn), inId: b.id, tIn, endIn: b.end,
        lastDist: dist(last, tLast), tLast, endLast: last.end,
      };
    });
    check('T6 精确区间边界保持对齐（≤180ms）',
      boundary.inDist <= LIMIT_180MS && boundary.lastDist <= LIMIT_180MS,
      `内侧点 ${boundary.tIn.toFixed(3)}/${boundary.endIn} 偏差 ${boundary.inDist.toFixed(3)}s；` +
      `末条右端 ${boundary.tLast.toFixed(3)}/${boundary.endLast} 偏差 ${boundary.lastDist.toFixed(3)}s`);

    // 相邻有声段 → 静音段 → 下一段的切换序列
    const seq = await page.evaluate(async (silentId) => {
      const audio = document.querySelector('#audio');
      const cues = window.__APP.state.cues;
      const si = cues.findIndex((c) => c.id === silentId);
      audio.currentTime = cues[si - 1].start + 0.2;
      const seen = [];
      const t0 = performance.now();
      while (performance.now() - t0 < (cues[si].end - cues[si - 1].start + 1.5) * 1000) {
        const c = window.__APP.cueAt(audio.currentTime);
        const id = c ? c.id : null;
        if (id && seen[seen.length - 1] !== id) seen.push(id);
        await new Promise((r) => setTimeout(r, 80));
      }
      return { seen, expect: [cues[si - 1].id, cues[si].id, cues[si + 1].id] };
    }, silent.id);
    check('T6 相邻有声段与静音段切换序列正确',
      seq.expect.every((id) => seq.seen.includes(id)), `观测 ${seq.seen.length} 段：${seq.seen.join(' → ')}`);

    // 变速 1.5x：取 1.5s 窗口，时钟仍与字幕对齐（容器调度有抖动，取稳态速率）
    await page.select('#rate-select', '1.5');
    const rate = await page.evaluate(async () => {
      const audio = document.querySelector('#audio');
      audio.currentTime = window.__APP.state.cues[5].start;
      await new Promise((r) => setTimeout(r, 400));
      const t1 = audio.currentTime, w1 = performance.now();
      await new Promise((r) => setTimeout(r, 1500));
      const t2 = audio.currentTime, w2 = performance.now();
      const c = window.__APP.cueAt(t2);
      return { speed: (t2 - t1) / ((w2 - w1) / 1000), inside: c && t2 >= c.start && t2 <= c.end };
    });
    check('T6 1.5x 变速下时钟仍对齐字幕窗口', Math.abs(rate.speed - 1.5) <= 0.35 && rate.inside,
      `实测速率 ${rate.speed.toFixed(2)}x`);

    // 暂停：时钟冻结
    const frozen = await page.evaluate(async () => {
      const audio = document.querySelector('#audio');
      audio.pause();
      const t1 = audio.currentTime;
      await new Promise((r) => setTimeout(r, 700));
      return { t1, t2: audio.currentTime, paused: audio.paused };
    });
    check('T6 暂停后播放时钟冻结', frozen.paused && frozen.t2 === frozen.t1, `${frozen.t1}→${frozen.t2}`);

    // 回目录再打开：新会话状态重置、可重新播放
    await page.click('#btn-back');
    await page.waitForSelector('#view-catalog:not(.hidden)');
    await page.$$eval('.catalog-row .open-v1', (bs) => bs[0].click());
    await page.waitForFunction(() => window.__APP.state.audioKey === 'seg-000:1');
    const reopened = await page.evaluate(() => ({
      t: document.querySelector('#audio').currentTime,
      src: document.querySelector('#audio').getAttribute('src'),
      cues: window.__APP.state.cues.length,
    }));
    check('T6 回目录再打开可用且时钟归零', reopened.t === 0 && reopened.cues === 90,
      `currentTime=${reopened.t}，线索=${reopened.cues}`);
    await context.close();
  }

  /* ---------------- T7 签收 / 修订 / 复听 ---------------- */
  {
    const { context, page } = await newPage(browser);
    await openSite(page);
    await page.$$eval('.catalog-row .open-v1', (bs) => bs[1].click());
    await page.waitForFunction(() => window.__APP.state.audioKey === 'seg-001:1');
    // 跳到第 4 句并签收
    const cue = await page.evaluate(() => window.__APP.state.cues[3]);
    await page.evaluate((id) => document.querySelector(`.cue-item[data-cue-id="${id}"]`).click(), cue.id);
    await page.click('#btn-play');
    await sleep(300);
    const [resp] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/receipts') && r.request().method() === 'POST'),
      page.click('#btn-sign'),
    ]);
    const r1 = await resp.json();
    check('T7 签收引用条固化当时版本与句段',
      r1.segmentId === 'seg-001' && r1.version === 1 && r1.cueId === cue.id && r1.text === cue.text,
      r1.receiptId);

    // 修订同一句字幕（先点“修订”进入编辑态，再改文本并保存）
    const revisedText = `【修订 ${Date.now()}】第 4 句的新校对措辞，与旧引用条不同。`;
    const [corr] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/corrections') && r.request().method() === 'POST'),
      page.evaluate(async ({ id, text }) => {
        const li = document.querySelector(`.cue-item[data-cue-id="${id}"]`);
        li.querySelector('.cue-save').click();                 // 进入编辑态
        await new Promise((r) => setTimeout(r, 50));
        li.querySelector('.cue-text').textContent = text;
        li.querySelector('.cue-save').click();                 // 保存并提交
      }, { id: cue.id, text: revisedText }),
    ]);
    check('T7 字幕修订已落库', corr.ok(), (await corr.json()).cue?.revisedAt ? 'revisedAt 已记录' : '');

    // 旧引用条复听：快照原文不变，复听定位到 v1 同一句
    await page.click('#tab-receipts');
    await page.waitForSelector('.receipt-card');
    const oldQuote = await page.$eval('.receipt-card .quote', (el) => el.textContent);
    check('T7 旧引用条保留修订前原文', oldQuote.includes(cue.text) && !oldQuote.includes(revisedText));
    await Promise.all([
      page.waitForFunction((id) => window.__APP.state.activeCueId === id, { timeout: 6000 }, cue.id),
      page.click('.receipt-card .btn.primary'),
    ]);
    // 音源重载会瞬时归零，轮询到稳定时钟后再断言
    await page.waitForFunction((start) =>
      Math.abs(document.querySelector('#audio').currentTime - start) <= LIMIT_180MS,
      { timeout: 6000 }, cue.start);
    const replay = await page.evaluate(() => ({
      t: document.querySelector('#audio').currentTime,
      active: window.__APP.state.activeCueId,
      version: window.__APP.state.version,
      banner: document.querySelector('#receipt-banner').textContent,
    }));
    check('T7 旧引用条可按当时版本复听并定位原句段',
      replay.version === 1 && replay.active === cue.id && Math.abs(replay.t - cue.start) <= LIMIT_180MS,
      `t=${replay.t.toFixed(3)} vs ${cue.start}`);

    // 当前版重新签收：定位当前（修订后）文本
    await page.click('#btn-sign');
    await sleep(400);
    const receiptsOnDisk = JSON.parse(fs.readFileSync(path.join(DATA, 'receipts.json'), 'utf8'));
    const r2 = receiptsOnDisk[receiptsOnDisk.length - 1];
    check('T7 新签收定位当前版文本', r2.cueId === cue.id && r2.text === revisedText,
      `旧条文本长度 ${r1.text.length}，新条="${r2.text.slice(0, 24)}…"`);
    check('T7 两条签收各自独立且版本句段可追溯',
      receiptsOnDisk.length === 2 && receiptsOnDisk[0].text !== receiptsOnDisk[1].text);
    await context.close();
  }

  /* ---------------- T8 不可播资料 ---------------- */
  {
    const { context, page } = await newPage(browser);
    const net = new NetTracker(page); await net.attach();
    await openSite(page);
    const idx = 60;
    await page.$$eval('.catalog-row .open-v1', (bs, i) => bs[i].click(), idx);
    await page.waitForFunction(() => window.__APP.state.seg && window.__APP.state.seg.id === 'seg-060');
    const ui = await page.evaluate(() => ({
      warn: !document.querySelector('#unplayable-banner').classList.contains('hidden'),
      playDisabled: document.querySelector('#btn-play').disabled,
      signDisabled: document.querySelector('#btn-sign').disabled,
      cues: document.querySelectorAll('.cue-item').length,
    }));
    check('T8 不可播资料显示警示且播放/签收停用', ui.warn && ui.playDisabled && ui.signDisabled,
      `字幕仍可浏览 ${ui.cues} 条`);
    // 尝试直接拉音频与直接调签收：服务端 409
    const api = await page.evaluate(async () => {
      const a = await fetch('/audio/seg-060-v1.wav');
      const b = await fetch('/api/receipts', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'x', segmentId: 'seg-060', version: 1, cueId: 'seg-060-v1-c000' }),
      });
      return { audio: a.status, receipt: b.status };
    });
    check('T8 不可播音频与签收 API 均被拒绝(409)', api.audio === 409 && api.receipt === 409,
      JSON.stringify(api));
    check('T8 浏览器未产生不可播音频字节', net.by('/audio/seg-060').every((r) => r.status === 409 || r.bytes === 0));
    await page.click('#btn-back');
    await page.waitForSelector('#view-catalog:not(.hidden)');
    const nav = await page.evaluate(() => ({
      catalogVisible: !document.querySelector('#view-catalog').classList.contains('hidden'),
      rows: document.querySelectorAll('.catalog-row').length,
    }));
    check('T8 目录仍可导航', nav.catalogVisible && nav.rows === 62, `${nav.rows} 行`);
    const receipts = JSON.parse(fs.readFileSync(path.join(DATA, 'receipts.json'), 'utf8'));
    check('T8 无虚假签收记录', receipts.every((r) => r.segmentId !== 'seg-060'),
      `磁盘签收总数 ${receipts.length}`);
    const reqLog = await page.evaluate(async () => (await (await fetch('/api/requests')).json()));
    check('T8 拒绝事件已留痕', reqLog.some((r) => r.status === 409),
      `${reqLog.filter((r) => r.status === 409).length} 条 409`);
    await context.close();
  }

  await browser.close();

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n==== 验收结果：${passed}/${results.length} 通过 ====`);
  if (passed !== results.length) process.exit(1);
}

main().catch((e) => { console.error('演练中断：', e); process.exit(1); });
