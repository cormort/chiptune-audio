import { renderSfxInto, SAMPLE_RATE, WAVE } from './sfx.js';
import { INSTRUMENTS, instrumentNote, resolveInstrument } from './instruments.js';
import { mixSampleInto, sampleVoice, resonanceSend, renderResonance } from './samples.js';
import { pickHit, SAMPLE_KIT } from './drums.js';

/** Longest MIDI render, in seconds. Later notes are dropped: a 5-minute mono
 *  buffer at 48 kHz is already ~58 MB. */
export const MAX_MIDI_SECONDS = 300;

/** Ring-out added after the last note so decays are not cut off. */
const TAIL_SECONDS = 1.5;

/** Level a sampled note is mixed at before the final normalisation. Recordings
 *  are already normalised, so this is headroom for chords rather than volume. */
const SAMPLE_VOICE_GAIN = 0.7;
/** Fade applied from note-off to the end of a sampled note (a sampler's release). */
const SAMPLE_RELEASE_SECONDS = 0.14;
/** Level a drum hit is mixed at before the final normalisation: the recordings are
 *  normalised per hit, so this is headroom, not volume (each hit carries its own
 *  `gain` from the kit data, which is what balances kick against hi-hat). */
const KIT_VOICE_GAIN = 0.9;
/** 放開鍵的釋音（鋼琴的制音器聲）混音音量：它只是收尾的細節，必須壓低避免尾音出現明顯「咚咚」聲。 */
const SAMPLE_RELEASE_GAIN = 0.09;

const DRUM_CHANNEL = 9; // GM channel 10

/** Pending note-ons kept per (channel, pitch) before the oldest is stolen.
 *  Bounds what a malformed file can ask the renderer for; see parseMidi(). */
const MAX_PENDING_NOTES = 8;

const ascii = (bytes, at, s) => {
  if (at < 0 || at + s.length > bytes.length) return false;
  for (let i = 0; i < s.length; i++) if (bytes[at + i] !== s.charCodeAt(i)) return false;
  return true;
};

/** True when a Standard MIDI header starts at `at`. The declared header length
 *  and format have to be plausible *and* a chunk id has to follow, so the four
 *  letters "MThd" appearing by chance inside some other kind of file do not
 *  qualify. */
function isMThdAt(bytes, at) {
  if (at + 14 > bytes.length || !ascii(bytes, at, 'MThd')) return false;
  const len = ((bytes[at + 4] << 24) | (bytes[at + 5] << 16) | (bytes[at + 6] << 8) | bytes[at + 7]) >>> 0;
  const format = (bytes[at + 8] << 8) | bytes[at + 9];
  const after = at + 8 + len;
  if (len < 6 || len > 1024 || format > 2 || after + 4 > bytes.length) return false;
  for (let i = 0; i < 4; i++) {           // MTrk, or an XF/unknown chunk
    const b = bytes[after + i];
    if (b < 0x20 || b > 0x7e) return false;
  }
  return true;
}

/** Offset of the MIDI header, skipping the wrappers these files really arrive
 *  in: a RIFF/RMID container (what Windows tools write, extension .rmi or
 *  .mid), an ID3 tag glued on by an editor, or a few stray bytes. -1 when there
 *  is no plausible header anywhere — a file that only *claims* to be MIDI has
 *  nothing to find. */
function findMThd(bytes) {
  if (isMThdAt(bytes, 0)) return 0;
  if (ascii(bytes, 0, 'RIFF')) {
    // chunk list: 4-byte id, 4-byte length (little-endian here), payload, pad
    let pos = 12;
    while (pos + 8 <= bytes.length) {
      const len = (bytes[pos + 4] | (bytes[pos + 5] << 8) | (bytes[pos + 6] << 16) | (bytes[pos + 7] << 24)) >>> 0;
      if (ascii(bytes, pos, 'data')) {
        const end = Math.min(bytes.length, pos + 8 + len);
        for (let at = pos + 8; at + 14 <= end; at++) if (isMThdAt(bytes, at)) return at;
      }
      pos += 8 + len + (len & 1);
    }
  }
  for (let at = 1; at + 14 <= bytes.length; at++) if (isMThdAt(bytes, at)) return at;
  return -1;
}

