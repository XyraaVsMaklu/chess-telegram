'use strict';
// XREBELIOUNZ Chess Arena — efek gerak, skak, dan suara.
(function () {
  const css = `
.sq.chk{background:#e5172f!important;animation:fx-danger .7s ease-in-out infinite alternate;z-index:2}
.sq.chk .pc{animation:fx-king .35s ease-in-out infinite alternate}
.board.fx-check{animation:fx-board .7s ease-in-out infinite alternate}
@keyframes fx-danger{from{box-shadow:0 0 4px 1px #ff1f3d,inset 0 0 0 3px #7d0012}to{box-shadow:0 0 20px 8px #ff1f3d,inset 0 0 0 3px #fff}}
@keyframes fx-king{from{transform:rotate(-8deg) scale(1.05)}to{transform:rotate(8deg) scale(1.18)}}
@keyframes fx-board{from{outline:3px solid #e5172f;outline-offset:0}to{outline:8px solid #e5172f;outline-offset:2px}}
.fx-banner{position:fixed;left:0;right:0;top:38%;z-index:200;pointer-events:none;text-align:center;font:italic 900 clamp(38px,13vw,80px)/1 system-ui;color:#fff;
  -webkit-text-stroke:2px #111;text-shadow:0 5px 0 #111,0 0 26px var(--fx);background:linear-gradient(90deg,transparent,var(--fx),transparent);padding:16px 0}
.fx-flash{position:fixed;inset:0;z-index:190;pointer-events:none;background:radial-gradient(circle,transparent 35%,#e5172fcc)}
.fx-bit{position:fixed;width:9px;height:9px;z-index:195;pointer-events:none;border:1px solid #111}
.fx-sound{position:fixed;right:10px;bottom:10px;z-index:90;width:40px;height:40px;border-radius:50%;border:3px solid #171717;background:#fff;font-size:18px}`;
  document.head.appendChild(Object.assign(document.createElement('style'), { textContent: css }));

  const calm = () => window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  let muted = false;
  try { muted = localStorage.getItem('chessMuted') === '1'; } catch (e) {}

  // ---------- suara ----------
  let ctx = null, voice = null;
  function unlock() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!ctx) {
      ctx = new AC();
      // Rekaman suara "SKAK KING": taruh di chess-web/skak-king.mp3.
      fetch('skak-king.mp3').then(r => r.ok ? r.arrayBuffer() : Promise.reject())
        .then(b => ctx.decodeAudioData(b)).then(b => { voice = b; }).catch(() => {});
    }
    if (ctx.state === 'suspended') ctx.resume();
  }
  document.addEventListener('pointerdown', unlock, { passive: true });

  function tone(type, from, to, seconds, volume, delay) {
    if (muted || !ctx) return;
    const at = ctx.currentTime + (delay || 0), o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(from, at);
    o.frequency.exponentialRampToValueAtTime(to, at + seconds);
    g.gain.setValueAtTime(volume, at);
    g.gain.exponentialRampToValueAtTime(0.001, at + seconds);
    o.connect(g).connect(ctx.destination);
    o.start(at); o.stop(at + seconds);
  }
  function shoutCheck() {
    if (muted) return;
    tone('sine', 140, 32, 0.8, 0.9);
    tone('sawtooth', 220, 55, 0.45, 0.25);
    tone('square', 880, 440, 0.18, 0.12, 0.05);
    if (voice && ctx) {
      const s = ctx.createBufferSource(); s.buffer = voice; s.connect(ctx.destination); s.start(ctx.currentTime + 0.12);
    } else if (window.speechSynthesis && window.SpeechSynthesisUtterance) {
      const u = new SpeechSynthesisUtterance('Skak King!');
      u.lang = 'en-US'; u.pitch = 0.3; u.rate = 0.85; u.volume = 1;
      speechSynthesis.cancel(); speechSynthesis.speak(u);
    }
  }

  // ---------- visual ----------
  function banner(text, color) {
    const el = document.createElement('div');
    el.className = 'fx-banner'; el.textContent = text; el.style.setProperty('--fx', color);
    document.body.appendChild(el);
    if (!calm() && el.animate) el.animate([{ transform: 'scale(3)', opacity: 0 }, { transform: 'scale(.92)', opacity: 1, offset: .18 }, { transform: 'scale(1)', opacity: 1, offset: .82 }, { transform: 'translateX(60%)', opacity: 0 }], { duration: 1500, easing: 'ease-out' });
    setTimeout(() => el.remove(), 1500);
  }
  function flash() {
    if (calm()) return;
    const el = document.createElement('div'); el.className = 'fx-flash'; document.body.appendChild(el);
    if (el.animate) el.animate([{ opacity: 0 }, { opacity: 1 }, { opacity: 0 }, { opacity: .8 }, { opacity: 0 }], 800);
    setTimeout(() => el.remove(), 800);
  }
  function shake(el, power) {
    if (calm() || !el || !el.animate) return;
    el.animate([0, -1, 1, -.7, .7, -.3, 0].map(x => ({ transform: `translateX(${x * power}px)` })), 420);
  }
  function burst(square) {
    if (calm() || !square) return;
    const r = square.getBoundingClientRect(), colors = ['#e5172f', '#ffd23f', '#ffffff', '#4aa8ff'];
    for (let i = 0; i < 22; i++) {
      const bit = document.createElement('i');
      bit.className = 'fx-bit';
      bit.style.cssText = `left:${r.left + r.width / 2}px;top:${r.top + r.height / 2}px;background:${colors[i % 4]}`;
      document.body.appendChild(bit);
      const a = Math.PI * 2 * i / 22, d = r.width * (0.9 + Math.random());
      if (bit.animate) bit.animate([{ transform: 'none', opacity: 1 }, { transform: `translate(${Math.cos(a) * d}px,${Math.sin(a) * d}px) rotate(360deg)`, opacity: 0 }], { duration: 600, easing: 'ease-out', fill: 'forwards' });
      setTimeout(() => bit.remove(), 620);
    }
  }

  // Bidak meluncur dari petak asal. Papan digambar ulang berkali-kali, jadi animasi dilanjutkan dari waktu yang sama.
  const SLIDE = 420;
  let slide = null;
  function runSlide(board) {
    if (!slide || calm()) return;
    const elapsed = performance.now() - slide.at;
    if (elapsed >= SLIDE) { slide = null; return; }
    const from = board.querySelector(`[data-sq="${slide.from}"]`), to = board.querySelector(`[data-sq="${slide.to}"]`);
    const piece = to && to.querySelector('.pc');
    if (!from || !piece || !piece.animate) return;
    const a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
    piece.classList.remove('moved');
    to.style.zIndex = 5;
    const anim = piece.animate([
      { transform: `translate(${a.left - b.left}px,${a.top - b.top}px) scale(1)` },
      { transform: `translate(${(a.left - b.left) / 2}px,${(a.top - b.top) / 2}px) scale(1.5)`, offset: .5 },
      { transform: 'none' }
    ], { duration: SLIDE, easing: 'ease-in-out' });
    anim.currentTime = elapsed;
  }

  let seen = null;
  window.ChessFX = {
    update(g) {
      const board = document.getElementById('board');
      if (!board || !g) return;
      const moves = (g.moves || []).length;
      const playing = g.status === 'playing';
      board.classList.toggle('fx-check', !!g.check && (playing || g.reason === 'checkmate'));
      const prev = seen;
      seen = { id: g.id, moves, status: g.status };
      // Saat baru membuka pertandingan, langkah lama tidak diputar ulang.
      if (!prev || prev.id !== g.id) return;
      if (moves > prev.moves) {
        const m = g.moves[moves - 1];
        slide = { from: m.from, to: m.to, at: performance.now() };
        if (m.captured) {
          setTimeout(() => { burst(board.querySelector(`[data-sq="${m.to}"]`)); shake(board, 9); tone('triangle', 260, 60, 0.25, 0.6); }, SLIDE - 60);
        } else tone('triangle', 420, 160, 0.1, 0.35, 0.35);
        if (g.check && g.reason !== 'checkmate') {
          banner('⚠ SKAK KING!', '#e5172f'); flash(); shake(board, 14); shoutCheck();
          if (navigator.vibrate) navigator.vibrate([120, 60, 220]);
        }
      }
      if (prev.status === 'playing' && g.status === 'finished' && g.result !== 'aborted') {
        if (g.reason === 'checkmate') { banner('☠ SKAKMAT!', '#e5172f'); flash(); shake(board, 16); shoutCheck(); }
        else banner(g.result === 'draw' ? 'SERI' : 'SELESAI', '#c99a2e');
        [392, 494, 587].forEach((f, i) => tone('square', f, f, 0.18, 0.12, 0.9 + i * 0.14));
      }
      runSlide(board);
    }
  };

  const btn = Object.assign(document.createElement('button'), { className: 'fx-sound', textContent: muted ? '🔇' : '🔊', title: 'Suara' });
  btn.onclick = () => {
    muted = !muted; btn.textContent = muted ? '🔇' : '🔊';
    try { localStorage.setItem('chessMuted', muted ? '1' : '0'); } catch (e) {}
  };
  document.body.appendChild(btn);
})();
