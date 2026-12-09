/**
 * 生成演练数据：
 *  - 62 个互不相同的合成片段（要求 >= 60）
 *  - 每片段至多两个版本（v1 原版 / v2 修订版）
 *  - 每版字幕线索 12..90 对（上限 90），含一处合法静音段
 *  - 每版本一个 16kHz/16bit 单声道 PCM WAV，线索区间发声、间隙静音
 *  - catalog / cues / receipts / corrections / requests 日志
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const AUDIO_DIR = path.join(DATA, 'audio');
const CUES_DIR = path.join(DATA, 'cues');
const SAMPLE_RATE = 16000;
const SEG_COUNT = 62;                 // >= 60 个互不相同片段
const UNPLAYABLE_ID = 'seg-060';      // 临时不可播资料
const TOPICS = [
  '码头工人排班', '老街布店兴衰', '公社广播站', '知青返城', '渔业合作社',
  '县城电影院', '供销社票证', '民办教师', '围垦工程', '巷弄裁缝铺',
  '轮渡夜航', '农具厂改制', '茶市行情', '林场伐木', '居委会调解',
];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function writeWav(file, pcm) {
  const byteLen = pcm.length * 2;           // 16bit 单声道：字节数 = 采样数 × 2
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + byteLen, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);            // PCM
  header.writeUInt16LE(1, 22);            // 单声道
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(byteLen, 40);
  fs.writeFileSync(file, Buffer.concat([header, Buffer.from(pcm.buffer)]));
}

function buildCues(segId, version, cueCount, rng) {
  const cues = [];
  let cursor = 0.5;                       // 开头静音
  const base = 170 + Number(segId.slice(4)) * 5 + (version - 1) * 2.5;
  const silentSeq = Math.floor(cueCount / 2);   // 合法静音段位置
  const durScale = cueCount >= 80 ? 0.7 : 1;    // 90 线索版压缩时长
  for (let seq = 0; seq < cueCount; seq++) {
    const gap = 0.1 + rng() * 0.06;      // 间隙 0.10~0.16s，保证 <=180ms 对齐预算
    const dur = (1.5 + rng() * 1.6) * durScale;
    const start = +(cursor + gap).toFixed(3);
    const end = +(start + dur).toFixed(3);
    const id = `${segId}-v${version}-c${String(seq).padStart(3, '0')}`;
    const freq = +(base + seq * 3.5).toFixed(1);
    const silent = seq === silentSeq;
    const text = silent
      ? `[静音段] 第 ${seq + 1} 句：受访者长时间停顿，仅有环境声`
      : `第 ${seq + 1} 句（v${version}）：${TOPICS[seq % TOPICS.length]}的口述记录，` +
        `编号 ${seq + 1}，频率 ${freq}Hz，${version === 2 ? '修订措辞。' : '原始措辞。'}`;
    cues.push({ id, seq, start, end, freq, silent, text });
    cursor = end;
  }
  return { cues, duration: +(cursor + 0.5).toFixed(3) };
}

function buildAudio(cues, duration) {
  const total = Math.ceil(duration * SAMPLE_RATE);
  const pcm = new Int16Array(total);
  const fade = Math.floor(SAMPLE_RATE * 0.02);
  for (const cue of cues) {
    if (cue.silent) continue;             // 合法静音段：区间内不发声
    const s = Math.floor(cue.start * SAMPLE_RATE);
    const e = Math.min(total, Math.floor(cue.end * SAMPLE_RATE));
    const w = 2 * Math.PI * cue.freq / SAMPLE_RATE;
    for (let i = s; i < e; i++) {
      const k = i - s;
      let env = 1;
      if (k < fade) env = k / fade;
      else if (e - k < fade) env = (e - k) / fade;
      pcm[i] = Math.round(14000 * env * Math.sin(w * k));
    }
  }
  return pcm;
}

function main() {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  fs.mkdirSync(CUES_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA, 'requests.log'), '');
  fs.writeFileSync(path.join(DATA, 'receipts.json'), JSON.stringify([], null, 2));
  fs.writeFileSync(path.join(DATA, 'corrections.json'), JSON.stringify({}, null, 2));

  const catalog = { generatedAt: new Date().toISOString(), sampleRate: SAMPLE_RATE, segments: [] };
  for (let i = 0; i < SEG_COUNT; i++) {
    const id = `seg-${String(i).padStart(3, '0')}`;
    const unplayable = id === UNPLAYABLE_ID;
    const segment = {
      id,
      title: `口述片段 ${i + 1}：${TOPICS[i % TOPICS.length]}`,
      unplayable,
      versions: [],
    };
    for (const version of [1, 2]) {
      const rng = mulberry32(1000 + i * 31 + version * 7);
      const cueCount = i < 2 ? 90 : 12 + Math.floor(rng() * 40);  // 上限 90
      const { cues, duration } = buildCues(id, version, cueCount, rng);
      fs.writeFileSync(path.join(CUES_DIR, `${id}-v${version}.json`),
        JSON.stringify({ segmentId: id, version, duration, cues }, null, 1));
      if (!unplayable) {
        const pcm = buildAudio(cues, duration);
        writeWav(path.join(AUDIO_DIR, `${id}-v${version}.wav`), pcm);
      }
      segment.versions.push({
        version, duration: +duration.toFixed(2), cueCount,
        audioUrl: `/audio/${id}-v${version}.wav`,
      });
    }
    catalog.segments.push(segment);
    console.log(`生成 ${id} v1/v2，线索 ${segment.versions.map(v => v.cueCount).join('/')}，不可播=${unplayable}`);
  }
  fs.writeFileSync(path.join(DATA, 'catalog.json'), JSON.stringify(catalog, null, 1));
  console.log(`完成：${SEG_COUNT} 个片段，数据目录 ${DATA}`);
}

main();
