import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMidi, renderMidi, renderMidiStereo, INSTRUMENTS, instrumentNote, noteFreq, renderSfx, HOLD_SECONDS, SAMPLE_RATE, MAX_MIDI_SECONDS,
} from '../src/index.js';

import { track, smf, name, tempo } from './smf.js';

test('parseMidi: format 1, tempo map, running status, velocity-0 note off', () => {
  const conductor = track([[0, ...tempo(500000)], [1440, ...tempo(250000)]]); // 120 BPM, then 240 from beat 3
  const melody = track([
    [0, ...name('Lead')],
    [0, 0xc0, 80],                  // program change
    [0, 0x90, 60, 100],             // C4 on
    [480, 60, 0],                   // running status, velocity 0 = off (0.5 s)
    [480, 0x90, 64, 127],           // E4 at beat 2 (1.0 s)
    [960, 0x80, 64, 0],             // off at beat 4: 1 beat @120 + 1 beat @240 = 0.5+0.25
  ]);
  const drums = track([[0, 0x99, 36, 90], [240, 0x89, 36, 0]]);
  const midi = parseMidi(smf(1, 480, [conductor, melody, drums]));

  assert.equal(midi.tracks.length, 2, 'the conductor track has no notes');
  const [lead, kit] = midi.tracks;
  assert.equal(lead.name, 'Lead');
  assert.equal(lead.program, 80);
  assert.deepEqual(lead.notes.map((n) => n.note), [60, 64]);
  assert.ok(Math.abs(lead.notes[0].dur - 0.5) < 1e-9);
  assert.ok(Math.abs(lead.notes[1].time - 1.0) < 1e-9);
  assert.ok(Math.abs(lead.notes[1].dur - 0.75) < 1e-9, `tempo change mid-note: ${lead.notes[1].dur}`);
  assert.ok(Math.abs(lead.notes[0].vel - 100 / 127) < 1e-9);
  assert.equal(kit.channel, 9);
  assert.equal(kit.instrument, 'drums');
  assert.ok(Math.abs(midi.duration - 1.75) < 1e-9);
});

test('parseMidi: format 0 splits channels into separate parts', () => {
  const midi = parseMidi(smf(0, 96, [track([
    [0, 0x90, 72, 100], [0, 0x91, 36, 100], [96, 0x80, 72, 0], [0, 0x81, 36, 0],
  ])]));
  assert.deepEqual(midi.tracks.map((t) => t.channel), [0, 1]);
  assert.equal(midi.tracks[1].instrument, 'triangle', 'a low part defaults to the triangle bass');
});

test('parseMidi: notes never switched off end with their track', () => {
  const midi = parseMidi(smf(0, 96, [track([[0, 0x90, 60, 100], [192, 0xff, 0x01, 0]])]));
  assert.equal(midi.tracks[0].notes.length, 1);
  assert.ok(Math.abs(midi.tracks[0].notes[0].dur - 1) < 1e-9);
});

test('parseMidi rejects malformed input with an Error, never a hang', () => {
  assert.throws(() => parseMidi(new Uint8Array([1, 2, 3])), /Invalid MIDI/);
  assert.throws(() => parseMidi(new TextEncoder().encode('RIFF....WAVEfmt ')), /Invalid MIDI/);
  const good = smf(0, 96, [track([[0, 0x90, 60, 100], [96, 0x80, 60, 0]])]);
  for (let cut = 1; cut < good.length - 4; cut++) {
    assert.throws(() => parseMidi(good.subarray(0, cut)), Error, `truncated at ${cut}`);
  }
  assert.throws(() => parseMidi('nope'), TypeError);
});

