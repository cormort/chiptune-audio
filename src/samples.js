// 取樣樂器：真實錄音，不是合成。樣本放在公開的樣本庫（GitHub Pages，CORS 開放），
// 抓到之後存進 CacheStorage，之後離線也能用——service worker 只快取本站檔案，
// 樣本在別的 origin，所以要自己存一份。
//
// 三件事讓這件事變成「零依賴」而不是「bundled 10 MB 取樣」：
//   1. 只有被選到的樂器才抓（src/sample-library.js 的資料表列出檔名）。
//   2. 每個樂器最多留 18 個樣本，缺的中間音用播放速率內插（±2 個半音內幾乎聽不出來）。
//   3. 樣本還沒到（第一次選、或離線）時先用合成代理音（資料表的 `synth`），按鍵不會沒聲音。
//
// 另外有三個樂器（小提琴、大提琴、小號）用的是**有力度層**的版本：錄音放在 repo 裡
// （samples/velocity/，跟鼓組一樣同源、進 service worker 快取），資料在
// src/dynamic-library.js；它們覆蓋掉下面同名的遠端單層版本（見 MERGED）。
//
// 卡林巴琴（kalimba）也是 repo 內建的，理由不一樣：它是 kalimba.html 那把模擬器的主角，
// 打開頁面就該能彈，所以 17 個簧片的錄音（約 0.6 MB）跟鼓組一樣進預快取。
import { SAMPLE_LIBRARY as REMOTE_LIBRARY } from './sample-library.js';
import { DYNAMIC_INSTRUMENTS } from './dynamic-library.js';
import { KALIMBA_INSTRUMENT } from './kalimba-library.js';
import { FLUTE_INSTRUMENT } from './flute-library.js';
import { FLUTE_VIB_INSTRUMENT } from './flute-vib-library.js';
import { STRINGS_INSTRUMENT } from './strings-library.js';
import { GUITAR_INSTRUMENTS } from './guitar-library.js';

/** 遠端單層 + repo 內建（同名或同一個名字以內建的為準；卡林巴只有內建這一份）。 */
export const SAMPLE_LIBRARY = {
  // 平台鋼琴放最前面（UI 的順序照這張表；遠端表裡的 grand 已移除，所以要在這裡指定）
  grand: DYNAMIC_INSTRUMENTS.grand,
  ...REMOTE_LIBRARY,
  ...DYNAMIC_INSTRUMENTS,
  kalimba: KALIMBA_INSTRUMENT,
  // 內建長笛（C4–C7、每個音兩個 take）覆蓋遠端那個（同音域但每個音只有一個 take）
  flute: FLUTE_INSTRUMENT,
  // 有顫音的長笛（susvib）：想吹長音時自己選，GM 73 仍然用無顫音那個
  'flute-vib': FLUTE_VIB_INSTRUMENT,
  // 弦樂群：原本的取樣庫裡沒有這個樂器（GM 44-45／48-51 以前借獨奏小提琴／大提琴）
  strings: STRINGS_INSTRUMENT,
  // 吉他群：古典吉他（FreePats 西班牙古典）、木吉他（Martin HD28 鋼弦）、電吉他、爵士吉他（CC0），
  // 全部內建並進 service worker 預快取。
  ...GUITAR_INSTRUMENTS,
};

export { SAMPLE_CREDIT } from './sample-library.js';
export { DYNAMIC_INSTRUMENTS } from './dynamic-library.js';
export { KALIMBA_INSTRUMENT, KALIMBA_SOURCE } from './kalimba-library.js';
export { FLUTE_INSTRUMENT } from './flute-library.js';
export { FLUTE_VIB_INSTRUMENT } from './flute-vib-library.js';
export { STRINGS_INSTRUMENT } from './strings-library.js';
export { GUITAR_INSTRUMENTS } from './guitar-library.js';

// 快取命中就不再重抓，所以**同名檔案的內容換了**（例如鋼琴從 5 秒改成取到 −60 dB）
// 就要換這個名字；舊的那一份在 _load 開快取時刪掉。
export const CACHE_NAME = 'chiptune-samples-v3';   // drums.js 也用這個（共用同一個快取，才不會被下面的清理刪掉）
const CACHE_PREFIX = 'chiptune-samples-';
/** 載入一個樂器時同時幾條連線（跟 sw.js 的 FILL_WORKERS 一樣：再多手機會整批失敗）。 */
const LOAD_WORKERS = 6;
/** 取樣樂器在 renderMidi 裡的命名空間，和 chip／real 兩個合成庫並列。 */
export const SAMPLE_PREFIX = 'sampled:';

/** 這個樂器在 renderMidi／鍵盤上用的名字（`sampled:violin`）。 */
export const sampleName = (name) => `${SAMPLE_PREFIX}${name}`;

/** 取樣樂器庫裡有什麼（順序照資料表，鋼琴在最前面）。 */
export const sampleNames = () => Object.keys(SAMPLE_LIBRARY);
/** 中文名。 */
export const sampleLabel = (name) => (SAMPLE_LIBRARY[name] ? SAMPLE_LIBRARY[name].label : name);
/** 樣本還沒到時先播的合成音色（例：小提琴 → real:violin）。 */
export const sampleSynth = (name) => (SAMPLE_LIBRARY[name] ? SAMPLE_LIBRARY[name].synth : null);

/** 解碼後的 AudioBuffer → 單聲道、去掉開頭靜音。兩件事都是量出來的：
 *
 *  - **立體聲不能只取左聲道**。Salamander 鋼琴是立體聲，而且左聲道比右小約 5 dB；
 *    只取左邊等於少掉 19% 的能量，聽起來比樣本庫原本的樣子薄。
 *  - **開頭要切掉**。tonejs-instruments 那批樣本前面有 24–50 ms 的數位空白
 *    （鋼琴只有 8 ms）。照原樣播，每個音都會晚一點；更糟的是每個樂器晚的不一樣多
 *    （長笛 28 ms、吉他 50 ms），合奏起來就是拖、就是散。
 *
 *  切法是「峰值 1% 以下當作還沒開始」，再保留 2 ms 前導，所以樂器自己的起音
 *  （長笛的前 30 ms 是吹氣的漸強）不會被切掉。鼓組的檔案在產生時已經切過，
 *  這裡再跑一次是無害的（已經是開頭了）。
 */
export function prepareSample(buffer, opts) {
  return trimChannels(buffer, opts).mono;
}

/** 同上，但**保留左右聲道**：`{ mono, left, right }`（單聲道來源時 left/right 是 null）。
 *
 *  為什麼要留：立體來源的左右可能不是一對相干的麥克風（Salamander 鋼琴就是兩支
 *  不同視角，各頻帶相位差 +28°～−137°），相加會抵消掉約 5 dB 而且每個音被不同地
 *  重塑。所以 `mono` **不是平均**，而是**能量較大的那個聲道**——單聲道播放時用它，
 *  立體播放時用 left/right 兩邊。
 *  兩個聲道用同一個起點切（用比較大聲的那一邊找起音），才不會左右錯開。 */
export function prepareSampleChannels(buffer, opts) {
  return trimChannels(buffer, opts);
}

function trimChannels(buffer, { floor = 0.01, prerollSeconds = 0.002 } = {}) {
  const len = buffer.length || 0;
  if (!len) return { mono: new Float32Array(0), left: null, right: null };
  const chans = buffer.numberOfChannels || 1;
  const data = [];
  for (let c = 0; c < chans; c++) data.push(buffer.getChannelData(c));
  // 每個聲道的能量：單聲道播放要挑大的那一個，不是平均
  const energy = data.map((d) => {
    let e = 0;
    for (let i = 0; i < len; i++) e += d[i] * d[i];
    return e;
  });
  const loudest = energy.indexOf(Math.max(...energy));
  let peak = 0;
  for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(data[loudest][i]));
  if (peak <= 0) return { mono: data[loudest].slice(), left: null, right: null };   // 全靜音：留給呼叫端判斷
  const floorAt = peak * floor;
  let start = 0;
  while (start < len && Math.abs(data[loudest][start]) < floorAt) start++;
  const preroll = Math.round(prerollSeconds * (buffer.sampleRate || 44100));
  start = Math.max(0, start - preroll);
  // 兩個聲道用**同一個起點**切，左右才不會錯開
  return {
    mono: data[loudest].slice(start),
    left: chans < 2 ? null : data[0].slice(start),
    right: chans < 2 ? null : data[1].slice(start),
  };
}