/** What a file that holds no MIDI actually looks like, so the error says
 *  something more useful than "missing header". */
function describeContainer(bytes) {
  if (ascii(bytes, 0, 'RIFF')) {
    return ascii(bytes, 8, 'WAVE') ? 'a RIFF/WAVE audio file (.wav), not MIDI' : 'a RIFF container without MIDI data';
  }
  if (ascii(bytes, 0, 'ID3')) return 'an MP3 file (ID3 tag), not MIDI';
  if (ascii(bytes, 0, 'FORM')) return 'an IFF/AIFF file, not MIDI';
  if (ascii(bytes, 0, 'fLaC')) return 'a FLAC file, not MIDI';
  if (ascii(bytes, 0, 'OggS')) return 'an Ogg file, not MIDI';
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return 'gzip-compressed data';
  if (ascii(bytes, 0, 'PK')) return 'a ZIP archive';
  if (bytes[0] === 0x3c || ascii(bytes, 0, '<!DO') || ascii(bytes, 0, '{') || ascii(bytes, 0, '[')) {
    return 'text or markup, not MIDI (a download page, or a file saved as .mid by a browser?)';
  }
  return 'not a Standard MIDI File';
}

/** Parse a Standard MIDI File (format 0 or 1).
 *  Returns { duration, tracks } where every track is one (MTrk, channel) pair
 *  that has notes: { name, channel, program, instrument, notes }, and each note
 *  is { time, dur, note, vel } in seconds (vel 0..1). `instrument` is a
 *  suggested INSTRUMENTS key, or 'drums' for channel 10.
 *  RIFF/RMID containers and tag-prefixed files are unwrapped to their MIDI
 *  payload; anything else throws an Error that names what the file looks like. */
