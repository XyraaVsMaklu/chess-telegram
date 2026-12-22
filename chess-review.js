'use strict';
// XREBELIOUNZ Chess Arena — penilaian pertandingan, EXP, dan level.
const { spawn } = require('child_process');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { Chess } = require('chess.js');

const VALUE = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
const NAME = { p: 'pion', n: 'kuda', b: 'gajah', r: 'benteng', q: 'ratu', k: 'raja' };
const MATE = 10000;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const yieldLoop = () => new Promise(r => setImmediate(r));

// ---------------- LEVEL ----------------
// Level 1→2 butuh 100 EXP, lalu kebutuhan tiap level berikutnya digandakan.
function levelInfo(total) {
  let exp = Math.max(0, Math.floor(Number(total) || 0));
  const all = exp;
  let level = 1, need = 100;
  while (exp >= need) { exp -= need; level++; need *= 2; }
  return { level, exp, need, total: all };
}

// ---------------- MESIN ----------------
function startStockfish() {
  return new Promise(resolve => {
    let child, buf = '', waiter = null, dead = false;
    try { child = spawn(process.env.STOCKFISH_PATH || 'stockfish', [], { stdio: ['pipe', 'pipe', 'ignore'] }); }
    catch (e) { return resolve(null); }
    const fail = () => { dead = true; if (waiter) { const w = waiter; waiter = null; w.done(null); } resolve(null); };
    child.on('error', fail);
    child.on('close', fail);
    child.stdin.on('error', () => {});
    child.stdout.on('data', d => {
      buf += d.toString();
      if (waiter && waiter.test(buf)) { const w = waiter; waiter = null; w.done(buf); }
    });
    const ask = (cmd, test, ms) => new Promise(done => {
      if (dead) return done(null);
      buf = '';
      const timer = setTimeout(() => { waiter = null; done(null); }, ms);
      waiter = { test, done: v => { clearTimeout(timer); done(v); } };
      child.stdin.write(cmd + '\n');
    });
    ask('uci', s => s.includes('uciok'), 5000).then(ok => {
      if (!ok) { try { child.kill(); } catch (e) {} return resolve(null); }
      resolve({
        async analyse(fen) {
          const out = await ask(`position fen ${fen}\ngo movetime 120`, s => /bestmove\s+\S+.*\n/.test(s), 4000);
          if (!out) return null;
          const all = [...out.matchAll(/score (cp|mate) (-?\d+)/g)];
          const last = all[all.length - 1];
          const best = out.match(/bestmove\s+(\S+)/);
          if (!last) return null;
          const n = Number(last[2]);
          return { cp: last[1] === 'mate' ? (n > 0 ? MATE - n * 10 : -MATE - n * 10) : n, best: best ? best[1] : null };
        },
        close() { dead = true; try { child.kill(); } catch (e) {} }
      });
    });
  });
}

// Evaluator cadangan (bila Stockfish tidak tersedia): alpha-beta dangkal + lanjutan tangkapan.
// Memakai generator langkah internal chess.js karena jauh lebih cepat daripada moves({verbose:true}).
const sqName = i => 'abcdefgh'[i & 15] + (8 - (i >> 4));
const toUci = m => m.from + m.to + (m.promotion || '');
function staticEval(c) {
  let s = 0;
  for (let i = 0; i < 120; i++) {
    if (i & 0x88) continue;
    const p = c._board[i]; if (!p) continue;
    const r = i >> 4, f = i & 15;
    const center = 3.5 - Math.max(Math.abs(r - 3.5), Math.abs(f - 3.5));
    let v = VALUE[p.type];
    if (p.type === 'n' || p.type === 'b') v += center * 10;
    if (p.type === 'p') v += center * 4 + (p.color === 'w' ? 6 - r : r - 1) * 3;
    s += p.color === c._turn ? v : -v;
  }
  return s;
}
function search(c, depth, alpha, beta, budget) {
  const moves = c._moves();
  if (!moves.length) return { cp: c.isCheck() ? -MATE : 0, best: null };
  if (depth <= 0) {
    const stand = staticEval(c);
    if (depth <= -2 || budget.n <= 0 || stand >= beta) return { cp: stand, best: null };
    alpha = Math.max(alpha, stand);
  }
  const list = depth <= 0 ? moves.filter(m => m.captured) : moves;
  list.sort((a, b) => (VALUE[b.captured] || 0) - (VALUE[a.captured] || 0));
  let best = null, top = depth <= 0 ? alpha : -Infinity;
  for (const m of list) {
    if (budget.n-- <= 0 && best) break;
    c._makeMove(m);
    const score = -search(c, depth - 1, -beta, -alpha, budget).cp;
    c._undoMove();
    if (score > top) { top = score; best = m; }
    if (score > alpha) alpha = score;
    if (alpha >= beta) break;
  }
  return { cp: top, best: best ? sqName(best.from) + sqName(best.to) + (best.promotion || '') : null };
}