/** 把一個樂器的錄音整體拉到同一個基準音量。
 *
 *  量出來的差別：tonejs-instruments 那批（小提琴、大提琴、長笛、吉他…）都正規化到峰值
 *  0.706，但 Salamander 鋼琴只有 0.345——**同一首曲子裡鋼琴就比小提琴小 6.2 dB**，
 *  聽起來就是「鋼琴怎麼特別薄」。
 *
 *  只調「樂器之間」的差：取樂器所有樣本峰值的中位數（不被單一顆大聲的樣本牽著走），
 *  整組乘上同一個倍率，所以樂器內部原本的強弱關係（鋼琴低音比較厚）保持不變。
 *  倍率有上下限，避免一顆爛檔案把整個樂器放大到破音。
 *
 *  @returns {number} 實際套用的倍率（1 = 沒動）
 */
export function normalizeInstrument(notes, target = 0.7, { min = 0.25, max = 8 } = {}) {
  const peakOf = (pcm) => {
    let peak = 0;
    for (const v of pcm) { const x = Math.abs(v); if (x > peak) peak = x; }
    return peak;
  };
  // 有力度層時只看「最強的那一層」：拿全部層一起算中位數的話，弱層（本來就小 15 dB）
  // 會把基準拉低，整組被放大到破音。
  const peaks = notes.map((n) => {
    // 有 take 的音：peak 取所有 take 的最大值（take 之間在 build 時已經對齊過峰值）
    const takes = Array.isArray(n.takes) ? n.takes : [];
    const layers = Array.isArray(n.layers) && n.layers.length ? n.layers : [n];
    return Math.max(
      ...layers.map((l) => Math.max(peakOf(l.pcm || new Float32Array(0)), peakOf(l.left || new Float32Array(0)), peakOf(l.right || new Float32Array(0)))),
      ...takes.map((t) => peakOf(t || new Float32Array(0))),
    );
  }).filter((p) => p > 0);
  if (!peaks.length) return 1;
  peaks.sort((a, b) => a - b);
  const median = peaks[Math.floor(peaks.length / 2)];
  if (!(median > 0)) return 1;
  const gain = Math.min(max, Math.max(min, target / median));
  if (Math.abs(gain - 1) < 0.01) return 1;
  for (const note of notes) {
    const layers = Array.isArray(note.layers) && note.layers.length ? note.layers : [note];
    for (const layer of layers) {
      const pcm = layer.pcm;
      if (pcm) for (let i = 0; i < pcm.length; i++) pcm[i] *= gain;
      if (layer.left) for (let i = 0; i < layer.left.length; i++) layer.left[i] *= gain;
      if (layer.right) for (let i = 0; i < layer.right.length; i++) layer.right[i] *= gain;
    }
    for (const take of Array.isArray(note.takes) ? note.takes : []) {
      if (!take) continue;
      for (let i = 0; i < take.length; i++) take[i] *= gain;
    }
  }
  return gain;
}

/** 一個樂器要抓的每個檔案：{ midi, vel, url }。`vel` 是 undefined 表示單層樂器；
 *  有力度層的樂器（src/dynamic-library.js）一個音會有好幾個檔。 */
export function sampleUrls(nameOrSpec) {
  const inst = typeof nameOrSpec === 'string' ? SAMPLE_LIBRARY[nameOrSpec] : nameOrSpec;
  if (!inst) return [];
  const out = [];
  for (const [midi, entry] of Object.entries(inst.notes)) {
    if (Array.isArray(entry)) for (const layer of entry) out.push({ midi: +midi, vel: layer.vel, url: inst.base + layer.file });
    // 一個音有多個 take（同一個音的不同次錄音，輪流用）：
    // { takes: ['60-a.mp3', '60-b.mp3'] }。take 不是力度層——兩次吹奏的音色幾乎一樣，
    // 所以不能用 layerMix 交叉淡化（那會讓同一個音變成兩層疊起來）。
    else if (entry && Array.isArray(entry.takes)) entry.takes.forEach((file, take) => out.push({ midi: +midi, vel: undefined, take, url: inst.base + file }));
    else out.push({ midi: +midi, vel: undefined, url: inst.base + entry });
  }
  // 釋音（放開鍵）的檔案也一起抓：它們跟延音樣本同進同出
  if (inst.release) {
    for (const [midi, file] of Object.entries(inst.release.notes)) {
      out.push({ midi: +midi, vel: undefined, url: inst.release.base + file, release: true });
    }
  }
  return out;
}

/** 一個音高在指定力度下要用哪一層：挑「不超過這個力度的最大 vel」。
 *  單層的項目（沒有 layers）就是它自己。 */
export function pickLayer(entry, vel = 1) {
  const layers = entry && entry.layers;
  if (!Array.isArray(layers) || !layers.length) return entry;
  const v = Number.isFinite(vel) ? Math.min(1, Math.max(0, vel)) : 1;
  let chosen = layers[0];
  for (const layer of layers) if (v >= layer.vel) chosen = layer;
  return chosen;
}

/** 挑最近的樣本。`notes` 是已載入的清單（可為空），回傳那個項目或 null。 */
export function nearestSample(notes, midi) {
  let best = null;
  let bestDist = Infinity;
  for (const n of notes) {
    const d = Math.abs(n.midi - midi);
    if (d < bestDist) { bestDist = d; best = n; }
  }
  return best;
}

/** 一個音在指定力度下要播哪幾層：通常一層，落在交界附近時是兩層交叉淡化。
 *
 *  兩層是**不同的錄音**（不相關），所以用等功率淡化（cos／sin）而不是線性相加——
 *  線性相加在交界處會出現一個凹陷。寬度 0.18 表示「交界前後各 9% 的力度」在混合，
 *  等於用 2 層做出 4 層的平滑感（層數的跳躍被攤平）。
 *
 *  @returns {{ pcm: Float32Array, gain: number }[]} 一到兩個要一起播的層
 */
/** 一個層（或一個項目）身上的立體資訊：有 left/right 就一起帶出去。 */
const stereoOf = (x) => (x && x.left && x.right ? { left: x.left, right: x.right } : null) || {};

export function layerMix(entry, vel = 1, width = 0.18) {
  const layers = entry && entry.layers;
  if (!Array.isArray(layers) || !layers.length) return entry && entry.pcm ? [{ pcm: entry.pcm, gain: 1, ...stereoOf(entry) }] : [];
  const v = Number.isFinite(vel) ? Math.min(1, Math.max(0, vel)) : 1;
  // 窗口不能比層距寬：8 層的鋼琴層距 0.125，0.18 的窗口會讓相鄰兩個交界的範圍重疊，
  // 重疊區只認得第一個交界，增益在那裡會跳。
  for (let k = 1; k < layers.length; k++) width = Math.min(width, layers[k].vel - layers[k - 1].vel);
  // 交界就是每一層（第 1 層以後）的起點。看 v 有沒有落在某個交界的前後半個窗口內，
  // 兩側對稱處理：剛好在交界上時兩層各 0.707（等功率），跨過窗口就是單層。
  let boundary = -1;
  for (let k = 1; k < layers.length; k++) {
    if (Math.abs(v - layers[k].vel) <= width / 2) { boundary = k; break; }
  }
  if (boundary < 0) {
    let i = 0;
    for (let k = 0; k < layers.length; k++) if (v >= layers[k].vel) i = k;
    return [{ pcm: layers[i].pcm, gain: 1, ...stereoOf(layers[i]) }];
  }
  const below = layers[boundary - 1];
  const above = layers[boundary];
  const t = Math.min(1, Math.max(0, (v - (above.vel - width / 2)) / width));
  const out = [];
  if (below.pcm) out.push({ pcm: below.pcm, gain: Math.cos((t * Math.PI) / 2), ...stereoOf(below) });
  if (above.pcm) out.push({ pcm: above.pcm, gain: Math.sin((t * Math.PI) / 2), ...stereoOf(above) });
  return out;
}

