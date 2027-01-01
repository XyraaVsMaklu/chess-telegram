
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Chess } = require('chess.js');
const { reviewInWorker, levelInfo } = require('./chess-review');
const createGuard = require('./chess-guard');

// ========================================
// CONFIGURATION
// ========================================

const ROOT = __dirname;
const DATA = path.join(process.env.CHESS_DATA_DIR || path.join(ROOT, 'database'), 'chess-arena.json');
let BOT_USERNAME = (process.env.CHESS_BOT_USERNAME || '').replace(/^@/, '');
const APP_NAME = process.env.CHESS_APP_NAME || '';
const ALLOW_DEV = process.env.CHESS_ALLOW_DEV === '1'; // hanya untuk tes lokal
const WEB = path.join(ROOT, 'chess-web');
const PORT = Number(process.env.CHESS_PORT || process.env.PORT || 8080);
const TOKEN = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '';

// Username diambil dari token, jadi ganti akun bot cukup ganti BOT_TOKEN.
if (TOKEN) {
  fetch(`https://api.telegram.org/bot${TOKEN}/getMe`, { signal: AbortSignal.timeout(15000) })
    .then(r => r.json())
    .then(r => {
      if (!r.ok) return console.error('[Chess Arena] BOT_TOKEN ditolak Telegram:', r.description);
      BOT_USERNAME = r.result.username;
      console.log('[Chess Arena] terhubung ke bot @' + BOT_USERNAME);
    })
    .catch(() => console.warn('[Chess Arena] getMe gagal, pakai CHESS_BOT_USERNAME.'));
}

const ALLOWED_ORIGINS = [
  'https://xyraavsmaklu.github.io',
  'https://web.telegram.org',
  'https://webk.telegram.org'
];

let db = { players: {}, games: {}, updates: [], settings: {} };

try {
  if (fs.existsSync(DATA)) {
    db = Object.assign(
      db,
      JSON.parse(fs.readFileSync(DATA, 'utf8'))
    );
    if (!Array.isArray(db.updates)) db.updates = [];
    if (!db.settings || typeof db.settings !== 'object') db.settings = {};
  }
} catch (e) {
  console.error('Database load error:', e.message);
}

// Lobi yang menunggu tidak dibawa melewati restart (host sudah offline).
for (const [id, g] of Object.entries(db.games)) {
  if (g.status === 'waiting') delete db.games[id];
}

// Restore active chess games after server restart.
for (const g of Object.values(db.games)) {
  if (g.status === 'playing' || g.status === 'finished') {
    try {
      g.chess = new Chess();

      for (const m of (g.moves || [])) {
        g.chess.move({ from: m.from, to: m.to, promotion: m.promotion || 'q' });
      }
      if (g.status === 'playing' && g.clock) g.clock.updatedAt = Date.now();
    } catch (e) {
      console.error('Game restore error:', g.id, e.message);
      g.status = 'corrupt';
    }
  }
}

const guard = createGuard({
  db, save: () => save(), finish: (g, r) => finish(g, r), clients: { [Symbol.iterator]: () => clients[Symbol.iterator](), delete: c => clients.delete(c) },
  broadcastLobby: () => broadcastLobby(), sendGroup: (m, b) => sendGroup(m, b),
  escapeHtml: v => telegramHtml(v), formatWib: ms => formatWib(ms)
});

// ========================================
// CORS
// ========================================

function cors(req, res) {
  const origin = req.headers.origin;

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }

  res.setHeader('Vary', 'Origin');
  res.setHeader(
    'Access-Control-Allow-Methods',
    'GET, POST, OPTIONS'
  );
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type'
  );
  res.setHeader('Access-Control-Max-Age', '86400');
}

// ========================================
// DATABASE
// ========================================

function save() {
  fs.mkdirSync(path.dirname(DATA), { recursive: true });
  const tmp = DATA + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, (k, v) => (k === 'chess' ? undefined : v)));
  fs.renameSync(tmp, DATA);
}

// ========================================
// RESPONSE
// ========================================

function send(res, code, obj) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });

  res.end(JSON.stringify(obj));
}

function read(req) {
  return new Promise((resolve, reject) => {
    let s = '';

    req.on('data', chunk => {
      s += chunk;

      if (s.length > 1e6) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });

    req.on('end', () => {
      try {
        resolve(JSON.parse(s || '{}'));
      } catch (e) {
        reject(e);
      }
    });

    req.on('error', reject);
  });
}

// ========================================
// TELEGRAM AUTHENTICATION
// ========================================

function verify(initData) {
  if (ALLOW_DEV && typeof initData === 'string' && initData.startsWith('dev:')) {
    const [, id, name] = initData.split(':');
    return id ? { id, first_name: name || 'Dev' + id } : null;
  }

  if (!TOKEN || !initData) return null;

  try {
    const p = new URLSearchParams(initData);
    const hash = p.get('hash');

    if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) {
      return null;
    }

    p.delete('hash');

    const check = [...p.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');

    const secret = crypto
      .createHmac('sha256', 'WebAppData')
      .update(TOKEN)
      .digest();

    const calc = crypto
      .createHmac('sha256', secret)
      .update(check)
      .digest('hex');

    const a = Buffer.from(calc, 'hex');
    const b = Buffer.from(hash, 'hex');

    if (a.length !== b.length) return null;
    if (!crypto.timingSafeEqual(a, b)) return null;

    const authDate = Number(p.get('auth_date') || 0);
    const now = Math.floor(Date.now() / 1000);

    if (!authDate || authDate > now + 60 || now - authDate > Number(process.env.CHESS_AUTH_MAX_AGE || 604800)) {
      return null;
    }

    const user = JSON.parse(p.get('user') || '{}');

    if (!user.id) return null;

    return user;
  } catch (e) {
    return null;
  }
}

// ========================================
// PLAYER
// ========================================

function player(u) {
  const id = String(u.id);

  const name = u.username
    ? `@${u.username}`
    : ([u.first_name, u.last_name].filter(Boolean).join(' ') || 'Player');

  if (!db.players[id]) {
    db.players[id] = {
      id, name, gameName: name, telegramUsername: u.username || '',
      bio: '', joinedAt: Date.now(), rating: 100,
      wins: 0, losses: 0, draws: 0, games: 0, history: []
    };
  } else {
    const p = db.players[id];
    p.name = p.gameName || name;
    p.telegramUsername = u.username || p.telegramUsername || '';
    p.joinedAt = p.joinedAt || Date.now();
    p.history = Array.isArray(p.history) ? p.history : [];
  }
  guard.bindAdmin(id, u.username);
  if (u.photo_url) db.players[id].photo = u.photo_url;
  return db.players[id];
}

// ========================================
// GAME DATA
// ========================================

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function genId() {
  for (;;) {
    let id = '';
    for (let i = 0; i < 6; i++) id += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!db.games[id]) return id;
  }
}

// Level khusus developer: tanpa batas. EXP tetap dihitung seperti biasa.
function levelFor(p) {
  const li = levelInfo(p.exp);
  if (!guard.isAdmin(p.id)) return li;
  return Object.assign(li, { level: '∞', title: 'Level Ratu Iblis Dev' });
}

function pinfo(id) {
  const p = db.players[id];
  return p
    ? { id: p.id, name: p.gameName || p.name, rating: p.rating, photo: p.photo || null, level: levelFor(p).level }
    : { id: String(id), name: 'Player', rating: 1000, photo: null, level: 1 };
}

const modeOf = g => (g && g.mode === 'classic' ? 'classic' : 'ranked');
const validMode = v => (v === 'classic' ? 'classic' : 'ranked');
// Data profil yang dikirim ke pemiliknya, lengkap dengan level.
const withLevel = p => Object.assign({}, p, { levelInfo: levelFor(p), isAdmin: guard.isAdmin(p.id) });