test('parseMidi unwraps the containers these files really arrive in', () => {
  const bare = smf(0, 480, [track([[0, ...tempo(500000)], [0, 0x90, 60, 100], [240, 0x80, 60, 0]])]);
  const asc = (s) => [...s].map((c) => c.charCodeAt(0));
  const le32 = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
  const cat = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  };
  // RIFF/RMID is what Windows tools write (.rmi, and .mid files from them too).
  const rmid = cat(new Uint8Array(asc('RIFF')), new Uint8Array(le32(4 + 8 + bare.length)),
    new Uint8Array(asc('RMID')), new Uint8Array(asc('data')), new Uint8Array(le32(bare.length)), bare);
  // An ID3 tag glued on by an editor, and a few stray bytes are equally common.
  const tagged = cat(new Uint8Array([...asc('ID3'), 3, 0, 0, 0, 0, 0, 0x20, 0x40]), new Uint8Array(256), bare);
  const padded = cat(new Uint8Array(16).fill(0x20), bare);
  const junk = cat(new Uint8Array([0, 0, 0, 0, 1, 2, 3, 4]), bare);

  for (const [what, bytes] of [['bare', bare], ['RIFF/RMID', rmid], ['ID3', tagged], ['padding', padded], ['junk', junk]]) {
    const midi = parseMidi(bytes);
    assert.equal(midi.tracks.length, 1, what);
    assert.equal(midi.tracks[0].notes.length, 1, what);
    assert.ok(Math.abs(midi.duration - 0.25) < 1e-9, what);
    assert.equal(midi.tracks[0].notes[0].note, 60, what);
  }

  // A file that only claims to be MIDI must say what it actually looks like.
  const message = (bytes) => {
    try { parseMidi(bytes); return ''; } catch (e) { return e.message; }
  };
  assert.match(message(cat(new Uint8Array(asc('RIFF')), new Uint8Array(le32(100)), new Uint8Array(asc('WAVEfmt ')), new Uint8Array(40))), /RIFF\/WAVE audio file/);
  assert.match(message(new TextEncoder().encode('<!DOCTYPE html><html>404</html>')), /text or markup/);
  assert.match(message(new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 1, 2, 3])), /gzip-compressed/);
  assert.match(message(cat(new Uint8Array([...asc('ID3'), 3, 0, 0, 0, 0, 0, 0, 0]), new Uint8Array(200))), /MP3 file/);
  assert.match(message(new Uint8Array([1, 2, 3])), /not a Standard MIDI File/);
  // Letters that merely look like a header are not one.
  assert.match(message(new TextEncoder().encode('MThd is a nice four letter word, honestly it is')), /not a Standard MIDI File|no MThd header/);
});

test('renderMidi: length, peak, mute, speed and overrides', () => {
  const midi = parseMidi(smf(1, 480, [
    track([[0, ...tempo(500000)]]),
    track([[0, 0x90, 60, 127], [960, 0x80, 60, 0], [0, 0x90, 67, 127], [960, 0x80, 67, 0]]),
    track([[0, 0x99, 36, 127], [480, 0x89, 36, 0], [0, 0x99, 38, 127], [480, 0x89, 38, 0]]),
  ]));
  const peak = (a) => a.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const full = renderMidi(midi);
  assert.equal(full.length, Math.ceil((midi.duration + 1.5) * SAMPLE_RATE));
  assert.ok(peak(full) > 0.1 && peak(full) <= 0.9 + 1e-6);
  assert.equal(peak(renderMidi(midi, { tracks: [{ mute: true }, { volume: 0 }] })), 0);
  const fast = renderMidi(midi, { speed: 2 });
  assert.equal(fast.length, Math.ceil((midi.duration / 2 + 1.5) * SAMPLE_RATE));
  for (const instrument of Object.keys(INSTRUMENTS)) {
    assert.ok(peak(renderMidi(midi, { tracks: [{ instrument }] })) > 0.05, instrument);
  }
  assert.throws(() => renderMidi(midi, { tracks: [{ instrument: 'kazoo' }] }), /Unknown instrument/);
  assert.throws(() => renderMidi(null), TypeError);
});

test('renderMidi caps very long files instead of allocating without limit', () => {
  const midi = { duration: 36000, tracks: [{ instrument: 'square', notes: [{ time: 35000, dur: 1, note: 60, vel: 1 }] }] };
  assert.equal(renderMidi(midi, { sampleRate: 8000 }).length, MAX_MIDI_SECONDS * 8000);
});

test('instruments: held notes follow the note length, others keep their envelope', () => {
  assert.equal(noteFreq(69), 440);
  const held = instrumentNote('organ', 60, { seconds: 1 });
  assert.ok(Math.abs(held.attack + held.sustain - 1) < 1e-9);
  assert.equal(held.decay, INSTRUMENTS.organ.release);
  assert.ok(Math.abs(instrumentNote('square', 60).sustain - (HOLD_SECONDS - 0.005)) < 1e-9, 'keyboard default');
  assert.equal(instrumentNote('bell', 60, { seconds: 5 }).decay, INSTRUMENTS.bell.params.decay);
  assert.ok(Math.abs(instrumentNote('square', 60, { vel: 0.5 }).vol - INSTRUMENTS.square.params.vol / 2) < 1e-12);
  for (const k of Object.keys(INSTRUMENTS)) {
    const pcm = renderSfx(instrumentNote(k, 60, { seconds: 0.3 }));
    assert.ok(pcm.length > 0 && pcm.some((v) => Math.abs(v) > 0.05), k);
  }
  assert.throws(() => instrumentNote('kazoo', 60), /Unknown instrument/);
});