/** 一個音要怎麼用樣本播：挑最近的樣本、挑力度層、挑第幾個 take，以及要套的播放速率
 *  （半音差 → 2^(d/12)）。有力度層時 `layer` 就是選中的那一層；`take` 是有多個錄音
 *  時輪到的那一個（`round` 由呼叫端維護，同一個音連續出現才會輪替，才會「不像機器」）。 */
export function sampleVoice(notes, midi, vel = 1, round = 0) {
  const hit = nearestSample(notes, midi);
  if (!hit) return null;
  const layer = pickLayer(hit, vel);
  const mix = layerMix(hit, vel);
  const take = Array.isArray(hit.takes) && hit.takes.length
    ? hit.takes[Math.abs(Math.trunc(round)) % hit.takes.length]
    : null;
  return {
    sample: hit,
    layer,
    mix,
    take,
    pcm: take || (mix.length ? mix[0].pcm : (layer && layer.pcm ? layer.pcm : hit.pcm)),
    semitones: midi - hit.midi,
    rate: 2 ** ((midi - hit.midi) / 12),
  };
}

/** 持續發聲的管弦／風琴類取樣：即時按住超過原錄音長度時，自動在中段做過零點循環。 */
const SUSTAINED_INSTRUMENTS = new Set([
  'strings', 'organ', 'flute', 'flute-vib', 'violin', 'cello', 'contrabass',
  'clarinet', 'saxophone', 'trumpet', 'trombone', 'french-horn', 'tuba',
]);

/** 在錄音中段（約 35% 與 78%）尋找向上過零點作為無縫循環邊界。 */
function findLoopPoints(pcm, rate) {
  if (!pcm || !rate || pcm.length < rate * 0.8) return null;
  const zeroNear = (target, radius) => {
    const lo = Math.max(1, target - radius);
    const hi = Math.min(pcm.length - 1, target + radius);
    for (let i = lo; i <= hi; i++) {
      if (pcm[i - 1] <= 0 && pcm[i] > 0) return i;
    }
    return target;
  };
  const radius = Math.min(2048, Math.floor(pcm.length * 0.05));
  const a = zeroNear(Math.floor(pcm.length * 0.35), radius);
  const b = zeroNear(Math.floor(pcm.length * 0.78), radius);
  if (b - a < rate * 0.2) return null;
  return { loopStart: a / rate, loopEnd: b / rate };
}

/** 讓 out[at + i] 疊上 pcm[0], pcm[1], ...（離線算 MIDI 用），4 點 Hermite 三次內插。
 *  `ratio` 是每個輸出樣本要前進幾個樣本（含取樣率換算與播放速率）。
 *  `hold` 秒之後用 `release` 秒淡出，然後停止——取樣器接到 note-off 就是這樣做的。 */
export function mixSampleInto(out, at, pcm, ratio, gain, { hold = Infinity, release = 0.12, rate = 44100 } = {}) {
  if (!(ratio > 0) || !(gain > 0) || pcm.length < 2) return 0;
  const end = out.length;
  const last = pcm.length - 1;
  const holdSteps = Number.isFinite(hold) ? hold * rate : Infinity;
  const fadeSteps = release > 0 ? release * rate : 0;
  const invFade = fadeSteps > 0 ? 1 / fadeSteps : 0;
  let i = at < 0 ? 0 : at;
  let n = at < 0 ? -at : 0;
  for (; i < end; i++, n++) {
    const pos = n * ratio;
    if (pos >= last) break;                       // 樣本放完了（錄音本來就那麼長）
    const idx = pos | 0;
    const frac = pos - idx;
    let env = 1;
    if (n > holdSteps) {
      if (fadeSteps <= 0) break;
      const k = (n - holdSteps) * invFade;
      if (k >= 1) break;
      env = 1 - k;
    }
    let sample;
    if (frac === 0) {
      sample = pcm[idx];
    } else if (idx >= 1 && idx + 2 < pcm.length) {
      // 4 點 Catmull-Rom / Hermite 內插：保留跨八度升頻／降頻時的高頻清晰度
      const y0 = pcm[idx - 1], y1 = pcm[idx], y2 = pcm[idx + 1], y3 = pcm[idx + 2];
      const c0 = y1;
      const c1 = 0.5 * (y2 - y0);
      const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
      const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
      sample = ((c3 * frac + c2) * frac + c1) * frac + c0;
    } else {
      sample = pcm[idx] + (pcm[idx + 1] - pcm[idx]) * frac;
    }
    out[i] += sample * gain * env;
  }
  return i;
}

/** Start `src` at `when` (default now) and, given `dur`, fade it out after that
 *  many seconds, so a whole score can be scheduled up front. */
export function startAt(ctx, gainNode, src, opts) {
  const when = opts.when !== undefined ? opts.when : ctx.currentTime;
  src.start(when);
  if (opts.dur > 0) {
    const fade = 0.22;
    gainNode.gain.setTargetAtTime(0, when + opts.dur, fade / 4);
    src.stop(when + opts.dur + fade);
  }
}

/** 共鳴弦的脈衝響應（立體 [L, R]）：踩下延音踏板時，制音器全部抬起，88 條弦都能被
 *  響板傳來的振動帶動。弦是線性共振器，所以「整台琴的共鳴」就是一個脈衝響應——
 *  每條弦的前幾個泛音（含鋼弦的輕微不諧和 B）各一個衰減的正弦，低音弦響得久、高音弦短。
 *  左右聲道相位隨機，讓共鳴有空間感而不是一個點。
 *
 *  回傳的陣列另外帶 `.modes`：每條弦的每個泛音一筆 { midi, w, decay, len, ampL, ampR, phL, phR }
 *  （len：這個模態在脈衝響應裡算到第幾個樣本為止，−60 dB 或脈衝響應的長度，先到者）
 *  （已經乘上正規化），h[n] = amp·decay^n·sin(w·n + ph)。整個脈衝響應就是全部模態的和，
 *  所以不踩踏板時「只有按住的那幾條弦」的共鳴，就是只取那幾條弦的模態——音量自動一致。 */
export function resonanceImpulse(rate = 44100, seconds = 3) {
  const n = Math.max(1, Math.floor(rate * seconds));
  const out = [new Float32Array(n), new Float32Array(n)];
  const modes = [];
  let seed = 0x5eed;
  const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  const top = Math.min(5000, rate * 0.45);
  for (let midi = 21; midi <= 108; midi++) {
    const f0 = 440 * 2 ** ((midi - 69) / 12);
    const B = 0.00015 * Math.pow(f0 / 261.63, 0.4);
    const tau = 2.4 * 2 ** (-(midi - 21) / 28);          // 秒（振幅 1/e）：A0 2.4 s → C8 0.27 s
    for (let k = 1; k <= 8; k++) {
      const fk = k * f0 * Math.sqrt(1 + B * k * k);
      if (fk >= top) break;
      const tauK = tau / (1 + 0.35 * (k - 1));
      const decay = Math.exp(-1 / (tauK * rate));
      const len = Math.min(n, Math.ceil(tauK * rate * 6.9));  // 衰減到 −60 dB 以下就不用算
      const w = (2 * Math.PI * fk) / rate;
      const cw = Math.cos(w), sw = Math.sin(w);
      // 共振器的峰值增益 ∝ 振幅 × 衰減時間：除以 τ，長響的低音弦才不會把整個音域蓋過去
      const amp = 1 / (k * tauK);
      const ph = [];
      for (const ch of out) {
        const p = rand() * 2 * Math.PI;
        ph.push(p);
        let c = Math.cos(p), s = Math.sin(p), env = amp;
        for (let i = 0; i < len; i++) {
          ch[i] += s * env;
          env *= decay;
          const nc = c * cw - s * sw;
          s = s * cw + c * sw;
          c = nc;
        }
      }
      modes.push({ midi, k, w, decay, len, ampL: amp, ampR: amp, phL: ph[0], phR: ph[1] });
    }
  }
  // 正規化到單位能量：音量交給 resonanceSend 的校正，跟取樣率與長度無關
  const norms = out.map((ch) => {
    let e = 0;
    for (const v of ch) e += v * v;
    const g = e > 0 ? 1 / Math.sqrt(e) : 0;
    for (let i = 0; i < n; i++) ch[i] *= g;
    return g;
  });
  for (const m of modes) { m.ampL *= norms[0]; m.ampR *= norms[1]; }
  out.modes = modes;
  return out;
}