export function parseMidi(data) {
  const bytes = data instanceof Uint8Array ? data
    : data instanceof ArrayBuffer ? new Uint8Array(data)
    : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : null;
  if (!bytes) throw new TypeError('parseMidi expects an ArrayBuffer or Uint8Array');

  const start = findMThd(bytes);
  let pos = 0;
  const fail = (why) => { throw new Error(`Invalid MIDI file: ${why}`); };
  const need = (n) => { if (pos + n > bytes.length) fail('unexpected end of data'); };
  const u8 = () => { need(1); return bytes[pos++]; };
  const u16 = () => { need(2); const v = (bytes[pos] << 8) | bytes[pos + 1]; pos += 2; return v; };
  const u32 = () => { need(4); const v = ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0; pos += 4; return v; };
  const tag = () => { need(4); const t = String.fromCharCode(...bytes.subarray(pos, pos + 4)); pos += 4; return t; };
  const vlq = () => {
    let v = 0;
    for (let i = 0; i < 4; i++) {
      const b = u8();
      v = (v << 7) | (b & 0x7f);
      if (!(b & 0x80)) return v;
    }
    return fail('variable-length number longer than 4 bytes');
  };

  if (start < 0) fail(`no MThd header — the file looks like ${describeContainer(bytes)}`);
  pos = start;
  if (tag() !== 'MThd') fail('missing MThd header');
  const headerLen = u32();
  if (headerLen < 6) fail('header too short');
  const format = u16();
  const trackCount = u16();
  const division = u16();
  pos += headerLen - 6;
  if (format > 2) fail(`unsupported format ${format}`);
  if (division === 0) fail('zero time division');

  // Ticks are converted to seconds after every tempo change is known (in format
  // 1 they live in the first track but apply to all of them).
  const tempos = [];      // { tick, usPerBeat }
  const raw = [];         // { trk, ch, tick, endTick, note, vel }
  const names = [];
  const programs = new Map(); // `${trk}:${ch}` -> first program seen
  const pedals = [];      // { trk, ch, tick, down }：延音踏板的開關（鋼琴的共鳴弦要用）

  let parsedTracks = 0;
  for (let trk = 0; trk < trackCount && pos < bytes.length; trk++) {
    const id = tag();
    const len = u32();
    const end = pos + len;
    if (end > bytes.length) fail('track runs past the end of the file');
    if (id !== 'MTrk') { pos = end; continue; } // unknown chunks are skipped per spec
    parsedTracks++;

    let tick = 0;
    let status = 0;
    const open = new Map();       // `${ch}:${note}` -> [{ tick, vel }] (FIFO)
    const pedal = new Map();      // ch -> boolean (CC64 >= 64)
    const sustained = new Map();  // ch -> [{ note, tick, vel }]
    while (pos < end) {
      tick += vlq();
      let b = u8();
      if (b & 0x80) status = b;
      else if (!status) fail('data byte without a status byte');
      else pos--; // running status: b was the first data byte

      if (status === 0xff) {
        const type = u8();
        const mlen = vlq();
        need(mlen);
        if (type === 0x51 && mlen === 3) {
          tempos.push({ tick, usPerBeat: (bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2] });
        } else if (type === 0x03 && names[trk] === undefined) {
          names[trk] = new TextDecoder().decode(bytes.subarray(pos, pos + mlen)).trim();
        }
        pos += mlen;
        status = 0; // meta and sysex cancel running status
        if (type === 0x2f) break;
        continue;
      }
      if (status === 0xf0 || status === 0xf7) {
        const slen = vlq();
        need(slen);
        pos += slen;
        status = 0;
        continue;
      }
      if (status >= 0xf0) fail(`unexpected system message 0x${status.toString(16)}`);

      const kind = status & 0xf0;
      const ch = status & 0x0f;
      const d1 = u8();
      const d2 = kind === 0xc0 || kind === 0xd0 ? 0 : u8();
      if (kind === 0x90 && d2 > 0) {
        // Re-striking a note while sustain pedal is held ends the sustained tail first
        const sus = sustained.get(ch);
        if (sus && sus.length) {
          for (let j = sus.length - 1; j >= 0; j--) {
            if (sus[j].note === d1) {
              const s = sus.splice(j, 1)[0];
              raw.push({ trk, ch, tick: s.tick, endTick: tick, upTick: s.up, note: s.note, vel: s.vel });
            }
          }
        }
        const k = `${ch}:${d1}`;
        let q = open.get(k);
        if (!q) { q = []; open.set(k, q); }
        // A retriggered pitch that never gets its note-off would otherwise leave
        // one pending note per retrigger, and every pending note becomes a voice
        // ringing to the end of the piece: a 16 KB file could ask for thousands
        // of stacked voices (measured: 4000 note-ons = 2.7 s of rendering and
        // 35 MB). Any synth steals the oldest voice here; eight is already more
        // overlap than the engine can use. Well-formed files never reach it.
        if (q.length >= MAX_PENDING_NOTES) q.shift();
        q.push({ tick, vel: d2 });
      } else if (kind === 0x80 || kind === 0x90) {
        const q = open.get(`${ch}:${d1}`);
        const on = q && q.shift();
        if (on) {
          if (pedal.get(ch)) {
            let sus = sustained.get(ch);
            if (!sus) { sus = []; sustained.set(ch, sus); }
            sus.push({ note: d1, tick: on.tick, vel: on.vel, up: tick });   // up：鍵真正放開的時間
          } else {
            raw.push({ trk, ch, tick: on.tick, endTick: tick, note: d1, vel: on.vel });
          }
        }
      } else if (kind === 0xb0 && d1 === 64) {
        const down = d2 >= 64;
        if (down !== !!pedal.get(ch)) pedals.push({ trk, ch, tick, down });
        if (down) {
          pedal.set(ch, true);
        } else {
          pedal.set(ch, false);
          const sus = sustained.get(ch);
          if (sus && sus.length) {
            for (const s of sus) raw.push({ trk, ch, tick: s.tick, endTick: tick, upTick: s.up, note: s.note, vel: s.vel });
            sus.length = 0;
          }
        }
      } else if (kind === 0xc0) {
        const k = `${trk}:${ch}`;
        if (!programs.has(k)) programs.set(k, d1);
      }
    }
    // Notes never switched off (or still held by sustain pedal) end with their track.
    for (const [k, q] of open) {
      const [ch, note] = k.split(':').map(Number);
      for (const on of q) raw.push({ trk, ch, tick: on.tick, endTick: tick, note, vel: on.vel });
    }
    for (const [ch, sus] of sustained) {
      for (const s of sus) raw.push({ trk, ch, tick: s.tick, endTick: tick, upTick: s.up, note: s.note, vel: s.vel });
    }
    pos = end;
  }

  // Some files declare more tracks than they hold, so only none at all is an error.
  if (trackCount > 0 && parsedTracks === 0) fail('no track data');

  const toSeconds = tickConverter(division, tempos);
  const byPart = new Map();
  let duration = 0;
  for (const r of raw) {
    const time = toSeconds(r.tick);
    const dur = Math.max(0, toSeconds(r.endTick) - time);
    const key = `${r.trk}:${r.ch}`;
    if (!byPart.has(key)) byPart.set(key, { trk: r.trk, ch: r.ch, notes: [] });
    const n = { time, dur, note: r.note, vel: r.vel / 127 };
    // 被踏板延長的音：`held` 是鍵真正按住的長度（不踩踏板時按住的鍵才有共鳴，匯出要知道）
    if (r.upTick !== undefined) n.held = Math.max(0, Math.min(dur, toSeconds(r.upTick) - time));
    byPart.get(key).notes.push(n);
    if (time + dur > duration) duration = time + dur;
  }

  // 踏板事件跟著同一個聲部（有音符的聲部才有意義）
  for (const p of pedals) {
    const part = byPart.get(`${p.trk}:${p.ch}`);
    if (part) (part.pedal ||= []).push({ time: toSeconds(p.tick), down: p.down });
  }

  const parts = [...byPart.values()].sort((a, b) => a.trk - b.trk || a.ch - b.ch);
  let melodic = 0;
  const tracks = parts.map(({ trk, ch, notes, pedal }) => {
    notes.sort((a, b) => a.time - b.time || a.note - b.note);
    const program = programs.get(`${trk}:${ch}`) ?? 0;
    const name = names[trk] || `Track ${trk + 1}`;
    const track = { name, channel: ch, program, instrument: suggestInstrument(ch, program, notes, melodic++), notes };
    if (pedal) track.pedal = pedal.sort((a, b) => a.time - b.time);
    return track;
  });
  return { duration, tracks };
}