async function evaluateAll(fens, forceFallback) {
  const engine = forceFallback ? null : await startStockfish();
  const out = [];
  let used = engine ? 'stockfish' : 'bawaan';
  const started = Date.now();
  for (const fen of fens) {
    const c = new Chess(fen);
    let e = null;
    if (c.isCheckmate()) e = { cp: -MATE, best: null };
    else if (c.isDraw()) e = { cp: 0, best: null };
    else {
      if (engine) e = await engine.analyse(fen);
      if (!e) {
        if (engine) used = 'campuran';
        // Partai sangat panjang: pencarian diperpendek agar server tetap responsif.
        const depth = Date.now() - started > 30000 ? 1 : 2;
        e = search(c, depth, -Infinity, Infinity, { n: 2500 });
      }
    }
    out.push(e);
    await yieldLoop();
  }
  if (engine) engine.close();
  return { evals: out, engine: used };
}

// ---------------- PENILAIAN ----------------
const winPct = cp => 100 / (1 + Math.exp(-clamp(cp, -MATE, MATE) / 250));
const other = c => c === 'w' ? 'b' : 'w';
function pieces(c, color) {
  const out = [];
  c.board().forEach(row => row.forEach(p => { if (p && p.color === color) out.push(p); }));
  return out;
}
function isFork(c, to, color) {
  const me = c.get(to);
  if (!me) return false;
  let targets = 0;
  for (const p of pieces(c, other(color))) {
    if (p.type === 'p') continue;
    if ((p.type === 'k' || VALUE[p.type] > VALUE[me.type]) && c.attackers(p.square, color).includes(to)) targets++;
  }
  return targets >= 2;
}

function emptySide() {
  return {
    moves: 0, brilliant: 0, best: 0, excellent: 0, good: 0, inaccuracies: 0, mistakes: 0, blunders: 0,
    captures: 0, checks: 0, castles: 0, promotions: 0, forks: 0, missed: 0, hanging: 0, mate: false,
    developed: 0, center: 0, earlyQueen: 0, repeated: 0, inCheck: 0,
    acc: [], openingAcc: [], middleAcc: [], endAcc: [], losses: [], highlights: []
  };
}