/** 共鳴比原音小多少（dB，量的是起音後 1.5 秒內的 RMS）。 */
const RESONANCE_DB = -20;
/** 校正表：單位增益時共鳴比原音大幾 dB，從 A0（21）起每 3 個半音一格（量的是平台鋼琴
 *  中力度層 m4，OfflineAudioContext 卷積 resonanceImpulse(44100)，扣掉每個音自己那條弦）。中音區的泛音跟最多
 *  條弦重合，共鳴比高音大 20 dB 以上；每個音送進共鳴的量用這張表拉平到 RESONANCE_DB。
 *  ponytail: 換了 resonanceImpulse 或鋼琴取樣就要重量這張表。 */
const RESONANCE_CAL = [8.6, 6, 9.6, 11.2, 16.8, 14.8, 14.8, 13.5, 13.4, 11.1, 14.2, 13.2, 15.5, 16.8, 16.2,
  13.2, 14.7, 11.5, 15.4, 12.4, 9.1, 4.2, 3.9, 2, 2.1, 0, 0.7, 5.3, 1.2, 7.9];

/** 這個音送進共鳴弦的增益。 */
export function resonanceSend(midi) {
  const x = Math.max(0, Math.min(RESONANCE_CAL.length - 1, (midi - 21) / 3));
  const i = Math.min(RESONANCE_CAL.length - 2, Math.floor(x));
  const cal = RESONANCE_CAL[i] + (RESONANCE_CAL[i + 1] - RESONANCE_CAL[i]) * (x - i);
  return 10 ** ((RESONANCE_DB - cal) / 20);
}

/** 就地的複數 FFT（radix-2，n 必須是 2 的次方）；inverse 時不除以 n。 */
function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len >> 1; k++) {
        const a = i + k, b = a + (len >> 1);
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/** 一條弦（`modes`：resonanceImpulse 裡那條弦的模態）對輸入的回應，左右各自的輸入與輸出。
 *  每個模態是複數單極點 z ← p·z + u[i]，輸出 amp·Im(e^{iφ}·z)；模態在脈衝響應裡只算到 len，
 *  所以再減掉 p^len·u[i−len] 把它截斷——這樣才跟卷積裡的那一份一模一樣，扣得乾淨。
 *  回傳 { left, right }（Float64Array，長度 = 輸入 + 最長的 len）。 */
export function ownStringResponse(uL, uR, modes) {
  let tail = 0;
  for (const mo of modes) tail = Math.max(tail, mo.len);
  const n = Math.max(uL.length, uR.length) + tail;
  const left = new Float64Array(n), right = new Float64Array(n);
  // 熱迴圈：一個輸入、一或兩個輸出（不在迴圈裡解構陣列，快好幾倍）
  const run = (u, mo, o1, s1, c1, o2, s2, c2) => {
    const cw = Math.cos(mo.w), sw = Math.sin(mo.w);
    const pr = mo.decay * cw, pi = mo.decay * sw;
    const L = mo.len, rL = mo.decay ** L;
    const qr = rL * Math.cos(mo.w * L), qi = rL * Math.sin(mo.w * L);
    const ul = u.length, end = Math.min(n, ul + L);
    let zr = 0, zi = 0;
    for (let i = 0; i < end; i++) {
      const a = i < ul ? u[i] : 0;
      const j = i - L;
      const b = j >= 0 && j < ul ? u[j] : 0;
      const nr = pr * zr - pi * zi + a - qr * b;
      zi = pr * zi + pi * zr - qi * b;
      zr = nr;
      o1[i] += s1 * zr + c1 * zi;
      if (o2) o2[i] += s2 * zr + c2 * zi;
    }
  };
  for (const mo of modes) {
    const sl = Math.sin(mo.phL) * mo.ampL, cl = Math.cos(mo.phL) * mo.ampL;
    const sr = Math.sin(mo.phR) * mo.ampR, cr = Math.cos(mo.phR) * mo.ampR;
    if (uL === uR) run(uL, mo, left, sl, cl, right, sr, cr);   // 同一個輸入：一次遞迴給兩邊
    else { run(uL, mo, left, sl, cl, null, 0, 0); run(uR, mo, right, sr, cr, null, 0, 0); }
  }
  return { left, right };
}

/** 共鳴卷積要降到的取樣率：共鳴只有 5 kHz 以下（resonanceImpulse 的上限），
 *  所以降到約 11 kHz 算，FFT 少 4 倍以上的工作。 */
const RESONANCE_WORK_RATE = 11025;

/** 離線版的共鳴弦（MIDI 匯出用）：跟即時版用同一個脈衝響應、同一組模態、同一張校正表。
 *
 *  `send` 是已經乘上 resonanceSend(音高) 的鋼琴訊號（單聲道，`rate` 取樣率），
 *  `pedal` 是 [{ time, down }]（秒）：踩著時 88 條弦都共鳴（FFT 卷積），放開時被制音器壓掉
 *  （時間常數跟即時版一樣：抬起 10 ms、落下 30 ms）。
 *  `opts.held` 是 [{ note, on, off, self }]（秒）：不踩踏板時，按住的鍵那條弦也會共鳴（那條弦的
 *  模態，鍵放開後約 0.1 秒悶掉）。`self()`（可省略）回傳這個音自己的送出（`rate` 取樣率、從 on
 *  開始）：那條弦就是被敲的弦，它被自己的聲音帶動不算共鳴，要扣掉——不扣的話每個音都會多一層
 *  自己泛音的回聲（量到約 −22 dB），等於沒踩踏板也像踩了。回傳 { left, right }，長度跟 send 一樣。
 *  `opts.decimate` 可以強制降頻倍數（測試用，1 = 不降頻）。 */
export function renderResonance(send, pedal, rate = 44100, opts = {}) {
  const frames = send.length;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  const usePedal = Array.isArray(pedal) && pedal.some((p) => p.down);
  const held = Array.isArray(opts.held) ? opts.held.filter((h) => h.off > h.on) : [];
  if (!frames || (!usePedal && !held.length)) return { left, right };
  const D = Math.max(1, opts.decimate ?? Math.round(rate / RESONANCE_WORK_RATE));
  const r = rate / D;
  const m = Math.ceil(frames / D);
  // 降頻：每 D 個取平均（簡單的抗混疊；共鳴本來就只回應弦的泛音頻率）
  const x = new Float64Array(m);
  for (let i = 0; i < frames; i++) x[(i / D) | 0] += send[i] / D;
  // 脈衝響應長度湊成 2 的次方的一半，區塊也是這麼長：FFT 大小 = 兩倍，剛好放得下
  let half = 1;
  while (half < r * 2.5) half <<= 1;
  const N = half * 2;
  const ir = resonanceImpulse(r, half / r);
  const modesOf = new Map();
  for (const mode of ir.modes) {
    if (!modesOf.has(mode.midi)) modesOf.set(mode.midi, []);
    modesOf.get(mode.midi).push(mode);
  }

  // 踏板的開關（降頻後的每個樣本）：卷積那一路的增益，也決定按住的鍵的共振器要不要開
  const gate = new Float64Array(m);
  const pedalDown = new Uint8Array(m);
  {
    const up = 1 - Math.exp(-1 / (0.01 * r)), downK = 1 - Math.exp(-1 / (0.03 * r));
    let g = 0, target = 0, next = 0;
    const events = usePedal ? [...pedal].sort((a, b) => a.time - b.time) : [];
    for (let i = 0; i < m; i++) {
      while (next < events.length && events[next].time * r <= i) target = events[next++].down ? 1 : 0;
      g += (target - g) * (target > g ? up : downK);
      gate[i] = g;
      pedalDown[i] = target;
    }
  }

  const yl = new Float64Array(m + N), yr = new Float64Array(m + N);
  if (usePedal) {
    // 左右兩個實數脈衝響應塞進一個複數：H = FFT(hL + i·hR)；x 是實數，所以
    // IFFT(X·H) 的實部就是左聲道、虛部就是右聲道——一次卷積兩個聲道
    const Hre = new Float64Array(N), Him = new Float64Array(N);
    Hre.set(ir[0].subarray(0, half)); Him.set(ir[1].subarray(0, half));
    fft(Hre, Him, false);
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let start = 0; start < m; start += half) {
      re.fill(0); im.fill(0);
      const len = Math.min(half, m - start);
      let any = false;
      for (let i = 0; i < len; i++) { re[i] = x[start + i]; if (re[i] !== 0) any = true; }
      if (!any) continue;
      fft(re, im, false);
      for (let k = 0; k < N; k++) {
        const a = re[k], b = im[k];
        re[k] = a * Hre[k] - b * Him[k];
        im[k] = a * Him[k] + b * Hre[k];
      }
      fft(re, im, true);
      for (let i = 0; i < N; i++) { yl[start + i] += re[i] / N; yr[start + i] += im[i] / N; }
    }
    for (let i = 0; i < m; i++) { yl[i] *= gate[i]; yr[i] *= gate[i]; }
    // 扣掉每個音「自己那條弦被自己帶動」的那一份（那條弦是被敲的弦，不是共鳴）：卷積是線性的，
    // 所以就是這個音的送出經過它那條弦的模態（ownStringResponse）、套同樣的踏板開關，再減掉
    for (const h of held) {
      const modes = modesOf.get(h.note);
      const own = modes && typeof h.self === 'function' ? h.self() : null;
      if (!own) continue;
      const at = Math.round(h.on * rate);
      const on = (at / D) | 0;
      if (on >= m) continue;
      const u = new Float64Array(Math.ceil((at + own.length) / D) - on + 1);
      for (let j = 0; j < own.length; j++) u[(((at + j) / D) | 0) - on] += own[j] / D;
      const resp = ownStringResponse(u, u, modes);
      const end = Math.min(m, on + resp.left.length);
      for (let i = on; i < end; i++) {
        if (gate[i] === 0) continue;
        yl[i] -= gate[i] * resp.left[i - on];
        yr[i] -= gate[i] * resp.right[i - on];
      }
    }
  }

  if (held.length) {
    // 每條弦的每個模態是一個複數單極點：z ← p·z + x，p = r·e^{iw}；輸出 amp·Im(e^{iφ}·z)
    // 的脈衝響應正好是 resonanceImpulse 裡那個衰減正弦。鍵按住而且沒踩踏板時有輸入、
    // 照原本的速度衰減；其他時候沒有輸入、制音器讓它 30 ms 一個 e 倍地悶掉。
    const damp = Math.exp(-1 / (0.03 * r));
    const tail = Math.ceil(0.25 * r);            // 制音器 0.25 秒後已經在 −70 dB 以下
    const byNote = new Map();
    for (const h of held) {
      const on = Math.max(0, Math.floor(h.on * r)), off = Math.min(m, Math.ceil(h.off * r));
      if (off <= on) continue;
      if (!byNote.has(h.note)) byNote.set(h.note, []);
      byNote.get(h.note).push([on, off, h]);
    }
    for (const [note, spans] of byNote) {
      const modes = modesOf.get(note);
      if (!modes) continue;
      // 同一個鍵重疊或接得很近的按住區間併成一段（共振器的狀態要接得上）
      spans.sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const s of spans) {
        const last = merged[merged.length - 1];
        if (last && s[0] <= last[2]) { last[1] = Math.max(last[1], s[1]); last[2] = Math.min(m, last[1] + tail); last[3].push(s[2]); }
        else merged.push([s[0], s[1], Math.min(m, s[1] + tail), [s[2]]]);
      }
      // 每一段的輸入：全部的送出，扣掉這條弦自己的音（見上面 self 的說明）
      const inputs = merged.map(([on, , end, hs]) => {
        const xin = x.slice(on, end);
        for (const h of hs) {
          const own = typeof h.self === 'function' ? h.self() : null;
          if (!own) continue;
          const at = Math.round(h.on * rate);
          for (let j = 0; j < own.length; j++) {
            const k = (((at + j) / D) | 0) - on;
            if (k >= 0 && k < xin.length) xin[k] -= own[j] / D;
          }
        }
        return xin;
      });
      for (const mode of modes) {
        const cw = Math.cos(mode.w), sw = Math.sin(mode.w);
        const pr = mode.decay * cw, pi = mode.decay * sw;
        const dr = mode.decay * damp * cw, di = mode.decay * damp * sw;
        const sl = Math.sin(mode.phL) * mode.ampL, cl = Math.cos(mode.phL) * mode.ampL;
        const sr = Math.sin(mode.phR) * mode.ampR, cr = Math.cos(mode.phR) * mode.ampR;
        merged.forEach(([on, off, end], s) => {
          const xin = inputs[s];
          let zr = 0, zi = 0;
          for (let i = on; i < end; i++) {
            let nr, ni;
            if (i < off && !pedalDown[i]) { nr = pr * zr - pi * zi + xin[i - on]; ni = pr * zi + pi * zr; }
            else { nr = dr * zr - di * zi; ni = dr * zi + di * zr; }
            zr = nr; zi = ni;
            yl[i] += sl * zr + cl * zi;
            yr[i] += sr * zr + cr * zi;
          }
        });
      }
    }
  }

  // 升頻回原取樣率（線性內插）。單位能量的脈衝響應在 r 取樣率下比在 rate 下小 √D 倍（
  // 卷積的總和少了 D 倍的項、正規化卻只放大 √D），補回來才跟即時版的音量一致。
  const gain = Math.sqrt(D);
  for (let i = 0; i < frames; i++) {
    const p = i / D, j = p | 0, f = p - j;
    const k = Math.min(m - 1, j + 1);
    left[i] = (yl[j] + (yl[k] - yl[j]) * f) * gain;
    right[i] = (yr[j] + (yr[k] - yr[j]) * f) * gain;
  }
  return { left, right };
}