function cleanGame(g) {
  const moves = g.moves || [];
  const last = moves[moves.length - 1];

  return {
    id: g.id,
    fen: g.chess ? g.chess.fen() : START_FEN,
    turn: g.chess ? g.chess.turn() : 'w',
    status: g.status,
    mode: modeOf(g),
    public: !!g.public,
    white: g.white,
    black: g.black,
    players: {
      w: g.white ? pinfo(g.white) : null,
      b: g.black ? pinfo(g.black) : null
    },
    moves,
    check: g.chess ? g.chess.isCheck() : false,
    lastMove: last ? { from: last.from, to: last.to } : null,
    result: g.result,
    reason: g.reason || null,
    createdAt: g.createdAt,
    timeControl: g.timeControl || null,
    timeProposal: g.timeProposal || null,
    drawOffer: g.drawOffer || null,
    comments: Array.isArray(g.comments) ? g.comments.slice(-100) : [],
    clock: g.clock ? {
      white: Math.max(0, g.clock.white - (g.status === 'playing' && g.clock.active === 'w' ? Date.now() - g.clock.updatedAt : 0)),
      black: Math.max(0, g.clock.black - (g.status === 'playing' && g.clock.active === 'b' ? Date.now() - g.clock.updatedAt : 0)),
      active: g.clock.active,
      updatedAt: Date.now()
    } : null
  };
}

// ========================================
// REALTIME (Server-Sent Events) + PRESENCE
// ========================================

const clients = new Set();

function sse(c, event, data) {
  try {
    c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch (e) {}
}

function isOnline(uid) {
  for (const c of clients) if (c.uid === uid) return true;
  return false;
}

function roomView(g) {
  const viewers = [...clients].filter(c => c.viewingGame === g.id && c.uid !== g.white && c.uid !== g.black)
    .map(c => pinfo(c.uid)).filter((p, i, a) => a.findIndex(x => x.id === p.id) === i);
  return { game: cleanGame(g), viewers, viewerCount: viewers.length };
}

function pushRoom(g) {
  const data = roomView(g);
  for (const c of clients) {
    if (c.viewingGame === g.id || c.uid === g.white || c.uid === g.black) sse(c, 'room', data);
  }
}

function pushGame(g) {
  const view = cleanGame(g);
  for (const c of clients) {
    if (c.uid === g.white || c.uid === g.black || c.viewingGame === g.id) sse(c, 'game', view);
  }
  pushRoom(g);
}

function lobbyData() {
  const seen = new Set();
  const onlinePlayers = [];

  for (const c of clients) {
    if (seen.has(c.uid)) continue;
    seen.add(c.uid);
    if (onlinePlayers.length < 40) onlinePlayers.push(pinfo(c.uid));
  }

  const games = Object.values(db.games);

  return {
    lobbies: games
      .filter(g => g.status === 'waiting' && g.public)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(g => ({ id: g.id, host: pinfo(g.white), mode: modeOf(g), timeControl: Number(g.timeControl) || 5, createdAt: g.createdAt })),
    liveGames: games.filter(g => g.status === 'playing' && g.public).map(g => ({
      id: g.id, white: pinfo(g.white), black: pinfo(g.black), mode: modeOf(g),
      timeControl: Number(g.agreedTime || g.timeControl) || 5,
      turn: g.chess ? g.chess.turn() : 'w',
      viewerCount: roomView(g).viewerCount,
      startedAt: g.startedAt || g.createdAt
    })),
    online: seen.size,
    onlinePlayers,
    playing: games.filter(g => g.status === 'playing').length
  };
}

let lobbyTimer = null;

function broadcastLobby() {
  if (lobbyTimer) return;

  lobbyTimer = setTimeout(() => {
    lobbyTimer = null;
    const data = lobbyData();
    for (const c of clients) sse(c, 'lobby', data);
  }, 250);
}

function activeGame(uid) {
  const list = Object.values(db.games).filter(g =>
    (g.status === 'playing' || g.status === 'waiting' || g.status === 'negotiating') &&
    (g.white === uid || g.black === uid)
  );

  return list.find(g => g.status === 'playing') || list[0] || null;
}

function dropOwnLobbies(uid) {
  for (const [id, g] of Object.entries(db.games)) {
    if (g.status === 'waiting' && g.white === uid) delete db.games[id];
  }
}

function startGame(g, blackId) {
  g.black = blackId;
  g.status = 'playing';
  g.chess = new Chess();
  g.startedAt = Date.now();
  g.turnStartedAt = g.startedAt;
  g.agreedTime = Number(g.timeControl) || 5;
  const total = g.agreedTime * 60 * 1000;
  g.clock = { white: total, black: total, active: 'w', updatedAt: g.startedAt };
  g.timeProposal = null;
}

function validMinutes(value) {
  const n = Number(value);
  return [5, 10, 15, 30].includes(n) ? n : null;
}

function tickClock(g, now = Date.now()) {
  if (!g || g.status !== 'playing' || !g.clock) return false;
  const elapsed = Math.max(0, now - (g.clock.updatedAt || now));
  const key = g.clock.active === 'w' ? 'white' : 'black';
  g.clock[key] = Math.max(0, Number(g.clock[key] || 0) - elapsed);
  g.clock.updatedAt = now;
  if (g.clock[key] > 0) return false;
  const flagged = g.clock.active;
  const winner = flagged === 'w' ? 'black' : 'white';
  const winnerColor = winner === 'white' ? 'w' : 'b';
  const canMate = !g.chess || !g.chess.isInsufficientMaterial();
  finish(g, canMate
    ? { result: winner, reason: 'timeout' }
    : { result: 'draw', reason: 'timeout_draw' });
  return true;
}

function rankedPlayers() {
  return Object.values(db.players).sort((a, b) =>
    (Number(b.rating) || 0) - (Number(a.rating) || 0) ||
    (Number(b.wins) || 0) - (Number(a.wins) || 0) ||
    String(a.name || '').localeCompare(String(b.name || ''))
  );
}

function rankOf(id) {
  const index = rankedPlayers().findIndex(p => String(p.id) === String(id));
  return index < 0 ? null : index + 1;
}

function titleForRank(rank) {
  if (rank === 1) return 'THE KING CHESS';
  if (rank === 2) return 'THE ROYAL KNIGHT';
  if (rank === 3) return 'CHESS PRODIGY';
  return '';
}

function telegramHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
}

// ID emoji premium untuk notifikasi grup. "VS" tidak punya ID bawaan di proyek ini:
// isi env CHESS_VS_EMOJI_ID dengan custom_emoji_id emoji premium VS milikmu.
// Jika kosong, notifikasi memakai emoji biasa 🆚 sebagai cadangan.
const NOTIF_EMOJI = {
  notif: process.env.CHESS_NOTIF_EMOJI_ID || '5323276453431775004',
  detail: process.env.CHESS_DETAIL_EMOJI_ID || '5204205747939856389',
  vs: process.env.CHESS_VS_EMOJI_ID || ''
};
const GROUP_CHAT_ID = process.env.CHESS_GROUP_CHAT_ID || '-1003910716466';

function formatWib(ms) {
  const d = new Date(Number(ms) + 7 * 3600 * 1000);
  const z = n => String(n).padStart(2, '0');
  return `${z(d.getUTCDate())}/${z(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${z(d.getUTCHours())}:${z(d.getUTCMinutes())}:${z(d.getUTCSeconds())} WIB`;
}

