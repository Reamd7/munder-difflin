/**
 * Pure 24h Circadian Sky & Lighting Model for Solaris Rotunda & Terraced Amphitheater.
 * Zero DOM/Electron dependencies so it can be unit-tested cleanly in Node.
 */
export type CircadianPhase = 'dawn' | 'day' | 'dusk' | 'night';

export interface CircadianState {
  hour: number;
  phase: CircadianPhase;
  labelZh: string;
  clockText: string;
  skyTop: number;
  skyMid: number;
  skyHorizon: number;
  nightness: number;
  goldenHour: number;
  isNightMode: boolean;
  arcProgress: number;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

export function lerpColor(a: number, b: number, t: number): number {
  const k = clamp01(t);
  const r = Math.round(((a >> 16) & 0xff) * (1 - k) + ((b >> 16) & 0xff) * k);
  const g = Math.round(((a >> 8) & 0xff) * (1 - k) + ((b >> 8) & 0xff) * k);
  const bl = Math.round((a & 0xff) * (1 - k) + (b & 0xff) * k);
  return (r << 16) | (g << 8) | bl;
}

export function normalizeHour(h: number): number {
  if (!Number.isFinite(h)) return 12;
  const m = h % 24;
  return m < 0 ? m + 24 : m;
}

export function currentSystemHour(now = new Date()): number {
  return now.getHours() + now.getMinutes() / 60;
}

export function formatClockHour(hour: number): string {
  const h = normalizeHour(hour);
  const hh = Math.floor(h);
  const mm = Math.floor((h - hh) * 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

const STOPS = [
  { h: 0.0, top: 0x0f1d3a, mid: 0x1b2f56, hor: 0x2b436e },
  { h: 5.0, top: 0x18254a, mid: 0x35436e, hor: 0x6b587c },
  { h: 6.25, top: 0x3d68b0, mid: 0xd9848f, hor: 0xffc688 },
  { h: 8.5, top: 0x4a92d8, mid: 0x9ed2f5, hor: 0xeae6da },
  { h: 13.0, top: 0x4188d4, mid: 0x93caf2, hor: 0xe9e6dc },
  { h: 16.75, top: 0x457bc7, mid: 0x9bbce0, hor: 0xf6debc },
  { h: 18.25, top: 0x243463, mid: 0xc76b6f, hor: 0xf7b176 },
  { h: 19.75, top: 0x122242, mid: 0x1e335c, hor: 0x304875 },
  { h: 24.0, top: 0x0f1d3a, mid: 0x1b2f56, hor: 0x2b436e }
];

export function computeCircadian(rawHour: number): CircadianState {
  const hour = normalizeHour(rawHour);
  let s0 = STOPS[0];
  let s1 = STOPS[1];
  for (let i = 0; i < STOPS.length - 1; i++) {
    if (hour >= STOPS[i].h && hour <= STOPS[i + 1].h) {
      s0 = STOPS[i];
      s1 = STOPS[i + 1];
      break;
    }
  }
  const t = (hour - s0.h) / Math.max(0.001, s1.h - s0.h);
  const skyTop = lerpColor(s0.top, s1.top, t);
  const skyMid = lerpColor(s0.mid, s1.mid, t);
  const skyHorizon = lerpColor(s0.hor, s1.hor, t);

  let phase: CircadianPhase;
  let labelZh: string;
  if (hour >= 5.5 && hour < 7.75) { phase = 'dawn'; labelZh = '破晓海湾'; }
  else if (hour >= 7.75 && hour < 17.0) { phase = 'day'; labelZh = '晴朗白昼'; }
  else if (hour >= 17.0 && hour < 19.5) { phase = 'dusk'; labelZh = '金色晚霞'; }
  else { phase = 'night'; labelZh = '灯火夜湾'; }

  const nightness = clamp01(Math.max(1 - smoothstep(5.0, 7.5, hour), smoothstep(17.0, 19.75, hour)));
  const goldenHour = clamp01(Math.max(
    Math.exp(-Math.pow((hour - 6.25) / 1.0, 2)),
    Math.exp(-Math.pow((hour - 18.25) / 1.0, 2))
  ));
  const isNightMode = hour < 5.5 || hour >= 19.5;
  const arcProgress = !isNightMode
    ? clamp01((hour - 5.5) / 14.0)
    : clamp01((hour >= 19.5 ? hour - 19.5 : hour + 4.5) / 10.0);

  return {
    hour,
    phase,
    labelZh,
    clockText: formatClockHour(hour),
    skyTop,
    skyMid,
    skyHorizon,
    nightness,
    goldenHour,
    isNightMode,
    arcProgress
  };
}