/** 取樣樂器播放器：載入樣本、挑最近的音、用播放速率補中間的音。
 *  一個實例可以載入多個樂器，各自獨立；載過的樂器不會重抓。
 *  建構子的兩個參數跟其他引擎一樣可以傳值或 getter（AudioContext 要等使用者手勢才會有）。 */
export class SampledInstruments {
  constructor(audioContextOrGetter, outputNodeOrGetter = null) {
    this._ctx = audioContextOrGetter;
    this._output = outputNodeOrGetter;
    this._buffers = new WeakMap();   // pcm -> AudioBuffer（即時播放用，做過就留著）
    /** name -> { notes: [{ midi, layers: [{ vel, pcm }], takes: [pcm], rate }], failed, gain } */
    this.instruments = new Map();
    this._rounds = new Map();      // `${name}|${midi}` -> 下次要用第幾個 take
    this._loading = new Map();     // name -> Promise（同一個樂器只抓一次）
    this.loadedCount = 0;          // 最近一次載入已完成的樣本數
    this.total = 0;                // 最近一次載入總共要抓幾個
    this.cacheName = CACHE_NAME;
  }

  get ctx() {
    return typeof this._ctx === 'function' ? this._ctx() : this._ctx;
  }

  get targetNode() {
    const out = typeof this._output === 'function' ? this._output() : this._output;
    return out || (this.ctx ? this.ctx.destination : null);
  }

  /** 共鳴的匯流排：每個鋼琴音的送出都接到這裡，再分給踏板的卷積與按住的鍵的共振器。 */
  _resBus() {
    const ctx = this.ctx;
    if (!ctx || typeof ctx.createGain !== 'function') return null;
    if (!this._res || this._res.ctx !== ctx) this._res = { ctx, bus: ctx.createGain(), held: new Map(), pedal: false };
    return this._res;
  }

  /** 延音踏板：踩下時制音器全部抬起，88 條弦都共鳴（ConvolverNode）；放開時壓掉，
   *  只剩按住的鍵（setKeyHeld）那幾條弦還能共鳴。
   *  卷積第一次踩踏板才建立（沒用過踏板的人不用多跑一個卷積）。 */
  setPedal(down) {
    const ctx = this.ctx;
    if (!ctx || typeof ctx.createConvolver !== 'function') return;
    const res = this._resBus();
    if (!res) return;
    res.pedal = !!down;
    if (down && !res.wet) {
      const conv = ctx.createConvolver();
      conv.normalize = false;
      conv.buffer = this._resonanceBuffer();
      const wet = ctx.createGain();
      wet.gain.value = 0;
      res.bus.connect(conv);
      conv.connect(wet);
      if (this.targetNode) wet.connect(this.targetNode);
      res.wet = wet;
    }
    const now = ctx.currentTime;
    // 踩下：抬起制音器很快（~10 ms）；放開：制音器落下，共鳴約 0.1 秒內悶掉
    const ramp = (param, v) => { param.cancelScheduledValues(now); param.setTargetAtTime(v, now, v ? 0.01 : 0.03); };
    if (res.wet) ramp(res.wet.gain, down ? 1 : 0);
    // 踩著踏板時那幾條弦已經在 88 弦的卷積裡，按住的鍵的共振器先關掉，免得算兩次
    for (const h of res.held.values()) ramp(h.out.gain, down ? 0 : 1);
  }