function buildGroupNotice(update) {
  const tg = (id, fallback) => id ? `<tg-emoji emoji-id="${id}">${fallback}</tg-emoji>` : fallback;
  const h = telegramHtml;
  const n = update.players;
  const head = tg(NOTIF_EMOJI.notif, '♟️');
  const det = tg(NOTIF_EMOJI.detail, '📊');
  const vs = tg(NOTIF_EMOJI.vs || (db.settings && db.settings.vsEmoji) || '', '🆚');
  const agreed = update.agreedTime ? `${update.agreedTime} MENIT` : 'TIDAK DITETAPKAN';
  const colorOf = id => String(id) === String(n.white.id) ? 'WHITE' : 'BLACK';
  const lines = [
    `<b>BIDAK WHITE :</b> ${h(n.white.name)}`,
    `<b>BIDAK BLACK :</b> ${h(n.black.name)}`,
    `<b>AGREED TIME :</b> ${h(agreed)}`,
    `<b>END GAME TIME :</b> ${h(formatWib(update.finishedAt))}`
  ];
  if (update.draw) {
    lines.push(`<b>HASIL :</b> SERI`);
    lines.push(`<b>POINT WHITE :</b> +${n.white.delta} point`);
    lines.push(`<b>POINT BLACK :</b> +${n.black.delta} point`);
  } else {
    lines.push(`<b>WINNER :</b> ${h(n.winner.name)} (${colorOf(n.winner.id)})`);
    lines.push(`<b>LOSER :</b> ${h(n.loser.name)} (${colorOf(n.loser.id)})`);
    lines.push(`<b>POINT WINNER :</b> +${n.winner.delta} point`);
    lines.push(`<b>POINT LOSER :</b> -${n.loser.delta} point`);
  }
  return [
    `<blockquote><b>${head} NOTIFICATION CHESS ${head}</b></blockquote>`,
    `<blockquote><b>pertandingan telah selesai ${h(n.white.name)} ${vs} ${h(n.black.name)}</b></blockquote>`,
    `<blockquote><b>${det} DETAIL PERMAINAN ${det}</b>\n${lines.join('\n')}</blockquote>`
  ].join('\n');
}

// Kirim pesan grup satu per satu; bila Telegram membalas 429, tunggu lalu coba lagi.
let tgQueue = Promise.resolve();

function sendGroup(method, buildBody) {
  const job = tgQueue.then(async () => {
    if (!TOKEN) throw new Error('BOT_TOKEN tidak tersedia');
    for (let attempt = 1; ; attempt++) {
      const body = buildBody();
      const response = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
        method: 'POST', body, signal: AbortSignal.timeout(20000),
        headers: typeof body === 'string' ? { 'content-type': 'application/json' } : undefined
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok && result.ok) return;
      const wait = Number(result.parameters && result.parameters.retry_after) || 0;
      if (response.status !== 429 || !wait || wait > 120 || attempt >= 4) {
        throw new Error(result.description || `Telegram HTTP ${response.status}`);
      }
      await new Promise(resolve => setTimeout(resolve, (wait + 1) * 1000));
    }
  });
  tgQueue = job.catch(() => {});
  return job;
}

const sendGroupMessage = payload => sendGroup('sendMessage', () => JSON.stringify(payload));

async function sendChessGroupUpdate(update) {
  if (!TOKEN) {
    console.warn('[Chess Arena] BOT_TOKEN tidak tersedia; notifikasi grup dilewati.');
    return;
  }
  const botName = BOT_USERNAME || 'xyraatzyyproool_agent';
  const dashUrl = `https://t.me/${botName}${APP_NAME ? '/' + APP_NAME : ''}?startapp=leaderboard`;
  const fancy = { inline_keyboard: [
    [{ text: 'LIHAT DASHBOARD TERBARU', url: dashUrl, style: 'success', icon_custom_emoji_id: '5848075728486143781' }],
    [{ text: 'LEADERBOARD TERBARU', callback_data: 'chess_top_group', style: 'primary', icon_custom_emoji_id: '5848075728486143781' }]
  ] };
  const plain = { inline_keyboard: [
    [{ text: '🏆 LIHAT DASHBOARD TERBARU', url: dashUrl }],
    [{ text: '📊 LEADERBOARD TERBARU', callback_data: 'chess_top_group' }]
  ] };
  const text = buildGroupNotice(update);
  const post = reply_markup => sendGroupMessage({ chat_id: GROUP_CHAT_ID, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup });
  try { await post(fancy); }
  catch (e) {
    // Jika Telegram menolak gaya/ikon tombol, kirim ulang dengan tombol sederhana.
    if (/button|style|icon|emoji/i.test(e.message)) await post(plain); else throw e;
  }
}


async function sendChessGameStarted(g) {
  if (!TOKEN) {
    console.warn('[Chess Arena] BOT_TOKEN tidak tersedia; notifikasi pertandingan dimulai dilewati.');
    return;
  }
  const white = db.players[g.white] || { name: 'Pemain Putih' };
  const black = db.players[g.black] || { name: 'Pemain Hitam' };
  const botName = BOT_USERNAME || 'xyraatzyyproool_agent';
  const watchUrl = `https://t.me/${botName}${APP_NAME ? '/' + APP_NAME : ''}?startapp=w_${encodeURIComponent(g.id)}`;
  const tg = (id, fallback) => id ? `<tg-emoji emoji-id="${id}">${fallback}</tg-emoji>` : fallback;
  const head = tg(NOTIF_EMOJI.notif, '♟️');
  const vs = tg(NOTIF_EMOJI.vs || (db.settings && db.settings.vsEmoji) || '', '🆚');
  const detail = tg(NOTIF_EMOJI.detail, '📊');
  const text = [
    `<blockquote><b>${head} NOTIFICATION CHESS ${head}</b></blockquote>`,
    `<blockquote><b>pertandingan dimulai ${telegramHtml(white.name)} ${vs} ${telegramHtml(black.name)}</b></blockquote>`,
    `<blockquote><b>${detail} DETAIL PERTANDINGAN ${detail}</b>\n<b>BIDAK WHITE :</b> ${telegramHtml(white.name)}\n<b>BIDAK BLACK :</b> ${telegramHtml(black.name)}\n<b>AGREED TIME :</b> ${telegramHtml((g.agreedTime || g.timeControl || 5) + ' MENIT')}\n<b>MODE :</b> ${modeOf(g) === 'classic' ? 'CLASIC GAME (TANPA POIN)' : 'POINT GAME'}\n<b>STATUS :</b> LIVE · SEDANG BERLANGSUNG</blockquote>`,
    '<blockquote>Saksikan pertandingan secara langsung melalui bangku penonton Chess Arena Mini App.</blockquote>'
  ].join('\n');
  const fancy = { inline_keyboard: [
    [{ text: 'TONTON', url: watchUrl, style: 'success', icon_custom_emoji_id: '5206308821626012868' }]
  ] };
  const plain = { inline_keyboard: [[{ text: '👁 TONTON', url: watchUrl }]] };
  const post = reply_markup => sendGroupMessage({ chat_id: GROUP_CHAT_ID, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup });
  try { await post(fancy); }
  catch (e) {
    if (/button|style|icon|emoji/i.test(e.message)) await post(plain); else throw e;
  }
}