async function reviewGame(game, opts = {}) {
  const c = new Chess();
  const plies = [], fens = [c.fen()];
  for (const m of (game.moves || [])) {
    let mv;
    try { mv = c.move({ from: m.from, to: m.to, promotion: m.promotion || 'q' }); } catch (e) { break; }
    plies.push(mv); fens.push(c.fen());
  }
  const { evals, engine } = await evaluateAll(fens, opts.forceFallback);
  const sides = { w: emptySide(), b: emptySide() };
  const startSquares = { w: ['b1', 'g1', 'c1', 'f1'], b: ['b8', 'g8', 'c8', 'f8'] };
  const rows = [], movedOnce = { w: new Set(), b: new Set() };

  for (let i = 0; i < plies.length; i++) {
    const m = plies[i], color = m.color, s = sides[color], opp = sides[other(color)];
    const after = new Chess(fens[i + 1]);
    const no = Math.floor(i / 2) + 1;
    s.moves++;
    const before = evals[i].cp, now = -evals[i + 1].cp;
    const delivered = after.isCheckmate();
    const playedBest = evals[i].best === toUci(m);
    let loss = clamp(clamp(before, -1500, 1500) - clamp(now, -1500, 1500), 0, 1500);
    if (playedBest || delivered) loss = 0;
    const drop = Math.max(0, winPct(before) - winPct(playedBest || delivered ? before : now));
    const accuracy = clamp(103.17 * Math.exp(-0.04354 * drop) - 3.17, 0, 100);

    const reply = evals[i + 1].best;
    const sacrifice = m.piece !== 'p' && m.piece !== 'k' &&
      VALUE[m.piece] - (VALUE[m.captured] || 0) >= 200 && after.attackers(m.to, other(color)).length > 0;
    let tag;
    if (delivered) tag = 'best';
    else if (playedBest && sacrifice && now >= 0) tag = 'brilliant';
    else if (playedBest) tag = 'best';
    else if (loss <= 25) tag = 'excellent';
    else if (loss <= 70) tag = 'good';
    else if (loss <= 130 || now > 700) tag = 'inaccuracy';
    else if (loss <= 270) tag = 'mistake';
    else tag = 'blunder';
    const key = { brilliant: 'brilliant', best: 'best', excellent: 'excellent', good: 'good', inaccuracy: 'inaccuracies', mistake: 'mistakes', blunder: 'blunders' }[tag];
    s[key]++;
    s.acc.push(accuracy);
    s.losses.push(loss);

    const heavy = new Set(['n', 'b', 'r', 'q']);
    const material = [...pieces(after, 'w'), ...pieces(after, 'b')].filter(p => heavy.has(p.type)).length;
    const phase = no <= 10 ? 'openingAcc' : material <= 6 ? 'endAcc' : 'middleAcc';
    s[phase].push(accuracy);

    const note = (good, text, weight) => s.highlights.push({ no, san: m.san, good, text, weight });
    if (m.captured) s.captures++;
    if (after.isCheck()) { s.checks++; opp.inCheck++; }
    if (m.flags.includes('k') || m.flags.includes('q')) { s.castles++; note(true, 'Rokade: raja diamankan dan benteng diaktifkan.', 40); }
    if (m.promotion) { s.promotions++; note(true, 'Promosi pion menjadi ' + NAME[m.promotion] + '.', 70); }
    if (no <= 10) {
      if ((m.piece === 'n' || m.piece === 'b') && startSquares[color].includes(m.from)) s.developed++;
      if (['d4', 'd5', 'e4', 'e5'].includes(m.to)) s.center++;
      if (m.piece === 'q' && no <= 5) s.earlyQueen++;
      if (movedOnce[color].has(m.from) && m.piece !== 'p' && !m.captured && !after.isCheck()) s.repeated++;
      movedOnce[color].add(m.to);
    }
    if (delivered) { s.mate = true; note(true, 'Skakmat! Penyelesaian yang tuntas.', 100); }
    else if (tag === 'brilliant') note(true, 'Langkah brilian: pengorbanan ' + NAME[m.piece] + ' yang tepat.', 95);
    else if (loss <= 70 && isFork(after, m.to, color)) { s.forks++; note(true, 'Taktik garpu: ' + NAME[m.piece] + ' menyerang dua sasaran sekaligus.', 85); }
    else if (playedBest && m.captured && before < now + 30 && VALUE[m.captured] >= 300) note(true, 'Menangkap ' + NAME[m.captured] + ' dengan perhitungan tepat.', 55);
    else if (playedBest && no > 6 && Math.abs(before) < 600) note(true, 'Menemukan langkah terbaik di posisi penting.', 30);

    if (tag === 'blunder' || tag === 'mistake') {
      let why = tag === 'blunder' ? 'Blunder: posisi melemah drastis.' : 'Kesalahan: ada langkah yang jauh lebih kuat.';
      const best = evals[i].best;
      if (-evals[i + 1].cp < -MATE + 500) why = 'Membuka jalan bagi lawan untuk skakmat.';
      else if (reply && reply.slice(2, 4) === m.to) { s.hanging++; why = NAME[m.piece][0].toUpperCase() + NAME[m.piece].slice(1) + ' ditinggalkan di petak yang bisa dimakan lawan.'; }
      else if (best && new Chess(fens[i]).get(best.slice(2, 4))) { s.missed++; why = 'Melewatkan peluang menangkap bidak di ' + best.slice(2, 4) + '.'; }
      if (before > MATE - 500) { s.missed++; why = 'Melewatkan peluang skakmat.'; }
      if (best) why += ' Saran: ' + best.slice(0, 2) + '→' + best.slice(2, 4) + '.';
      note(false, why, tag === 'blunder' ? 90 : 60);
    }
    rows.push({ ply: i + 1, side: color, move: m.san, tag });
  }

  const winner = game.result === 'white' ? 'w' : game.result === 'black' ? 'b' : null;
  const report = color => summarise(sides[color], color, winner, game);
  const white = report('w'), black = report('b');
  return { status: 'ready', engine, result: game.result, mode: game.mode || 'ranked', white, black, comparison: compare(white, black), moves: rows };
}