  /** 不踩踏板時按住的鍵：那條弦的制音器抬起，它的泛音會被其他音帶動。每條弦是幾個
   *  原生 IIRFilterNode（二階共振器，脈衝響應就是 resonanceImpulse 裡那條弦的衰減正弦，
   *  所以音量跟踏板的共鳴一致）。放開鍵時制音器落下，約 0.1 秒內悶掉。
   *  那條弦自己被敲出來的聲音不算共鳴：playNote 會把這個音的送出再以 −1 接進來抵銷掉。
   *  ponytail: 單聲道（只用左聲道的相位）。 */
  setKeyHeld(midi, down) {
    const ctx = this.ctx;
    if (!ctx || typeof ctx.createIIRFilter !== 'function') return;
    const res = this._resBus();
    if (!res) return;
    const now = ctx.currentTime;
    const old = res.held.get(midi);
    if (old && (!down || old.count > 0)) {
      if (down) { old.count++; return; }
      if (--old.count > 0) return;
      res.held.delete(midi);
      old.out.gain.cancelScheduledValues(now);
      old.out.gain.setTargetAtTime(0, now, 0.03);
      setTimeout(() => { for (const n of old.nodes) n.disconnect(); old.input.disconnect(); old.out.disconnect(); }, 400);
      return;
    }
    if (!down || !this._resBuf || this._resBuf.ctx !== ctx) return;   // 脈衝響應還沒算好就先不共鳴
    const input = ctx.createGain();
    res.bus.connect(input);
    const out = ctx.createGain();
    out.gain.value = res.pedal ? 0 : 1;
    const nodes = [];
    for (const m of this._resBuf.modes) {
      if (m.midi !== midi) continue;
      // h[n] = amp·r^n·sin(w·n + φ) 的 z 轉換：(amp·sinφ + amp·r·sin(w−φ)·z⁻¹) / (1 − 2r·cos w·z⁻¹ + r²·z⁻²)
      const f = ctx.createIIRFilter(
        [m.ampL * Math.sin(m.phL), m.ampL * m.decay * Math.sin(m.w - m.phL)],
        [1, -2 * m.decay * Math.cos(m.w), m.decay * m.decay],
      );
      input.connect(f);
      f.connect(out);
      nodes.push(f);
    }
    if (this.targetNode) out.connect(this.targetNode);
    res.held.set(midi, { input, out, nodes, count: 1 });
  }

  /** 這個樂器已經有幾個「檔案」可用（跟 wanted() 同一個單位，才能比較）。 */
  loaded(name) {
    const inst = this.instruments.get(name);
    if (!inst) return 0;
    return inst.notes.reduce((n, e) => n + e.layers.length + (Array.isArray(e.takes) ? e.takes.length : 0), 0);
  }

  /** 這個樂器一共要抓幾個樣本。 */
  wanted(name) {
    return sampleUrls(name).length;
  }

  loading(name) {
    return this._loading.has(name);
  }

  /** 載入一個樂器的樣本；已經抓完的就直接回傳，正在載就等同一個 promise，
   *  只抓到一半（上次離線、有檔案 404）時只補缺的那幾個。
   *  `fetchImpl`／`decode` 可以換掉，測試用不到網路也能驗證整條路徑。 */
  load(nameOrSpec, opts = {}) {
    const spec = typeof nameOrSpec === 'string' ? SAMPLE_LIBRARY[nameOrSpec] : nameOrSpec;
    if (!spec) return Promise.resolve(null);
    const name = spec.name || (typeof nameOrSpec === 'string' ? nameOrSpec : '');
    const running = this._loading.get(name);
    if (running) return running;
    const total = this.wanted(spec);
    if (total > 0 && this.loaded(name) >= total) return Promise.resolve(this.instruments.get(name));
    const p = this._load(name, spec, opts).finally(() => this._loading.delete(name));
    this._loading.set(name, p);
    // 鋼琴（有制音器）載完後，趁空檔先算好共鳴的脈衝響應（約 0.2 秒），第一次踩踏板才不會卡一下
    // （先算失敗也沒關係：第一次踩踏板時會再算一次）
    if (spec.release) p.then(() => setTimeout(() => { try { this._resonanceBuffer(); } catch {} }, 0), () => {});
    return p;
  }

  /** 踩踏板時把「這條弦被自己帶動」從 88 弦的卷積裡扣掉：那一份就是這一層錄音（照它播放的音高）
   *  經過它自己那條弦的模態（ownStringResponse），是固定的波形——在 JS 裡算一次、取負號，
   *  當成一個 AudioBuffer 跟著音一起播進踏板的 wet（開關也一樣）。比每個音掛幾十個
   *  IIRFilterNode 省很多：量到同一段踏板樂句，IIR 要 4 倍以上的 CPU。
   *  在約 11 kHz 算（共鳴只有 5 kHz 以下），區塊平均以樣本為中心、不會有相位延遲；
   *  同一層同一個音高常常重複，最近用過的幾個留著不重算。
   *  ponytail: 算的是整段錄音的回應，音被提早切掉（踩著踏板時不會）就會扣多一點。 */
  _ownStringCorrection(ctx, note, part, pcmRate, playbackRate) {
    const buf = this._resBuf;
    if (!buf || buf.ctx !== ctx || typeof ctx.createBuffer !== 'function') return null;
    const key = `${note}|${playbackRate}`;
    const cache = (this._ownCache ||= new Map());
    const hit = cache.get(part.pcm);
    if (hit && hit.has(key)) return hit.get(key);
    const R = ctx.sampleRate || 44100;
    const D = Math.max(1, Math.round(R / RESONANCE_WORK_RATE));
    const r = R / D;
    const modes = buf.modes.filter((m) => m.midi === note).map((m) => ({
      ...m, w: m.w * D, decay: m.decay ** D, len: Math.round(m.len / D), ampL: m.ampL * D, ampR: m.ampR * D,
    }));
    if (!modes.length) return null;
    // 錄音照播放速率換到 context 的取樣，再以每個降頻樣本為中心取平均
    const step = (playbackRate * pcmRate) / R;
    const down = (pcm) => {
      const frames = Math.floor((pcm.length - 1) / step);
      const u = new Float64Array(Math.ceil(frames / D) + 1);
      for (let j = 0; j < frames; j++) {
        const p = j * step, i = p | 0, f = p - i;
        u[Math.round(j / D)] += (pcm[i] + (pcm[i + 1] - pcm[i]) * f) / D;
      }
      return u;
    };
    const uL = down(part.left || part.pcm);
    const uR = part.right ? down(part.right) : uL;
    const resp = ownStringResponse(uL, uR, modes);
    const out = ctx.createBuffer(2, resp.left.length, r);
    const L = out.getChannelData(0), Rch = out.getChannelData(1);
    for (let i = 0; i < resp.left.length; i++) { L[i] = -resp.left[i]; Rch[i] = -resp.right[i]; }
    if (!hit) cache.set(part.pcm, new Map());
    cache.get(part.pcm).set(key, out);
    // 只留最近的 24 個（每個約 1 MB）
    let count = 0;
    for (const m of cache.values()) count += m.size;
    while (count > 24) { const [k0, m0] = cache.entries().next().value; count -= m0.size; cache.delete(k0); }
    return out;
  }

  /** 共鳴弦的 AudioBuffer（每個 AudioContext 算一次）。 */
  _resonanceBuffer() {
    const ctx = this.ctx;
    if (!ctx || typeof ctx.createBuffer !== 'function') return null;
    if (this._resBuf && this._resBuf.ctx === ctx) return this._resBuf.buffer;
    const rate = ctx.sampleRate || 44100;
    const ir = resonanceImpulse(rate);
    const buffer = ctx.createBuffer(2, ir[0].length, rate);
    buffer.getChannelData(0).set(ir[0]);
    buffer.getChannelData(1).set(ir[1]);
    this._resBuf = { ctx, buffer, modes: ir.modes };
    return buffer;
  }