function finish(g, forced) {
  if (g.status !== 'playing') return;

  if (forced) {
    g.result = forced.result;
    g.reason = forced.reason;
  } else {
    if (!g.chess || !g.chess.isGameOver()) return;

    g.result = g.chess.isCheckmate()
      ? (g.chess.turn() === 'w' ? 'black' : 'white')
      : 'draw';

    g.reason = g.chess.isCheckmate()
      ? 'checkmate'
      : (g.chess.isStalemate() ? 'stalemate' : 'draw');
  }

  g.status = 'finished';
  g.finishedAt = Date.now();

  const w = db.players[g.white];
  const b = db.players[g.black];
  const beforeRanks = { white: rankOf(g.white), black: rankOf(g.black) };
  const beforeRatings = { white: w ? Number(w.rating) || 1000 : 1000, black: b ? Number(b.rating) || 1000 : 1000 };

  if (w && b && g.result !== 'aborted' && modeOf(g) === 'classic') {
    // Latihan: tidak mengubah poin, statistik, maupun leaderboard. Hanya riwayat + EXP.
    const record = (me, opponent, color) => {
      me.history = Array.isArray(me.history) ? me.history : [];
      me.history.unshift({ gameId: g.id, at: g.finishedAt, mode: 'classic', opponentId: String(opponent.id),
        opponentName: opponent.gameName || opponent.name || 'Pemain',
        result: g.result === 'draw' ? 'draw' : (g.result === color ? 'win' : 'loss'), delta: 0 });
      me.history = me.history.slice(0, 100);
    };
    record(w, b, 'white');
    record(b, w, 'black');
  } else if (w && b && g.result !== 'aborted') {
    w.games++;
    b.games++;
    const historyRecord = (p, opponent, won, delta, beforeRank, afterRank) => ({
      gameId: g.id, at: g.finishedAt, opponentId: String(opponent.id),
      opponentName: opponent.gameName || opponent.name || 'Pemain',
      result: won === null ? 'draw' : (won ? 'win' : 'loss'),
      delta, beforeRank, afterRank
    });

    if (g.result === 'draw') {
      w.draws++;
      b.draws++;
      w.rating += 5;
      b.rating += 5;
      const drawRanks = { white: rankOf(g.white), black: rankOf(g.black) };
      w.history.unshift(historyRecord(w, b, null, 5, beforeRanks.white, drawRanks.white));
      b.history.unshift(historyRecord(b, w, null, 5, beforeRanks.black, drawRanks.black));
      w.history = w.history.slice(0, 100); b.history = b.history.slice(0, 100);
      save();
      sendChessGroupUpdate({
        draw: true, gameId: g.id, finishedAt: g.finishedAt, agreedTime: g.agreedTime || null,
        players: {
          white: { name: w.name, id: w.id, delta: 5 },
          black: { name: b.name, id: b.id, delta: 5 }
        }
      }).catch(err => console.error('[Chess Arena] notifikasi grup gagal:', err.message));
    } else {
      const winner = g.result === 'white' ? w : b;
      const loser = g.result === 'white' ? b : w;
      winner.wins++;
      loser.losses++;
      winner.rating += 16;
      loser.rating = Math.max(100, loser.rating - 16);

      const winnerId = String(winner.id);
      const loserId = String(loser.id);
      const afterRanks = { white: rankOf(g.white), black: rankOf(g.black) };
      const winnerIsWhite = g.result === 'white';
      const update = {
        id: `${g.id}-${g.finishedAt}`,
        gameId: g.id,
        finishedAt: g.finishedAt,
        agreedTime: g.agreedTime || null,
        players: {
          white: { name:w.name, id:w.id },
          black: { name:b.name, id:b.id },
          winner: { name:winner.name, id:winner.id, beforeRating:beforeRatings[winnerIsWhite?'white':'black'], afterRating:winner.rating, delta:winner.rating-beforeRatings[winnerIsWhite?'white':'black'] },
          loser: { name:loser.name, id:loser.id, beforeRating:beforeRatings[winnerIsWhite?'black':'white'], afterRating:loser.rating, delta:beforeRatings[winnerIsWhite?'black':'white']-loser.rating }
        }
      };
      update.players.winner.beforeRank = beforeRanks[winnerIsWhite?'white':'black'];
      update.players.winner.afterRank = afterRanks[winnerIsWhite?'white':'black'];
      update.players.loser.beforeRank = beforeRanks[winnerIsWhite?'black':'white'];
      update.players.loser.afterRank = afterRanks[winnerIsWhite?'black':'white'];
      winner.history = Array.isArray(winner.history) ? winner.history : [];
      loser.history = Array.isArray(loser.history) ? loser.history : [];
      winner.history.unshift(historyRecord(winner, loser, true, winner.rating - beforeRatings[winnerIsWhite?'white':'black'], beforeRanks[winnerIsWhite?'white':'black'], afterRanks[winnerIsWhite?'white':'black']));
      loser.history.unshift(historyRecord(loser, winner, false, loser.rating - beforeRatings[winnerIsWhite?'black':'white'], beforeRanks[winnerIsWhite?'black':'white'], afterRanks[winnerIsWhite?'black':'white']));
      winner.history = winner.history.slice(0, 100); loser.history = loser.history.slice(0, 100);
      db.updates.unshift(update);
      db.updates = db.updates.slice(0, 50);
      g.leaderboardUpdateId = update.id;
      save();
      sendChessGroupUpdate(update).catch(err => console.error('[Chess Arena] notifikasi grup gagal:', err.message));
    }
  }

  if (w && b && g.result !== 'aborted') g.review = { status: 'processing' };

  save();
  pushGame(g);
  broadcastLobby();
  if (g.review) queueReview(g);
  setImmediate(() => guard.onFinished(g));
}

// ========================================
// PENILAIAN & EXP (antrean satu per satu)
// ========================================

let reviewChain = Promise.resolve();

function queueReview(g) {
  reviewChain = reviewChain.then(() => runReview(g)).catch(e => console.error('[Chess Arena] penilaian gagal:', g.id, e.message));
}

async function runReview(g) {
  let review;
  try { review = await reviewInWorker({ moves: g.moves, result: g.result, reason: g.reason, mode: modeOf(g) }); }
  catch (e) { g.review = { status: 'failed' }; save(); throw e; }
  // EXP hanya diberikan sekali, dan hanya dari mode Latihan.
  if (modeOf(g) === 'classic') {
    for (const [side, uid] of [['white', g.white], ['black', g.black]]) {
      const p = db.players[uid];
      if (!p) continue;
      const before = levelFor(p);
      p.exp = before.total + review[side].exp.gained;
      const after = levelFor(p);
      review[side].progress = { before, after };
      const h = (p.history || []).find(x => x.gameId === g.id);
      if (h) h.exp = review[side].exp.gained;
      p.unseenReview = g.id;
    }
  }
  g.review = review;
  guard.onReview(g, review);
  save();
  for (const c of clients) if (c.uid === g.white || c.uid === g.black) sse(c, 'review', { gameId: g.id });
  broadcastLobby();
}

// ========================================
// HTTP SERVER
// ========================================