function summarise(s, color, winner, game) {
  const n = s.moves;
  const accuracy = n ? Math.round(avg(s.acc)) : null;
  const pct = v => v == null ? null : Math.round(clamp(v, 0, 100));
  const scores = {
    pembukaan: n ? pct(0.55 * avg(s.openingAcc) + s.developed * 8 + s.center * 4 + (s.castles ? 12 : 0) + 5 - s.earlyQueen * 8 - s.repeated * 4) : null,
    taktik: n ? pct(50 + s.brilliant * 20 + s.forks * 14 + (s.mate ? 25 : 0) + s.captures * 2 + s.checks * 2 - s.missed * 12 - s.hanging * 12 - s.blunders * 6) : null,
    kecerdasan: n ? pct(0.6 * accuracy + 40 * ((s.best + s.brilliant + s.excellent) / n) + s.center * 2) : null,
    raja: n ? pct(65 + (s.castles ? 25 : n > 14 ? -15 : 0) - s.inCheck * 5 - (winner && winner !== color && game.reason === 'checkmate' ? 30 : 0)) : null,
    endgame: s.endAcc.length >= 3 ? pct(avg(s.endAcc)) : null
  };
  const strengths = [], weaknesses = [];
  if (s.brilliant) strengths.push('Berani dan tepat berkorban (' + s.brilliant + ' langkah brilian).');
  if (s.mate) strengths.push('Mampu menuntaskan serangan sampai skakmat.');
  if (s.forks) strengths.push('Jeli melihat taktik garpu (' + s.forks + 'x).');
  if (accuracy >= 80) strengths.push('Langkah konsisten dan akurat.');
  if (s.castles) strengths.push('Menjaga keamanan raja dengan rokade.');
  if (s.developed >= 3) strengths.push('Cepat mengembangkan perwira di pembukaan.');
  if (s.center >= 2) strengths.push('Aktif menguasai petak pusat.');
  if (n && !s.blunders && n >= 8) strengths.push('Tidak melakukan blunder.');
  if (s.promotions) strengths.push('Berhasil mempromosikan pion.');
  if (s.blunders) weaknesses.push(s.blunders + ' blunder yang mengubah jalannya permainan.');
  if (s.hanging) weaknesses.push('Ada bidak yang ditinggalkan tanpa perlindungan (' + s.hanging + 'x).');
  if (s.missed) weaknesses.push('Melewatkan peluang taktik (' + s.missed + 'x).');
  if (s.mistakes >= 2) weaknesses.push('Beberapa keputusan kurang tepat (' + s.mistakes + ' kesalahan).');
  if (!s.castles && n > 10) weaknesses.push('Raja tidak diamankan dengan rokade.');
  if (s.developed < 2 && n >= 8) weaknesses.push('Perwira lambat dikembangkan.');
  if (!s.center && n >= 6) weaknesses.push('Pusat papan kurang diperebutkan.');
  if (s.earlyQueen) weaknesses.push('Ratu keluar terlalu cepat.');
  if (s.repeated >= 2) weaknesses.push('Bidak yang sama digerakkan berulang di pembukaan.');
  if (!strengths.length) strengths.push(n < 6 ? 'Langkah masih terlalu sedikit untuk dinilai.' : 'Tetap bertahan dan menyelesaikan permainan.');
  if (!weaknesses.length) weaknesses.push(n < 6 ? 'Langkah masih terlalu sedikit untuk dinilai.' : 'Tidak ada kelemahan menonjol di partai ini.');

  const style = n < 6 ? 'Data masih sedikit'
    : (s.captures + s.checks) / n >= 0.42 ? 'Penyerang taktis'
    : s.castles && s.blunders <= 1 ? 'Posisional dan aman'
    : s.blunders >= 3 ? 'Spontan, perlu lebih teliti'
    : 'Seimbang dan hati-hati';
  const highlights = s.highlights.sort((a, b) => b.weight - a.weight);
  const pick = [...highlights.filter(h => h.good).slice(0, 4), ...highlights.filter(h => !h.good).slice(0, 4)]
    .sort((a, b) => a.no - b.no).map(({ weight, ...h }) => h);
  const out = {
    moves: n, accuracy, scores, style, strengths, weaknesses, highlights: pick,
    averageLoss: n ? Math.round(avg(s.losses)) : null
  };
  for (const k of ['brilliant', 'best', 'excellent', 'good', 'inaccuracies', 'mistakes', 'blunders', 'captures', 'checks', 'castles', 'forks']) out[k] = s[k];
  out.exp = expFor(s, accuracy, winner && winner !== color);
  return out;
}