  async _load(name, spec, { onProgress, fetchImpl, decode } = {}) {
    const get = fetchImpl || ((url) => fetch(url));
    const decodeBuffer = decode || ((bytes) => this.ctx.decodeAudioData(bytes));
    const urls = sampleUrls(spec);
    let cache = null;
    try {
      if (typeof caches !== 'undefined') {
        if (!SampledInstruments._pruned) {
          SampledInstruments._pruned = true;
          for (const k of await caches.keys()) if (k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME) await caches.delete(k);
        }
        cache = await caches.open(this.cacheName);
      }
    } catch {
      cache = null;   // 無痕模式或沒權限：照抓，只是不進快取
    }
    const have = new Map((this.instruments.get(name)?.notes || []).map((n) => [n.midi, n]));
    const notes = new Map([...have.values()].map((n) => [n.midi, { ...n, layers: [...n.layers] }]));
    const release = new Map((this.instruments.get(name)?.release?.notes || []).map((n) => [n.midi, n]));
    let releaseRate = this.instruments.get(name)?.release?.rate || 0;
    // 上次（只抓到一半）已經就地乘過的正規化倍率：這次新抓的先乘上同一個倍率，整個樂器才在同一個基準，
    // 不然最後的中位數會被舊的、已正規化的那一半帶走，新的那一半永遠小 6 dB
    const prevGain = this.instruments.get(name)?.gain || 1;
    const scaled = (pcm) => { if (pcm && prevGain !== 1) for (let i = 0; i < pcm.length; i++) pcm[i] *= prevGain; return pcm; };
    let failed = 0;
    let done = 0;
    // 同時抓幾個檔：先抓每個音高的第一條核心延音層，提早啟用真實取樣；再補其他力度層與釋音。
    const seenPrimary = new Set();
    const primary = [];
    const secondary = [];
    for (const u of urls) {
      if (!u.release && !seenPrimary.has(u.midi)) {
        seenPrimary.add(u.midi);
        primary.push(u);
      } else {
        secondary.push(u);
      }
    }
    const todo = [...primary, ...secondary];
    const quickReady = Math.min(6, primary.length);
    let publishedEarly = false;
    const snapshot = (applyNorm) => {
      const sorted = [...notes.values()]
        .map((n) => ({ ...n, layers: [...n.layers].sort((a, b) => a.vel - b.vel), ...(n.takes ? { takes: n.takes.filter(Boolean) } : {}) }))
        .sort((a, b) => a.midi - b.midi);
      const gain = applyNorm ? normalizeInstrument(sorted) : 1;
      const hit = {
        notes: sorted,
        failed,
        gain,
        ...(release.size ? { release: { rate: releaseRate || 44100, notes: [...release.values()].sort((a, b) => a.midi - b.midi) } } : {}),
      };
      if (sorted.length) this.instruments.set(name, hit);
      return hit;
    };
    const one = async ({ midi, vel, url, take, release: isRelease }) => {
      if (isRelease && release.has(midi)) { done++; return; }
      const had = notes.get(midi);
      const already = !isRelease && (take === undefined
        ? had && had.layers.some((l) => l.vel === (vel === undefined ? 0 : vel))
        : had && had.takes && had.takes[take]);
      if (already) { done++; return; }   // 上次就抓到了（處理過的 pcm 也在），不重抓
      try {
        // 查所有快取（service worker 預快取的音檔也算），不是只查自己的：不然 SW 已經有的檔案會再存一份
        let res = cache ? await caches.match(url) : null;
        if (!res) {
          res = await get(url);
          if (res && res.ok && cache) { try { cache.put(url, res.clone()); } catch {} }
        }
        if (!res || !res.ok) throw new Error(`${url}: HTTP ${res ? res.status : 'no response'}`);
        const buffer = await decodeBuffer(await res.arrayBuffer());
        if (buffer && buffer.length && isRelease) {
          release.set(midi, { midi, pcm: prepareSample(buffer) });
          if (!releaseRate) releaseRate = buffer.sampleRate || 44100;
        } else if (buffer && buffer.length) {
          const entry = notes.get(midi) || { midi, layers: [], rate: buffer.sampleRate || 44100 };
          entry.rate = buffer.sampleRate || 44100;
          if (take === undefined) {
            const prepared = prepareSampleChannels(buffer);
            entry.layers.push({
              vel: vel === undefined ? 0 : vel,
              pcm: scaled(prepared.mono),
              ...(prepared.left && prepared.right ? { left: scaled(prepared.left), right: scaled(prepared.right) } : {}),
            });
          }
          else {
            if (!Array.isArray(entry.takes)) entry.takes = [];
            entry.takes[take] = scaled(prepareSample(buffer));
          }
          notes.set(midi, entry);
        } else failed++;
      } catch (err) {
        failed++;   // 單一檔案壞掉不該讓整個樂器不能用：有幾個樣本用幾個
        if (typeof console !== 'undefined') console.warn(`[samples] ${name} ${url}: ${err.message}`);
      }
      done++;
      if (!publishedEarly && quickReady > 0 && notes.size >= quickReady && secondary.length > 0) {
        publishedEarly = true;
        snapshot(false);
      }
      if (onProgress) onProgress(done, urls.length, name);
    };
    const worker = async () => { while (todo.length) await one(todo.shift()); };
    await Promise.all(Array.from({ length: Math.min(LOAD_WORKERS, todo.length) }, worker));
    const hit = snapshot(true);
    hit.gain *= prevGain;   // 累計倍率（下一次補抓要用）
    // 正規化是就地改 pcm，但載入途中（提早發布）彈過的音已經把舊值複製成 AudioBuffer 快取起來了：
    // 丟掉那些快取，下次播放用正規化後的值重做，不然那幾個音整個工作階段都小一截
    if (hit.gain !== prevGain) { this._buffers = new WeakMap(); this._ownCache = null; }
    this.loadedCount = hit.notes.reduce((n, e) => n + e.layers.length, 0);
    this.total = urls.length;
    return hit;
  }

  /** 即時播放要用的 AudioBuffer：由處理過的 pcm 現做一顆並快取（第一次播那個音才做）。
   *  這樣記憶體只留一份單聲道、切過開頭的資料，而不是每顆樣本都留原本的立體聲解碼結果。 */
  bufferFor(pcm, rate) {
    if (!pcm || !pcm.length) return null;
    const hit = this._buffers.get(pcm);
    if (hit) return hit;
    const ctx = this.ctx;
    if (!ctx) return null;
    const buf = ctx.createBuffer(1, pcm.length, rate || 44100);
    buf.copyToChannel(pcm, 0);
    this._buffers.set(pcm, buf);
    return buf;
  }

  /** 即時播放要用的立體 AudioBuffer（兩聲道，由處理過的 pcm 現做並快取）。 */
  stereoBufferFor(left, right, rate) {
    if (!left || !right || !left.length) return null;
    const hit = this._buffers.get(left);
    if (hit) return hit;
    const ctx = this.ctx;
    if (!ctx) return null;
    const len = Math.min(left.length, right.length);
    const buf = ctx.createBuffer(2, len, rate || 44100);
    buf.copyToChannel(left.subarray(0, len), 0);
    buf.copyToChannel(right.subarray(0, len), 1);
    this._buffers.set(left, buf);
    return buf;
  }

  /** 挑最近的樣本（沒載入或沒樣本時 null）。 */
  findBest(name, midi) {
    const inst = this.instruments.get(name);
    if (!inst || !inst.notes.length) return null;
    const v = sampleVoice(inst.notes, midi);
    const pair = v.take ? null : (v.mix.find((m) => m.left && m.right) || null);
    const buffer = pair ? this.stereoBufferFor(pair.left, pair.right, inst.notes[0].rate) : this.bufferFor(v.pcm, inst.notes[0].rate);
    return { midi: v.sample.midi, buffer: buffer || null };
  }