/** Tick -> seconds with a piecewise tempo map (default 120 BPM). SMPTE
 *  divisions (high bit set) are a fixed number of ticks per second. */
function tickConverter(division, tempos) {
  if (division & 0x8000) {
    const fps = 256 - (division >> 8); // two's-complement negative frame rate
    const perSecond = (fps === 29 ? 29.97 : fps) * (division & 0xff);
    return (tick) => tick / perSecond;
  }
  const map = [];
  let lastTick = 0, lastSec = 0, us = 500000;
  for (const t of tempos.sort((a, b) => a.tick - b.tick)) {
    lastSec += ((t.tick - lastTick) * us) / (division * 1e6);
    lastTick = t.tick;
    us = t.usPerBeat || us;
    map.push({ tick: lastTick, sec: lastSec, us });
  }
  // 二分搜尋最後一個 tick <= 目標的段落：線性掃描在「每個音前都有 tempo」的演奏錄製檔
  // 是 O(音符 × tempo)，1.2 MB 的檔案量到 4 秒主執行緒卡頓
  return (tick) => {
    let lo = 0, hi = map.length - 1, seg = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (map[mid].tick <= tick) { seg = map[mid]; lo = mid + 1; } else hi = mid - 1;
    }
    seg ||= { tick: 0, sec: 0, us: 500000 };
    return seg.sec + ((tick - seg.tick) * seg.us) / (division * 1e6);
  };
}