// EXP dihitung dari kualitas langkah, prinsip bermain, dan taktik. Kalah: dipotong 60%.
function expFor(s, accuracy, lost) {
  const n = s.moves;
  if (!n) return { base: 0, gained: 0, penalty: 0, parts: [] };
  const parts = [];
  const add = (label, value) => { value = Math.round(value); if (value) parts.push({ label, value }); };
  add('Partisipasi', Math.min(60, n * 2));
  add('Kualitas keputusan', clamp(s.brilliant * 15 + s.best * 5 + s.excellent * 3 + s.good * 2 - s.mistakes * 2 - s.blunders * 4, -30, 150));
  add('Akurasi', (accuracy || 0) * 0.5);
  add('Prinsip pembukaan', s.developed * 4 + s.center * 3 - s.earlyQueen * 5 - s.repeated * 2);
  add('Keamanan raja', s.castles ? 15 : 0);
  add('Taktik', s.forks * 10 + Math.min(20, s.captures * 2) + Math.min(10, s.checks * 2) + s.promotions * 15);
  add('Skakmat', s.mate ? 40 : 0);
  // Partai yang sangat pendek hanya mendapat sebagian EXP (mencegah farming).
  const scale = Math.min(1, n / 15);
  const raw = Math.max(5, parts.reduce((a, p) => a + p.value, 0));
  const base = Math.max(1, Math.round(raw * scale));
  if (scale < 1) add('Partai singkat', base - raw);
  const gained = lost ? Math.round(base * 0.4) : base;
  return { base, gained, penalty: base - gained, parts };
}

function compare(w, b) {
  const labels = { accuracy: 'Akurasi', pembukaan: 'Pembukaan', taktik: 'Taktik', kecerdasan: 'Kecerdasan', raja: 'Keamanan raja', endgame: 'Permainan akhir' };
  const rows = Object.entries(labels).map(([key, label]) => {
    const a = key === 'accuracy' ? w.accuracy : w.scores[key];
    const z = key === 'accuracy' ? b.accuracy : b.scores[key];
    return { label, white: a, black: z, better: a == null || z == null || Math.abs(a - z) < 4 ? null : a > z ? 'white' : 'black' };
  }).filter(r => r.white != null || r.black != null);
  const wins = side => rows.filter(r => r.better === side).map(r => r.label.toLowerCase());
  const a = wins('white'), z = wins('black');
  let summary;
  if (w.moves < 6 || b.moves < 6) summary = 'Partai terlalu singkat untuk membandingkan kedua pemain secara adil.';
  else {
    summary = (a.length ? 'Putih unggul di ' + a.join(', ') + '. ' : 'Putih tidak unggul menonjol. ') +
      (z.length ? 'Hitam unggul di ' + z.join(', ') + '. ' : 'Hitam tidak unggul menonjol. ') +
      'PR utama Putih: ' + w.weaknesses[0] + ' PR utama Hitam: ' + b.weaknesses[0];
  }
  return { rows, summary };
}

// Penilaian dijalankan di worker agar server (jam catur, realtime) tidak tersendat.
function reviewInWorker(game, opts = {}) {
  const { moves, result, reason, mode } = game;
  return new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { chessReview: { game: { moves, result, reason, mode }, opts } } });
    const timer = setTimeout(() => { w.terminate(); reject(new Error('Penilaian melebihi batas waktu')); }, 180000);
    w.once('message', m => { clearTimeout(timer); resolve(m); });
    w.once('error', e => { clearTimeout(timer); reject(e); });
    w.once('exit', code => { clearTimeout(timer); if (code) reject(new Error('Worker berhenti: ' + code)); });
  });
}

if (!isMainThread && workerData && workerData.chessReview) {
  const { game, opts } = workerData.chessReview;
  reviewGame(game, opts).then(r => parentPort.postMessage(r));
}

module.exports = { reviewGame, reviewInWorker, levelInfo };