  /** 播一個音。樣本還沒到時回傳 null，讓呼叫端自己決定要用哪個合成音色代替。 */
  playNote(name, note, opts = {}) {
    const ctx = this.ctx;
    if (!ctx) return null;
    const inst = this.instruments.get(name);
    if (!inst || !inst.notes.length) return null;
    // 同一個音連續按（或 MIDI 裡同一個音連續出現）時輪流用不同的 take：
    // 每次都播同一段波形是「這是取樣」最明顯的破綻。
    const key = `${name}|${note}`;
    const round = this._rounds.get(key) || 0;
    this._rounds.set(key, round + 1);
    const vel = opts.vel === undefined ? 0.85 : opts.vel;
    const baseGain = Math.max(0, Math.min(1, vel * (opts.gain === undefined ? 0.9 : opts.gain)));
    const v = sampleVoice(inst.notes, note, vel, round);
    const rate = inst.notes[0].rate;
    const parts = v.take ? [{ pcm: v.take, gain: 1 }] : (v.mix.length ? v.mix : [{ pcm: v.pcm, gain: 1 }]);
    // 立體樣本（鋼琴）用兩聲道播：它的左右是兩支不同視角的麥克風，混成單聲道就是
    // 丟掉半個錄音，而且會抵消。在力度交界處（±9%）同時播兩層做等功率淡化。
    const layers = [];
    for (const part of parts) {
      const stereo = !!(part.left && part.right);
      const buffer = stereo
        ? this.stereoBufferFor(part.left, part.right, rate)
        : this.bufferFor(part.pcm, rate);
      if (buffer) layers.push({ buffer, pcm: part.pcm, left: part.left, right: part.right, stereo, gain: baseGain * (part.gain ?? 1) });
    }
    if (!layers.length) return null;
    if (ctx.state === 'suspended') ctx.resume();

    const target = this.targetNode;
    const isSingleLayer = !(SAMPLE_LIBRARY[name] && SAMPLE_LIBRARY[name].layers) && (!v.sample.layers || v.sample.layers.length <= 1);
    const useVelFilter = isSingleLayer && vel < 0.88 && typeof ctx.createBiquadFilter === 'function';
    const filterFreq = Math.min(20000, 1200 + vel * vel * 15000);
    const explicitPan = Number.isFinite(opts.pan) ? Math.max(-1, Math.min(1, opts.pan)) : null;
    const sustained = SUSTAINED_INSTRUMENTS.has(name) && !opts.dur;
    const startedAt = opts.when !== undefined ? opts.when : ctx.currentTime;

    const active = [];
    for (const layer of layers) {
      const { buffer, pcm, stereo, gain } = layer;
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = v.rate;
      if (sustained) {
        const lp = findLoopPoints(pcm, rate);
        if (lp) { src.loop = true; src.loopStart = lp.loopStart; src.loopEnd = lp.loopEnd; }
      }
      const created = [];
      let tail = src;
      if (useVelFilter) {
        const filt = ctx.createBiquadFilter();
        filt.type = 'lowpass';
        filt.frequency.value = filterFreq;
        tail.connect(filt);
        tail = filt;
        created.push(filt);
      }
      const panVal = explicitPan !== null
        ? explicitPan
        : (!stereo ? Math.max(-0.35, Math.min(0.35, ((note - 60) / 48) * 0.35)) : 0);
      if (panVal !== 0 && typeof ctx.createStereoPanner === 'function') {
        const panner = ctx.createStereoPanner();
        panner.pan.value = panVal;
        tail.connect(panner);
        tail = panner;
        created.push(panner);
      }
      const gainNode = ctx.createGain();
      gainNode.gain.value = gain;
      tail.connect(gainNode);
      gainNode.connect(target);
      // 有制音器（釋音取樣）的就是鋼琴：也送進共鳴弦的匯流排（踏板或按住的鍵決定哪些弦會響）
      // （匯流排由 setPedal／setKeyHeld 建立：沒用到共鳴的頁面不會多出任何節點）
      const res = inst.release && this._res && this._res.ctx === ctx ? this._res : null;
      if (res) {
        const send = ctx.createGain();
        send.gain.value = resonanceSend(note);
        gainNode.connect(send);
        send.connect(res.bus);
        created.push(send);
        // 踏板的卷積裡也有「這條弦被自己帶動」的那一份：同一個音的送出接到它自己那條弦的模態
        // （正負號相反、左右各一組），一樣經過踏板的開關，就把它從共鳴裡扣掉
        if (res.wet && res.pedal) {
          // 修正波形算一次要幾毫秒：不擋住按鍵，音開始以後再算，晚到的那一小段用 offset 跳過
          // （共鳴是從零慢慢長出來的，前幾十毫秒幾乎沒有東西可扣）
          setTimeout(() => {
            const fix = this._ownStringCorrection(ctx, note, layer, rate, v.rate);
            if (!fix) return;
            const fs = ctx.createBufferSource();
            fs.buffer = fix;
            const fg = ctx.createGain();
            fg.gain.value = gain * resonanceSend(note);
            fs.connect(fg);
            fg.connect(res.wet);
            fs.onended = () => { fs.disconnect(); fg.disconnect(); };
            const now = ctx.currentTime;
            fs.start(Math.max(now, startedAt), Math.max(0, now - startedAt));
          }, 0);
        }
        // 這個鍵正被按住：它那條弦的共振器不該被自己的聲音帶動，送一份 −1 過去抵銷
        const own = res.held.get(note);
        if (own) {
          const neg = ctx.createGain();
          neg.gain.value = -1;
          send.connect(neg);
          neg.connect(own.input);
          created.push(neg);
        }
      }
      created.push(gainNode);
      src.onended = () => { for (const n of created) n.disconnect(); };
      startAt(ctx, gainNode, src, opts);
      active.push({ src, gainNode });
    }

    let released = false;
    return {
      source: active[0].src,
      sources: active.map((a) => a.src),
      release: (fade = 0.22) => {
        if (released) return;
        released = true;
        const now = ctx.currentTime;
        const f = Math.max(0.02, fade);
        for (const { src, gainNode } of active) {
          gainNode.gain.cancelScheduledValues(now);
          gainNode.gain.setTargetAtTime(0, now, f / 4);
          try { src.stop(now + f); } catch {}
        }
        // 放開鍵的制音器釋音（平台鋼琴）：release 樣本本身經過正規化，音量需大幅壓低並隨按鍵時間衰減，否則尾音會像「咚咚」敲擊聲
        const heldSec = Math.max(0, now - startedAt);
        const relEnv = Math.exp(-heldSec * 0.7);
        if (relEnv >= 0.08 && inst.release && inst.release.notes && inst.release.notes.length && target) {
          const relHit = nearestSample(inst.release.notes, note);
          const relBuf = relHit ? this.bufferFor(relHit.pcm, inst.release.rate) : null;
          if (relBuf && ctx.createBufferSource) {
            const relSrc = ctx.createBufferSource();
            relSrc.buffer = relBuf;
            relSrc.playbackRate.value = 2 ** ((note - relHit.midi) / 12);
            const relGain = ctx.createGain();
            relGain.gain.value = Math.min(1, baseGain * 0.08 * relEnv);
            relSrc.connect(relGain);
            relGain.connect(target);
            relSrc.onended = () => { relGain.disconnect(); };
            relSrc.start(now);
          }
        }
      },
    };
  }

  /** 給離線算 MIDI 用的樣子：{ rate, notes: [{ midi, pcm }] }（取樣率是 AudioContext 的）。
   *  單聲道與開頭靜音的處理在 prepareSample 裡（載入時就做完了）。 */
  pcm(name) {
    const inst = this.instruments.get(name);
    if (!inst || !inst.notes.length) return null;
    return {
      rate: inst.notes[0].rate || 44100,
      notes: inst.notes.map((n) => ({ midi: n.midi, layers: n.layers, ...(n.takes ? { takes: n.takes } : {}) })),
      ...(inst.release
        ? { release: { rate: inst.release.rate, kit: Object.fromEntries(inst.release.notes.map((n) => [n.midi, [{ vel: 0, gain: 1, pcm: [n.pcm] }]])) } }
        : {}),
    };
  }

  /** 把已載入的樂器整理成 renderMidi 認得的樣子：{ 'sampled:violin': { rate, notes } }。 */
  voices(names = [...this.instruments.keys()]) {
    const out = {};
    for (const name of names) {
      const pcm = this.pcm(name);
      if (pcm) out[sampleName(name)] = pcm;
    }
    return out;
  }
}