/** Default voice for a part: channel 10 is drums, GM bass programs or a low
 *  part get the triangle, the rest rotate through the pulse/saw leads. */
function suggestInstrument(ch, program, notes, index) {
  if (ch === DRUM_CHANNEL) return 'drums';
  if (program >= 32 && program <= 39) return 'triangle';
  let sum = 0;
  for (const n of notes) sum += n.note;
  if (notes.length && sum / notes.length < 48) return 'triangle';
  if (program >= 40 && program <= 51) return 'strings';
  if (program >= 56 && program <= 63) return 'brass';
  if (program >= 72 && program <= 79) return 'flute';
  if (program <= 7) return 'piano';
  return ['pulse25', 'square', 'pulse12', 'saw'][index % 4];
}

// GM percussion, collapsed onto a few chip drums.
function drumParams(note, vel, seed) {
  if (note === 35 || note === 36) {
    return { wave: WAVE.TRIANGLE, freq: 150, slide: -6, sustain: 0.02, decay: 0.1, vol: 0.55 * vel };
  }
  if (note === 37 || note === 38 || note === 39 || note === 40) {
    return { wave: WAVE.NOISE, freq: 9000, sustain: 0.02, decay: 0.1, vol: 0.28 * vel, bits: 4, seed };
  }
  if ([41, 43, 45, 47, 48, 50].includes(note)) {
    return { wave: WAVE.TRIANGLE, freq: 70 + (note - 41) * 12, slide: -3, sustain: 0.03, decay: 0.15, vol: 0.45 * vel };
  }
  if ([49, 52, 55, 57].includes(note)) {
    return { wave: WAVE.NOISE, freq: 16000, sustain: 0.05, decay: 0.6, vol: 0.12 * vel, seed };
  }
  if (note === 46 || note === 51 || note === 53 || note === 59) {
    return { wave: WAVE.NOISE, freq: 20000, sustain: 0.03, decay: 0.2, vol: 0.09 * vel, seed };
  }
  return { wave: WAVE.NOISE, freq: 20000, sustain: 0.005, decay: 0.03, vol: 0.08 * vel, seed };
}

/** Render a parseMidi() result with chip voices, to a mono Float32Array.
 *  opts.tracks[i] overrides track i: { instrument, volume (0..1), mute,
 *  transpose (semitones) }. opts.speed scales tempo (0.25..4, default 1).
 *  opts.samples maps an instrument name to decoded samples
 *  ({ 'sampled:violin': { rate, notes: [{ midi, pcm }] } }, see SampledInstruments.voices):
 *  a track using one is mixed from the recording instead of synthesised.
 *  The result is scaled down to a 0.9 peak instead of clipping. */
/** 立體版：回傳 `{ left, right }`。
 *
 *  立體來源的取樣（目前是平台鋼琴）走自己的左右聲道；單聲道來源（其他每一個樂器、
 *  合成音、鼓）在兩邊放一樣的訊號，所以結果是「單聲道相容的立體」。
 *  `renderMidi()` 仍然回傳單聲道（用每個樣本裡能量較大的那個聲道），行為不變。 */
export function renderMidiStereo(midi, opts = {}) {
  return renderMidiCore(midi, opts, true);
}

export function renderMidi(midi, opts = {}) {
  return renderMidiCore(midi, opts, false);
}

