// ================================================
// js/ui/naj-dl-center.js — 下载提示（V3.0 极简版）
// 只保留：右下角消息提示 + 提示音 + 标题栏入口跳转下载中心。
// 不再创建抽屉、横幅、提醒卡片（用户要求：别搞多余界面）。
// ================================================

let audioCtx = null;

export function beep(times) {
  try {
    const n = Math.max(1, Math.min(3, Number(times) || 1));
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    audioCtx = audioCtx || new Ctx();
    const ctx = audioCtx;
    for (let i = 0; i < n; i++) {
      const t0 = ctx.currentTime + i * 0.18;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, t0);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.12, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.18);
    }
  } catch (_) { /* 提示音失败不影响流程 */ }
}

function shellToast(msg, kind) {
  try {
    if (typeof window.__kansekiToast === 'function') { window.__kansekiToast(msg, kind); return; }
    if (window.parent && window.parent !== window && typeof window.parent.__kansekiToast === 'function') {
      window.parent.__kansekiToast(msg, kind);
      return;
    }
  } catch (_) { /* 忽略 */ }
  try { console.log('[下载] ' + msg); } catch (_) { }
}

/** 统一下载提示：右下角 toast（失败带提示音） */
export function notify(p) {
  if (!p) return;
  const msg = [p.title, p.text].filter(Boolean).join('：');
  const kind = p.kind === 'error' ? 'err' : (p.kind === 'ok' ? 'ok' : 'warn');
  shellToast(msg, kind);
  if (p.kind === 'error') beep(2);
}

export function openDrawer() {
  try { location.hash = '#/downloads'; } catch (_) { }
}

export function toggleDrawer() { openDrawer(); }

export function stopPolling() { /* 极简版不再轮询抽屉 */ }

export function initDownloadCenter() {
  window.__najDlOpenDrawer = openDrawer;
  window.__najDlNotify = notify;
  window.__najDlBeep = beep;
}