test('parseMidi honours CC64 sustain pedal', () => {
  const bytes = smf(1, 480, [
    track([[0, ...tempo(500000)]]),
    track([
      [0, 0xb0, 64, 127],     // pedal down at t=0
      [0, 0x90, 60, 100],     // C4 on at t=0
      [480, 0x80, 60, 0],     // C4 note-off at t=0.5s (held by pedal)
      [480, 0xb0, 64, 0],     // pedal up at t=1.0s
    ]),
  ]);
  const m = parseMidi(bytes);
  assert.equal(m.tracks[0].notes.length, 1);
  assert.ok(Math.abs(m.tracks[0].notes[0].dur - 1.0) < 1e-6, `sustained note should last 1.0s, got ${m.tracks[0].notes[0].dur}`);
  // 踏板的開關也留下來（匯出時鋼琴的共鳴弦要知道什麼時候踩著）
  assert.deepEqual(m.tracks[0].pedal, [{ time: 0, down: true }, { time: 1, down: false }]);
});

test('a pedalled sampled piano gets sympathetic resonance in the export, an unpedalled one is untouched', () => {
  const pedalled = parseMidi(smf(1, 480, [
    track([[0, ...tempo(500000)]]),
    track([[0, 0xb0, 64, 127], [0, 0x90, 57, 100], [960, 0x80, 57, 0], [960, 0xb0, 64, 0]]),
  ]));
  const plain = parseMidi(smf(1, 480, [
    track([[0, ...tempo(500000)]]),
    track([[0, 0x90, 57, 100], [1920, 0x80, 57, 0]]),
  ]));
  // 一秒的 A3（220 Hz）錄音，帶釋音的結構（＝有制音器的鋼琴）
  const tone = Float32Array.from({ length: 44100 }, (_, i) => Math.sin((2 * Math.PI * 220 * i) / 44100) * 0.5 * (1 - i / 44100));
  const piano = { 'sampled:grand': { rate: 44100, notes: [{ midi: 57, rate: 44100, layers: [{ vel: 0, pcm: tone }] }], release: { rate: 44100, kit: {} } } };
  const opts = { tracks: [{ instrument: 'sampled:grand' }], samples: piano };
  const withPedal = renderMidiStereo(pedalled, opts);
  const without = renderMidiStereo(plain, opts);
  // 沒踩踏板：沒有共鳴，跟一般的鋼琴音軌一樣（兩個檔的音長相同，只差踏板）
  const diff = withPedal.left.reduce((s, v, i) => s + (v - without.left[i]) ** 2, 0);
  assert.ok(diff > 0, 'the pedal must add resonance');
  // 共鳴落在原音以下（校正目標 −20 dB，容許取樣與合成訊號的差）
  const energy = (a, from, to) => { let s = 0; for (let i = Math.floor(from); i < to; i++) s += a[i] * a[i]; return s; };
  const res = withPedal.left.map((v, i) => v - without.left[i]);
  const db = 10 * Math.log10(energy(res, 0, 44100) / energy(without.left, 0, 44100));
  assert.ok(db < -8 && db > -40, `resonance should sit well under the note, got ${db.toFixed(1)} dB`);
  // 放開踏板（t = 2 s）之後，制音器在 0.2 秒內把共鳴壓到聽不到
  assert.ok(energy(res, 2.2 * 44100, 2.5 * 44100) < 1e-4 * energy(res, 1.5 * 44100, 2 * 44100), 'dampers must stop the resonance');
});

test('parseMidi: a tempo change before every note stays linear (was O(notes × tempos), 4 s for 1.2 MB)', () => {
  // 演奏錄製的 MIDI 常常每個音前都有一個 tempo 事件（rubato）
  const n = 40000;
  const events = [];
  for (let i = 0; i < n; i++) {
    events.push([0, ...tempo(i % 2 ? 250000 : 500000)], [0, 0x90, 60, 100], [96, 0x80, 60, 0]);
  }
  const t0 = performance.now();
  const midi = parseMidi(smf(0, 96, [track(events)]));
  const ms = performance.now() - t0;
  const notes = midi.tracks[0].notes;
  assert.equal(notes.length, n);
  // 一拍 96 tick，交替 0.5 s／0.25 s：第 i 個音開始在 0.375·i（偶數拍先）
  assert.ok(Math.abs(notes[1].time - 0.5) < 1e-9 && Math.abs(notes[2].time - 0.75) < 1e-9);
  assert.ok(Math.abs(notes[n - 1].time - (0.375 * (n - 2) + 0.5)) < 1e-6);
  assert.ok(ms < 1000, `parsing took ${ms.toFixed(0)} ms`);
});