const server = http.createServer(async (req, res) => {
  cors(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const u = new URL(req.url, 'http://localhost');

  // Health check
  if (u.pathname === '/health') {
    return send(res, 200, { ok: true });
  }

  // ======================================
  // API ROUTES
  // ======================================

  if (u.pathname.startsWith('/api/')) {
    let user = null;

    // Atur emoji premium VS dari bot (diamankan dengan hash BOT_TOKEN, bukan token mentah).
    if (u.pathname === '/api/admin/vs-emoji' && req.method === 'POST') {
      try {
        const body = await read(req);
        const expected = crypto.createHash('sha256').update('vs-emoji:' + TOKEN).digest('hex');
        const given = String(body.key || '');
        const ok = TOKEN && given.length === expected.length &&
          crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
        if (!ok) return send(res, 403, { error: 'Forbidden' });
        const id = String(body.id || '');
        if (!/^\d{10,25}$/.test(id)) return send(res, 400, { error: 'ID emoji tidak valid.' });
        db.settings = db.settings || {};
        db.settings.vsEmoji = id;
        save();
        return send(res, 200, { ok: true, id });
      } catch (e) { return send(res, 400, { error: 'Invalid request' }); }
    }

    // CONFIG (publik: hanya nama bot dan app, untuk tautan bagikan)
    if (u.pathname === '/api/config' && req.method === 'GET') {
      return send(res, 200, {
        botUsername: BOT_USERNAME,
        appName: APP_NAME
      });
    }

    if (u.pathname !== '/api/leaderboard') {
      try {
        const body = req.method === 'POST' ? await read(req) : {};

        user = verify(
          body.initData || u.searchParams.get('initData')
        );

        if (!user) {
          return send(res, 401, {
            error: 'Telegram WebApp authentication required'
          });
        }

        if (guard.isBanned(user.id) || (req.method === 'POST' && guard.onPost(user.id))) {
          return send(res, 403, { error: 'Akun kamu diblokir dari Chess Arena.' });
        }

        req.body = body;
      } catch (e) {
        return send(res, 400, {
          error: 'Invalid request'
        });
      }
    }

    // ADMIN
    if (u.pathname === '/api/admin/players' && req.method === 'GET') {
      if (!guard.isAdmin(user.id)) return send(res, 403, { error: 'Khusus admin.' });
      return send(res, 200, { players: guard.listPlayers() });
    }
    if (u.pathname === '/api/admin/action' && req.method === 'POST') {
      return send(res, ...guard.adminAction(user.id, req.body));
    }

    // LEADERBOARD
        if (require('./arena-plus')({ u, req, res, db, save, rankedPlayers, levelInfo })) return;
    if (u.pathname === '/api/leaderboard' && req.method === 'GET') {
      return send(res, 200, {
        players: rankedPlayers().slice(0, 50).map((p, index) => ({ id: String(p.id), name: p.gameName || p.name || 'Pemain', gameName: p.gameName || p.name || 'Pemain', gameUsername: p.gameUsername || '', rating: Number(p.rating) || 1000, wins: Number(p.wins) || 0, losses: Number(p.losses) || 0, draws: Number(p.draws) || 0, games: Number(p.games) || 0, photo: p.photo || null, rank: index + 1, title: titleForRank(index + 1), levelInfo: levelFor(p), customTitle: p.customTitle || '', isAdmin: guard.isAdmin(p.id) })),
        updates: db.updates.slice(0, 20)
      });
    }

    // PUBLIC PLAYER PROFILE. Private account IDs are never exposed in the response.
    const publicProfileMatch = u.pathname.match(/^\/api\/profiles\/([^/]+)$/);
    if (publicProfileMatch && req.method === 'GET') {
      const target = db.players[String(publicProfileMatch[1])];
      if (!target) return send(res, 404, { error: 'Profil pemain tidak ditemukan.' });
      const rank = rankOf(target.id);
      const history = (Array.isArray(target.history) ? target.history : [])
        .filter(item => Date.now() - Number(item.at || 0) <= 7 * 86400000)
        .sort((a, b) => Number(b.at) - Number(a.at)).slice(0, 50);
      return send(res, 200, {
        profile: {
          id: target.id, name: target.gameName || target.name || 'Pemain',
          gameUsername: target.gameUsername || '', telegramUsername: target.telegramUsername || '',
          bio: target.bio || '', photo: target.photo || null, coverPhoto: target.coverPhoto || '',
          joinedAt: target.joinedAt || null, rating: Number(target.rating) || 1000,
          rank, title: titleForRank(rank), wins: Number(target.wins) || 0, losses: Number(target.losses) || 0,
          draws: Number(target.draws) || 0, games: Number(target.games) || 0,
          levelInfo: levelFor(target), history,
          isAdmin: guard.isAdmin(target.id), customTitle: target.customTitle || ''
        }
      });
    }

    // Edit only the authenticated player's public game profile.
    if (u.pathname === '/api/profile' && req.method === 'POST') {
      const p = player(user);
      const gameName = String(req.body.gameName || '').trim().replace(/[<>]/g, '').slice(0, 28);
      const gameUsername = String(req.body.gameUsername || '').trim().replace(/^@/, '').toLowerCase();
      const bio = String(req.body.bio || '').trim().replace(/[<>]/g, '').slice(0, 180);
      const coverPhoto = String(req.body.coverPhoto || '').trim();
      if (coverPhoto && (!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(coverPhoto) || coverPhoto.length > 700000)) return send(res, 400, { error: 'Foto sampul harus JPG, PNG, atau WEBP dan maksimal sekitar 500 KB setelah kompresi.' });
      if (gameName.length < 2) return send(res, 400, { error: 'Nama game minimal 2 karakter.' });
      if (gameUsername && !/^[a-z0-9_]{3,20}$/.test(gameUsername)) return send(res, 400, { error: 'Username game harus 3–20 karakter: huruf, angka, atau underscore.' });
      const taken = Object.values(db.players).some(other => String(other.id) !== String(p.id) && gameUsername && String(other.gameUsername || '').toLowerCase() === gameUsername);
      if (taken) return send(res, 409, { error: 'Username game sudah digunakan pemain lain.' });
      p.gameName = gameName; p.name = gameName; p.gameUsername = gameUsername; p.bio = bio;
      if (Object.prototype.hasOwnProperty.call(req.body, 'coverPhoto')) p.coverPhoto = coverPhoto || '';
      p.telegramUsername = p.telegramUsername || user.username || '';
      p.joinedAt = p.joinedAt || Date.now();
      save(); broadcastLobby();
      return send(res, 200, { ok: true, player: withLevel(p) });
    }

    // CURRENT PLAYER
    if (u.pathname === '/api/me' && req.method === 'GET') {
      const me = player(user);
      save();

      const ag = activeGame(String(user.id));

      return send(res, 200, {
        player: withLevel(me),
        pendingReview: me.unseenReview || null,
        active: ag ? cleanGame(ag) : null
      });
    }

    // REALTIME STREAM
    if (u.pathname === '/api/stream' && req.method === 'GET') {
      player(user);

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no'
      });

      res.write('retry: 2000\n\n');

      const requestedWatch = u.searchParams.get('watch');
      const watchGame = requestedWatch && db.games[requestedWatch];
      const canWatch = watchGame && watchGame.status === 'playing' &&
        (watchGame.public || watchGame.white === String(user.id) || watchGame.black === String(user.id));
      const c = { res, uid: String(user.id), viewingGame: canWatch ? requestedWatch : null };
      clients.add(c);

      sse(c, 'lobby', lobbyData());

      const ag = activeGame(c.uid);
      if (ag) sse(c, 'game', cleanGame(ag));
      if (c.viewingGame) pushRoom(db.games[c.viewingGame]); // pemain langsung melihat penonton baru
      else if (ag && ag.status === 'playing') sse(c, 'room', roomView(ag));

      broadcastLobby();

      const hb = setInterval(() => {
        try { res.write(': hb\n\n'); } catch (e) {}
      }, 20000);

      req.on('close', () => {
        clearInterval(hb);
        clients.delete(c);
        if (c.viewingGame && db.games[c.viewingGame]) pushRoom(db.games[c.viewingGame]);
        broadcastLobby();
      });

      return;
    }

    // LOBBY (fallback polling)
    if (u.pathname === '/api/lobby' && req.method === 'GET') {
      player(user);
      return send(res, 200, lobbyData());
    }

    // PUBLIC LIVE ROOM: authenticated Telegram users may watch without joining the game.
    const watchMatch = u.pathname.match(/^\/api\/games\/([^/]+)\/watch$/);
    if (watchMatch) {
      const g = db.games[watchMatch[1]];
      if (!g || g.status !== 'playing') return send(res, 404, { error: 'Pertandingan live tidak ditemukan.' });
      const uid = String(user.id);
      const isPlayer = uid === g.white || uid === g.black;
      if (!isPlayer && !g.public) return send(res, 403, { error: 'Room ini bukan pertandingan publik.' });
      if (req.method === 'GET') return send(res, 200, roomView(g));
      if (req.method === 'POST') {
        const action = req.body.action || 'join';
        if (!['join', 'leave'].includes(action)) return send(res, 400, { error: 'Aksi penonton tidak dikenal.' });
        for (const c of clients) {
          if (c.uid === uid) c.viewingGame = action === 'leave' ? null : g.id;
        }
        const data = roomView(g);
        pushRoom(g); broadcastLobby();
        return send(res, 200, Object.assign({ isPlayer }, data));
      }
    }

    // INDIKATOR MENGETIK: hanya diteruskan ke pemain & penonton lain di room, tidak disimpan.
    const typingMatch = u.pathname.match(/^\/api\/games\/([^/]+)\/typing$/);
    if (typingMatch && req.method === 'POST') {
      const g = db.games[typingMatch[1]];
      if (!g || g.status !== 'playing') return send(res, 404, { error: 'Room tidak ditemukan.' });
      const uid = String(user.id);
      if (!g.public && uid !== g.white && uid !== g.black) return send(res, 403, { error: 'Room privat.' });
      const data = { gameId: g.id, user: pinfo(uid), typing: req.body.typing !== false };
      for (const c of clients) {
        if (c.uid !== uid && (c.viewingGame === g.id || c.uid === g.white || c.uid === g.black)) sse(c, 'typing', data);
      }
      return send(res, 200, { ok: true });
    }

    // ROOM COMMENTS: visible to both players and all spectators.
    const commentMatch = u.pathname.match(/^\/api\/games\/([^/]+)\/comments$/);
    if (commentMatch) {
      const g = db.games[commentMatch[1]];
      if (!g || !['playing', 'finished'].includes(g.status)) return send(res, 404, { error: 'Room tidak ditemukan.' });
      const uid = String(user.id);
      const isPlayer = uid === g.white || uid === g.black;
      if (!g.public && !isPlayer) return send(res, 403, { error: 'Komentar hanya tersedia untuk peserta room privat.' });
      if (req.method === 'GET') return send(res, 200, { comments: (g.comments || []).slice(-100) });
      if (req.method === 'POST') {
        const message = String(req.body.message || '').trim().slice(0, 300);
        if (!message) return send(res, 400, { error: 'Komentar tidak boleh kosong.' });
        const now = Date.now();
        g.commentTimes = g.commentTimes || {};
        if (now - Number(g.commentTimes[uid] || 0) < 1800) return send(res, 429, { error: 'Tunggu sebentar sebelum mengirim komentar lagi.' });
        g.commentTimes[uid] = now;
        g.comments = Array.isArray(g.comments) ? g.comments : [];
        g.comments.push({ id: crypto.randomUUID(), user: pinfo(uid), message, at: now });
        if (g.comments.length > 100) g.comments = g.comments.slice(-100);
        save(); pushRoom(g);
        return send(res, 200, { ok: true, comments: g.comments.slice(-100) });
      }
    }

    // CHALLENGE A KNOWN PLAYER. Telegram can only be messaged after they have started the bot.
    if (u.pathname === '/api/challenge' && req.method === 'POST') {
      const uid = String(user.id);
      player(user);
      const username = String(req.body.username || '').trim().replace(/^@/, '').toLowerCase();
      if (!/^[a-z0-9_]{5,32}$/.test(username)) return send(res, 400, { error: 'Masukkan username Telegram yang valid.' });
      if (!TOKEN) return send(res, 503, { error: 'Bot token tidak tersedia pada server catur.' });
      const target = Object.values(db.players).find(p => String(p.name || '').replace(/^@/, '').toLowerCase() === username);
      if (!target) return send(res, 200, { needsStart: true, username });
      if (String(target.id) === uid) return send(res, 400, { error: 'Kamu tidak bisa menantang diri sendiri.' });
      if (activeGame(uid) || activeGame(String(target.id))) return send(res, 409, { error: 'Salah satu pemain masih memiliki pertandingan atau lobi aktif.' });
      const minutes = validMinutes(req.body.minutes);
      if (!minutes) return send(res, 400, { error: 'Pilih durasi 5, 10, 15, atau 30 menit.' });
      const id = genId();
      const g = db.games[id] = { id, mode: validMode(req.body.mode), white: uid, black: null, public: false, status: 'waiting', createdAt: Date.now(), moves: [], chess: null, timeControl: minutes, challengedUser: String(target.id) };
      const link = `https://t.me/${BOT_USERNAME || 'xyraatzyyproool_agent'}${APP_NAME ? '/' + APP_NAME : ''}?startapp=g_${id}`;
      const payload = { chat_id: target.id, text: `♟️ Kamu mendapat tantangan catur dari ${pinfo(uid).name}. Mode: ${modeOf(g) === 'classic' ? 'Latihan (tanpa poin, dapat EXP)' : 'Peringkat'}. Waktu yang diajukan: ${minutes} menit.`, reply_markup: { inline_keyboard: [[{ text: 'TERIMA TANTANGAN', url: link }]] } };
      try {
        const response = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.ok) {
          delete db.games[id];
          const notStarted = /chat not found|bot can't initiate|user is deactivated|have no rights to send/i.test(String(result.description || ''));
          if (notStarted) return send(res, 200, { needsStart: true, username });
          return send(res, 502, { error: result.description || 'Pesan tantangan gagal dikirim.' });
        }
      } catch (e) { delete db.games[id]; return send(res, 502, { error: 'Tidak dapat menghubungi Telegram untuk mengirim tantangan.' }); }
      save(); broadcastLobby();
      return send(res, 200, { ok: true, id, game: cleanGame(g) });
    }

    // MATCHMAKING: find an opponent, then negotiate the clock before play.
    if (u.pathname === '/api/matchmake' && req.method === 'POST') {
      const uid = String(user.id);
      player(user);
      const minutes = validMinutes(req.body.minutes);
      if (!minutes) return send(res, 400, { error: 'Pilih waktu 5, 10, 15, atau 30 menit.' });
      const existing = activeGame(uid);
      if (existing) return send(res, 200, { game: cleanGame(existing) });
      const mode = validMode(req.body.mode);
      let g = Object.values(db.games).filter(x => x.status === 'waiting' && x.public && x.white !== uid && modeOf(x) === mode)
        .sort((a, b) => a.createdAt - b.createdAt)[0];
      if (g) {
        g.black = uid;
        g.status = 'negotiating';
        g.timeProposal = { minutes: Number(g.timeControl) || minutes, by: g.white, at: Date.now() };
      } else {
        const id = genId();
        g = db.games[id] = { id, mode, white: uid, black: null, public: true, status: 'waiting', createdAt: Date.now(), moves: [], chess: null, timeControl: minutes };
      }
      save(); pushGame(g); broadcastLobby();
      return send(res, 200, { game: cleanGame(g) });
    }

    // CREATE LOBBY / INVITATION
    if (
      (u.pathname === '/api/invite' || u.pathname === '/api/lobby/create') &&
      req.method === 'POST'
    ) {
      const uid = String(user.id);
      player(user);

      const playing = activeGame(uid);

      if (playing && (playing.status === 'playing' || playing.status === 'negotiating')) {
        return send(res, 409, { error: 'Selesaikan atau batalkan pertandingan aktif terlebih dahulu.' });
      }

      dropOwnLobbies(uid);

      const minutes = validMinutes(req.body.minutes);
      if (!minutes) return send(res, 400, { error: 'Pilih waktu 5, 10, 15, atau 30 menit.' });
      const id = genId();
      const g = db.games[id] = {
        id, mode: validMode(req.body.mode), white: uid, black: null, public: !!req.body.public,
        status: 'waiting', createdAt: Date.now(), moves: [], chess: null,
        timeControl: minutes
      };

      save();
      pushGame(g);
      broadcastLobby();

      return send(res, 200, { id, game: cleanGame(g) });
    }

    // CANCEL OWN WAITING LOBBY OR TIME NEGOTIATION
    if (u.pathname === '/api/cancel' && req.method === 'POST') {
      const uid = String(user.id);
      const id = String(req.body.id || '');
      if (id && db.games[id]) {
        const g = db.games[id];
        if (![g.white, g.black].includes(uid)) return send(res, 403, { error: 'Bukan peserta pertandingan.' });
        if (g.status === 'playing') return send(res, 409, { error: 'Pertandingan sudah dimulai. Gunakan Menyerah untuk mengakhiri game.' });
        if (g.status === 'negotiating') { g.status = 'finished'; g.result = 'aborted'; g.reason = 'aborted'; g.finishedAt = Date.now(); pushGame(g); }
        else if (g.status === 'waiting') delete db.games[id];
      } else dropOwnLobbies(uid);
      save(); broadcastLobby();
      return send(res, 200, { ok: true });
    }

    // JOIN LOBBY / INVITATION
    if (
      (u.pathname === '/api/join' || u.pathname === '/api/lobby/join') &&
      req.method === 'POST'
    ) {
      const uid = String(user.id);
      player(user);

      const raw = String(req.body.id || '').trim();
      const g = db.games[raw] || db.games[raw.toUpperCase()];

      if (g && g.status === 'playing' && (g.white === uid || g.black === uid)) {
        return send(res, 200, { game: cleanGame(g) });
      }

      if (!g || g.status !== 'waiting') {
        return send(res, 404, {
          error: 'Lobi tidak tersedia atau sudah penuh'
        });
      }

      if (g.challengedUser && String(g.challengedUser) !== uid) {
        return send(res, 403, { error: 'Tantangan ini ditujukan kepada pemain lain.' });
      }

      if (g.white === uid) {
        return send(res, 200, { game: cleanGame(g) });
      }

      const playing = activeGame(uid);

      if (playing && (playing.status === 'playing' || playing.status === 'negotiating')) {
        return send(res, 409, { error: 'Selesaikan atau batalkan pertandingan aktif terlebih dahulu.' });
      }

      dropOwnLobbies(uid);
      g.black = uid;
      g.status = 'negotiating';
      g.timeProposal = { minutes: Number(g.timeControl) || 5, by: g.white, at: Date.now() };
      save(); pushGame(g); broadcastLobby();
      return send(res, 200, { game: cleanGame(g) });
    }

    // TIME CONTROL NEGOTIATION
    const tm = u.pathname.match(/^\/api\/games\/([^/]+)\/time$/);
    if (tm && req.method === 'POST') {
      const g = db.games[tm[1]];
      if (!g) return send(res, 404, { error: 'Game tidak ditemukan.' });
      const uid = String(user.id);
      if (![g.white, g.black].includes(uid) || !g.black) return send(res, 403, { error: 'Kamu bukan peserta negosiasi.' });
      if (g.status !== 'negotiating') return send(res, 409, { error: 'Negosiasi waktu sudah ditutup.' });
      const action = req.body.action;
      const proposal = g.timeProposal || {};
      if (action === 'accept') {
        if (String(proposal.by) === uid) return send(res, 409, { error: 'Kamu tidak dapat menyetujui usulan waktumu sendiri.' });
        g.timeControl = Number(proposal.minutes);
        startGame(g, g.black);
        // Pertandingan diumumkan ke kanal dan dapat disaksikan melalui tombol TONTON.
        g.public = true;
        g.startNoticeSentAt = Date.now();
      } else if (action === 'counter') {
        const minutes = validMinutes(req.body.minutes);
        if (!minutes) return send(res, 400, { error: 'Pilih waktu 5, 10, 15, atau 30 menit.' });
        if (String(proposal.by) === uid) return send(res, 409, { error: 'Tunggu lawan merespons usulan waktumu.' });
        g.timeControl = minutes;
        g.timeProposal = { minutes, by: uid, at: Date.now() };
      } else return send(res, 400, { error: 'Aksi negosiasi tidak dikenal.' });
      save(); pushGame(g); broadcastLobby();
      if (action === 'accept' && g.startNoticeSentAt) {
        sendChessGameStarted(g).catch(err => console.error('[Chess Arena] notifikasi pertandingan dimulai gagal:', err.message));
      }
      return send(res, 200, { game: cleanGame(g) });
    }

    // GAME ROUTES
    const gm = u.pathname.match(
      /^\/api\/games\/([^/]+)(?:\/(move|analyze|review|seen|legal|resign|draw))?$/
    );

    if (gm) {
      const g = db.games[gm[1]];

      if (!g) {
        return send(res, 404, {
          error: 'Game not found'
        });
      }

      if (![g.white, g.black].includes(String(user.id))) {
        return send(res, 403, {
          error: 'Not a participant'
        });
      }

      // GET GAME
      if (!gm[2] && req.method === 'GET') {
        tickClock(g);
        return send(res, 200, { game: cleanGame(g) });
      }

      // LEGAL MOVES
      if (gm[2] === 'legal' && req.method === 'GET') {
        if (g.status !== 'playing' || !g.chess) {
          return send(res, 409, {
            error: 'Game is not active'
          });
        }

        const square = u.searchParams.get('square');

        if (g.chess.turn() !== (
          String(user.id) === g.white ? 'w' : 'b'
        )) {
          return send(res, 403, {
            error: 'Not your turn'
          });
        }

        return send(res, 200, {
          moves: g.chess
            .moves({ square, verbose: true })
            .map(m => m.to)
        });
      }

      // MAKE MOVE
      if (gm[2] === 'move' && req.method === 'POST') {
        if (g.status !== 'playing' || !g.chess) {
          return send(res, 409, {
            error: 'Game is not active'
          });
        }

        if (tickClock(g)) return send(res, 409, { error: 'Waktu pertandingan telah habis.', game: cleanGame(g) });
        const side = String(user.id) === g.white ? 'w' : 'b';

        if (g.chess.turn() !== side) {
          return send(res, 403, {
            error: 'Not your turn'
          });
        }

        try {
          const m = g.chess.move({
            from: req.body.from,
            to: req.body.to,
            promotion: req.body.promotion || 'q'
          });

          if (!m) {
            guard.onIllegal(g, user.id);
            return send(res, 400, {
              error: 'Illegal move'
            });
          }

          if (g.status === 'playing' && g.clock) {
            g.clock.active = g.chess.turn();
            g.clock.updatedAt = Date.now();
          }
          // Melangkah = menolak tawaran remis lawan.
          if (g.drawOffer && g.drawOffer !== String(user.id)) delete g.drawOffer;
          g.moves.push({
            from: m.from,
            to: m.to,
            promotion: m.promotion || null,
            san: m.san,
            captured: m.captured || null,
            check: g.chess.isCheck(),
            castle: m.flags.includes('k') || m.flags.includes('q')
          });

          if (guard.onMove(g, user.id)) return send(res, 403, { error: 'Akun kamu diblokir dari Chess Arena.' });

          finish(g);
          save();
          pushGame(g);
          broadcastLobby();

          return send(res, 200, {
            game: cleanGame(g)
          });
        } catch (e) {
          guard.onIllegal(g, user.id);
          return send(res, 400, {
            error: 'Illegal move'
          });
        }
      }

      // RESIGN
      if (gm[2] === 'resign' && req.method === 'POST') {
        if (g.status !== 'playing') {
          return send(res, 409, {
            error: 'Game is not active'
          });
        }

        const me = String(user.id) === g.white ? 'white' : 'black';

        finish(
          g,
          g.moves.length < 2
            ? { result: 'aborted', reason: 'aborted' }
            : { result: me === 'white' ? 'black' : 'white', reason: 'resign' }
        );

        return send(res, 200, { game: cleanGame(g) });
      }

      // TAWARAN REMIS (minimal 20 langkah agar tidak dipakai farming poin)
      if (gm[2] === 'draw' && req.method === 'POST') {
        if (g.status !== 'playing') return send(res, 409, { error: 'Pertandingan tidak aktif.' });
        if (tickClock(g)) return send(res, 409, { error: 'Waktu pertandingan telah habis.' });
        if (g.moves.length < 20) return send(res, 409, { error: 'Remis baru bisa ditawarkan setelah 10 langkah tiap pemain.' });
        const uid = String(user.id);
        if (g.drawOffer && g.drawOffer !== uid) {
          delete g.drawOffer;
          finish(g, { result: 'draw', reason: 'agreement' });
        } else {
          g.drawOffer = uid;
          save();
          pushGame(g);
        }
        return send(res, 200, { game: cleanGame(g) });
      }

      // PENILAIAN SETELAH PERTANDINGAN
      if ((gm[2] === 'analyze' || gm[2] === 'review') && req.method === 'GET') {
        if (g.status !== 'finished' || g.result === 'aborted') {
          return send(res, 409, { error: 'Penilaian hanya tersedia untuk pertandingan yang selesai' });
        }
        if (!g.review || g.review.status === 'failed') {
          g.review = { status: 'processing' };
          queueReview(g);
        }
        const me = String(user.id) === g.white ? 'white' : 'black';
        return send(res, 200, { review: g.review, you: me, gameId: g.id, players: { white: pinfo(g.white), black: pinfo(g.black) } });
      }

      if (gm[2] === 'seen' && req.method === 'POST') {
        const p = db.players[String(user.id)];
        if (p && p.unseenReview === g.id) { delete p.unseenReview; save(); }
        return send(res, 200, { ok: true });
      }
    }

    return send(res, 404, {
      error: 'API route not found'
    });
  }

  // ======================================
  // STATIC FRONTEND
  // ======================================

  const file = u.pathname === '/'
    ? 'index.html'
    : path.basename(decodeURIComponent(u.pathname));

  const target = path.join(WEB, file);

  if (!target.startsWith(WEB + path.sep)) {
    return send(res, 403, {
      error: 'Forbidden'
    });
  }

  fs.readFile(target, (err, data) => {
    if (err) {
      res.writeHead(404, {
        'content-type': 'text/plain; charset=utf-8'
      });

      return res.end('Not found');
    }

    let type = 'text/plain; charset=utf-8';

    if (file.endsWith('.html')) {
      type = 'text/html; charset=utf-8';
    } else if (file.endsWith('.js')) {
      type = 'text/javascript; charset=utf-8';
    } else if (file.endsWith('.css')) {
      type = 'text/css; charset=utf-8';
    } else if (file.endsWith('.json')) {
      type = 'application/json; charset=utf-8';
    }

    if (file.endsWith('.mp3')) type = 'audio/mpeg';
    if (file.endsWith('.png')) type = 'image/png';
    if (file.endsWith('.svg')) type = 'image/svg+xml';

    res.writeHead(200, {
      'content-type': type,
      'cache-control': 'no-store'
    });

    res.end(data);
  });
});