function renderMidiCore(midi, opts = {}, stereo = false) {
  if (!midi || !Array.isArray(midi.tracks)) throw new TypeError('renderMidi expects the result of parseMidi()');
  const sampleRate = opts.sampleRate > 0 ? opts.sampleRate : SAMPLE_RATE;
  const speedIn = Number(opts.speed);
  const speed = Number.isFinite(speedIn) ? Math.min(4, Math.max(0.25, speedIn)) : 1;
  const settings = Array.isArray(opts.tracks) ? opts.tracks : [];
  const samples = opts.samples || null;

  const end = Math.min(MAX_MIDI_SECONDS, (Number(midi.duration) || 0) / speed + TAIL_SECONDS);
  const frames = Math.ceil(end * sampleRate);
  const out = stereo ? { l: new Float32Array(frames), r: new Float32Array(frames) } : new Float32Array(frames);
  const limit = MAX_MIDI_SECONDS;
  // 單聲道來源：兩邊混一樣的（立體時），單聲道時就是原本那條路
  const add = (at, pcm, ratio, gain, mixOpts) => {
    if (stereo) {
      mixSampleInto(out.l, at, pcm, ratio, gain, mixOpts);
      mixSampleInto(out.r, at, pcm, ratio, gain, mixOpts);
    } else mixSampleInto(out, at, pcm, ratio, gain, mixOpts);
  };
  const addStereo = (at, left, right, ratio, gain, mixOpts) => {
    mixSampleInto(out.l, at, left, ratio, gain, mixOpts);
    mixSampleInto(out.r, at, right, ratio, gain, mixOpts);
  };
  const sfx = (at, params, rate) => {
    if (stereo) { renderSfxInto(out.l, at, params, rate); renderSfxInto(out.r, at, params, rate); }
    else renderSfxInto(out, at, params, rate);
  };

  midi.tracks.forEach((track, i) => {
    const s = settings[i] || {};
    if (s.mute) return;
    const volume = Number.isFinite(s.volume) ? Math.min(1, Math.max(0, s.volume)) : 1;
    if (volume === 0) return;
    const instrument = s.instrument || track.instrument;
    const voice = samples ? samples[instrument] : null;
    // 真實鼓組：`sampled:kit` 走的是 opts.samples[instrument].kit（見 src/drums.js）
    const kit = instrument === SAMPLE_KIT && voice && voice.kit ? voice.kit : null;
    const drums = instrument === 'drums' || instrument === SAMPLE_KIT;
    if (!drums && !voice && !resolveInstrument(instrument)) throw new Error(`Unknown instrument: ${instrument}`);
    // 指定了真實鼓組卻沒給鼓的樣本：是錯的，不是靜靜地播合成鼓（呼叫端要自己決定
    // 要不要退回 'drums'——頁面就是這樣做的）。
    if (instrument === SAMPLE_KIT && !kit) throw new Error(`Unknown instrument: ${instrument} (no drum samples were passed)`);
    const transpose = Number.isFinite(s.transpose) ? Math.round(s.transpose) : 0;

    let hit = 0;
    const rounds = new Map();     // 同一個鼓音連續打時輪流用不同的錄音（round robin）
    // 鋼琴（有制音器的取樣）：另外混一條送往共鳴弦的訊號（每個音乘上跟即時版一樣的
    // resonanceSend 校正），整條音軌混完再算共鳴——踩著踏板時 88 條弦，不踩時只有按住的鍵
    const resSend = voice && voice.release ? new Float32Array(frames) : null;
    const heldKeys = [];
    for (const n of track.notes) {
      const time = n.time / speed;
      if (time >= limit) break;
      const at = Math.round(time * sampleRate);
      const vel = (Number.isFinite(n.vel) ? n.vel : 1) * volume;
      const note = Math.min(127, Math.max(0, n.note + transpose));
      if (drums) {
        // 鼓是 one-shot：note-off 不切掉它（真實的鼓打下去就是讓它響完）。
        // 有取樣的音用錄音；這一套鼓沒錄到的音（例如定音鼓）退回合成鼓，不會靜音。
        const played = kit ? pickHit(kit[note], vel, rounds.get(note) || 0) : null;
        if (played) {
          rounds.set(note, (rounds.get(note) || 0) + 1);
          const ratio = (voice.rate / sampleRate);
          add(at, played.pcm, ratio, KIT_VOICE_GAIN * played.gain * vel);
        } else {
          sfx(at, drumParams(n.note, vel, (0x5eed + i * 7919 + hit++) >>> 0), sampleRate);
        }
        continue;
      }
      if (voice) {
        // 取樣：挑最近的錄音，用播放速率補半音；音長到 note-off 之後淡出，
        // 錄音本身放完就結束（樣本沒有循環，長音不會無限延長）。
        // 同一個音高連續出現時輪流用不同的 take（同一個音的不同次錄音）——
        // 每次都混同一段波形，是「這是取樣」最明顯的破綻。
        const round = rounds.get(note) || 0;
        const pick = sampleVoice(voice.notes, note, vel, round);
        // 有 take 就用那個 take；沒有才用力度層（通常一層，交界附近兩層等功率淡化）
        const parts = pick && (pick.take ? [{ pcm: pick.take, gain: 1 }] : pick.mix);
        if (parts && parts.length) {
          rounds.set(note, round + 1);
          const ratio = (voice.rate / sampleRate) * pick.rate;
          const mixOpts = { hold: n.dur / speed, release: SAMPLE_RELEASE_SECONDS, rate: sampleRate };
          const send = resonanceSend(note);
          for (const part of parts) {
            const gain = SAMPLE_VOICE_GAIN * vel * part.gain;
            // 立體樣本：左右各自混進去。單聲道時左右一樣，等於原本的行為。
            if (stereo && part.left && part.right) addStereo(at, part.left, part.right, ratio, gain, mixOpts);
            else add(at, part.pcm, ratio, gain, mixOpts);
            if (resSend) mixSampleInto(resSend, at, part.pcm || part.left, ratio, gain * send, mixOpts);
          }
          if (resSend) {
            // 這個鍵按住的時間（被踏板延長的音用 held）；self() 要用時才重混這個音自己的送出，
            // 讓共鳴扣掉「被敲的那條弦被自己帶動」的部分——踩不踩踏板都要（見 renderResonance）
            const keyDown = (n.held ?? n.dur) / speed;
            heldKeys.push({
              note, on: time, off: time + keyDown,
              self: () => {
                // 整個音（踩著踏板時鍵放開後還在響，那一段也要扣）
                const own = new Float32Array(Math.ceil((n.dur / speed + SAMPLE_RELEASE_SECONDS + 0.05) * sampleRate));
                for (const part of parts) mixSampleInto(own, 0, part.pcm || part.left, ratio, SAMPLE_VOICE_GAIN * vel * part.gain * send, mixOpts);
                return own;
              },
            });
          }
          // 放開鍵：鋼琴的「制音器」聲音。延音樣本在這裡被切掉，改由這個收尾。
          const rel = voice.release && pickHit(voice.release.kit[note], vel, 0);
          if (rel) {
            const relAt = at + Math.round((n.dur / speed) * sampleRate);
            add(relAt, rel.pcm, (voice.release.rate / sampleRate) * pick.rate, SAMPLE_RELEASE_GAIN * vel);
          }
        }
        continue;
      }
      const p = instrument === 'drums'
        ? drumParams(n.note, vel, (0x5eed + i * 7919 + hit++) >>> 0)
        : instrumentNote(instrument, note, { seconds: n.dur / speed, vel });
      sfx(at, p, sampleRate);
    }
    if (resSend) {
      const pedal = (track.pedal || []).map((e) => ({ time: e.time / speed, down: e.down }));
      const wet = renderResonance(resSend, pedal, sampleRate, { held: heldKeys });
      if (stereo) {
        for (let k = 0; k < frames; k++) { out.l[k] += wet.left[k]; out.r[k] += wet.right[k]; }
      } else {
        for (let k = 0; k < frames; k++) out[k] += (wet.left[k] + wet.right[k]) * 0.5;
      }
    }
  });

  let peak = 0;
  if (stereo) {
    for (let i = 0; i < frames; i++) peak = Math.max(peak, Math.abs(out.l[i]), Math.abs(out.r[i]));
  } else {
    for (let i = 0; i < out.length; i++) {
      const a = Math.abs(out[i]);
      if (a > peak) peak = a;
    }
  }
  if (peak > 0.9) {
    const g = 0.9 / peak;
    if (stereo) {
      for (let i = 0; i < frames; i++) { out.l[i] *= g; out.r[i] *= g; }
    } else {
      for (let i = 0; i < out.length; i++) out[i] *= g;
    }
  }
  return stereo ? { left: out.l, right: out.r } : out;
}