// ========================================
// START SERVER
// ========================================

// Jam pertandingan diproses di server; klien hanya menampilkan hitung mundur.
setInterval(() => {
  let changed = false;
  for (const g of Object.values(db.games)) {
    if (g.status === 'playing' && tickClock(g)) changed = true;
  }
  if (changed) save();
}, 250);

// Bersihkan lobi basi: host offline > 60 detik atau umur > 20 menit.
setInterval(() => {
  const now = Date.now();
  let changed = false;

  for (const [id, g] of Object.entries(db.games)) {
    if (g.status !== 'waiting' && g.status !== 'negotiating') continue;

    if (g.public && !isOnline(g.white)) {
      g.offlineSince = g.offlineSince || now;
    } else {
      g.offlineSince = null;
    }

    if ((g.offlineSince && now - g.offlineSince > 60000) || now - g.createdAt > 20 * 60000) {
      delete db.games[id];
      changed = true;
    }
  }

  if (changed) broadcastLobby();
}, 15000);

process.on('uncaughtException', e => console.error('uncaught:', e));
process.on('unhandledRejection', e => console.error('unhandled:', e));

// Lanjutkan penilaian yang terputus oleh restart.
for (const g of Object.values(db.games)) {
  if (g.status === 'finished' && g.review && g.review.status === 'processing') queueReview(g);
}

// Penyesuaian poin sekali jalan. Nilai lama disimpan di db.settings.pointAdjustments.
function adjustPointsOnce(key, username, change) {
  db.settings.pointAdjustments = db.settings.pointAdjustments || {};
  if (db.settings.pointAdjustments[key]) return;
  const found = Object.values(db.players).filter(p => String(p.telegramUsername || '').toLowerCase() === username);
  if (found.length !== 1) {
    console.warn(`[Chess Arena] penyesuaian ${key}: ${found.length} akun cocok, dilewati.`);
    return;
  }
  const p = found[0];
  const before = Number(p.rating) || 1000;
  p.rating = change(before);
  db.settings.pointAdjustments[key] = { id: p.id, before, after: p.rating, at: Date.now() };
  save();
  console.log(`[Chess Arena] penyesuaian ${key}: ${before} -> ${p.rating}`);
}
adjustPointsOnce('2026-12-23-reset-pherine', 'pherine', () => 1000);
adjustPointsOnce('2026-12-23-bonus-raa4sx', 'raa4sx', points => points + 3000);

// Ubah jumlah pertandingan sekali jalan. Nilai lama disimpan di db.settings.statAdjustments.
function setRecordOnce(key, username, wins, losses, draws) {
  db.settings.statAdjustments = db.settings.statAdjustments || {};
  if (db.settings.statAdjustments[key]) return;
  const found = Object.values(db.players).filter(p => String(p.telegramUsername || '').toLowerCase() === username);
  if (found.length !== 1) {
    console.warn(`[Chess Arena] penyesuaian ${key}: ${found.length} akun cocok, dilewati.`);
    return;
  }
  const p = found[0];
  const before = { games: p.games, wins: p.wins, losses: p.losses, draws: p.draws };
  Object.assign(p, { games: wins + losses + draws, wins, losses, draws });
  db.settings.statAdjustments[key] = { id: p.id, before, at: Date.now() };
  save();
  console.log(`[Chess Arena] penyesuaian ${key}: M/K/S ${before.wins}/${before.losses}/${before.draws} -> ${wins}/${losses}/${draws}`);
}
setRecordOnce('2026-12-23-record-pherine', 'pherine', 0, 0, 0);
setRecordOnce('2026-12-23-record-raa4sx', 'raa4sx', 274, 2, 0);

guard.start(GROUP_CHAT_ID);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[Chess Arena] listening on ${PORT}`);
});
