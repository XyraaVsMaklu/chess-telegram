
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Chess } = require('chess.js');

// ========================================
// CONFIGURATION
// ========================================

const ROOT = __dirname;
const DATA = path.join(process.env.CHESS_DATA_DIR || path.join(ROOT, 'database'), 'chess-arena.json');
const BOT_USERNAME = (process.env.CHESS_BOT_USERNAME || '').replace(/^@/, '');
const APP_NAME = process.env.CHESS_APP_NAME || '';
const ALLOW_DEV = process.env.CHESS_ALLOW_DEV === '1'; // hanya untuk tes lokal
const WEB = path.join(ROOT, 'chess-web');
const PORT = Number(process.env.CHESS_PORT || process.env.PORT || 8080);
const TOKEN = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '';

const ALLOWED_ORIGINS = [
  'https://xyraavsmaklu.github.io',
  'https://web.telegram.org',
  'https://webk.telegram.org'
];

let db = { players: {}, games: {} };

try {
  if (fs.existsSync(DATA)) {
    db = Object.assign(
      db,
      JSON.parse(fs.readFileSync(DATA, 'utf8'))
    );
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
        g.chess.move({
          from: m.from,
          to: m.to,
          promotion: m.promotion || 'q'
        });
      }
    } catch (e) {
      console.error('Game restore error:', g.id, e.message);
      g.status = 'corrupt';
    }
  }
}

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
      id,
      name,
      rating: 1000,
      wins: 0,
      losses: 0,
      draws: 0,
      games: 0
    };
  } else {
    db.players[id].name = name;
  }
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

function pinfo(id) {
  const p = db.players[id];
  return p
    ? { id: p.id, name: p.name, rating: p.rating, photo: p.photo || null }
    : { id: String(id), name: 'Player', rating: 1000, photo: null };
}

function cleanGame(g) {
  const moves = g.moves || [];
  const last = moves[moves.length - 1];

  return {
    id: g.id,
    fen: g.chess ? g.chess.fen() : START_FEN,
    turn: g.chess ? g.chess.turn() : 'w',
    status: g.status,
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
    createdAt: g.createdAt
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

function pushGame(g) {
  const view = cleanGame(g);

  for (const c of clients) {
    if (c.uid === g.white || c.uid === g.black) sse(c, 'game', view);
  }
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
      .map(g => ({ id: g.id, host: pinfo(g.white), createdAt: g.createdAt })),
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
    (g.status === 'playing' || g.status === 'waiting') &&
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

  if (w && b && g.result !== 'aborted') {
    w.games++;
    b.games++;

    if (g.result === 'draw') {
      w.draws++;
      b.draws++;
      w.rating += 5;
      b.rating += 5;
    } else {
      const winner = g.result === 'white' ? w : b;
      const loser = g.result === 'white' ? b : w;

      winner.wins++;
      loser.losses++;

      winner.rating += 16;
      loser.rating = Math.max(100, loser.rating - 16);
    }
  }

  save();
  pushGame(g);
  broadcastLobby();
}

// ========================================
// STOCKFISH ENGINE
// ========================================

function engineEval(fen, depth = 11) {
  return new Promise(resolve => {
    const bin = process.env.STOCKFISH_PATH || 'stockfish';

    let child;
    let output = '';
    let state = 0;
    let done = false;

    const finishEngine = () => {
      if (done) return;

      done = true;

      try {
        if (child) child.kill();
      } catch (e) {}

      const matches = [
        ...output.matchAll(/info depth \d+ .*?score (cp|mate) (-?\d+)/g)
      ];

      const last = matches[matches.length - 1];
      const best = output.match(/bestmove\s+(\S+)/);

      resolve(
        last
          ? {
              type: last[1],
              score: Number(last[2]),
              bestmove: best ? best[1] : null
            }
          : null
      );
    };

    try {
      child = spawn(bin, [], {
        stdio: ['pipe', 'pipe', 'ignore']
      });
    } catch (e) {
      resolve(null);
      return;
    }

    child.stdout.on('data', data => {
      output += data.toString();

      if (state === 0 && output.includes('uciok')) {
        state = 1;
        child.stdin.write('isready\n');
      }

      if (state === 1 && output.includes('readyok')) {
        state = 2;
        child.stdin.write(`position fen ${fen}\ngo depth ${depth}\n`);
      }

      if (state === 2 && /bestmove\s/.test(output)) {
        finishEngine();
      }
    });

    child.on('error', () => {
      if (!done) {
        done = true;
        resolve(null);
      }
    });

    child.on('close', () => {
      if (!done) finishEngine();
    });

    child.stdin.write('uci\n');

    setTimeout(finishEngine, 12000);
  });
}

function scoreCp(e) {
  if (!e) return null;

  if (e.type === 'mate') {
    return e.score > 0
      ? 10000 - Math.min(999, Math.abs(e.score)) * 10
      : -10000 + Math.min(999, Math.abs(e.score)) * 10;
  }

  return e.score;
}

// ========================================
// GAME ANALYSIS
// ========================================

async function analyze(g) {
  const c = new Chess();
  const rows = [];

  for (const m of g.moves) {
    const before = c.fen();
    const side = c.turn();
    const best = await engineEval(before, 11);

    const legal = c.move({
      from: m.from,
      to: m.to,
      promotion: m.promotion || 'q'
    });

    if (!legal) continue;

    const after = await engineEval(c.fen(), 11);

    let loss = null;

    if (best && after) {
      const bestForMover = scoreCp(best);
      const actualForMover = -scoreCp(after);

      loss = Math.max(0, bestForMover - actualForMover);
    }

    rows.push({
      ply: rows.length + 1,
      side,
      move: legal.san,
      bestMove: best?.bestmove || null,
      centipawnLoss: loss
    });
  }

  const summary = {
    white: {
      moves: 0,
      excellent: 0,
      good: 0,
      inaccuracies: 0,
      mistakes: 0,
      blunders: 0,
      accuracy: null,
      averageCentipawnLoss: null,
      captures: 0,
      checks: 0,
      castles: 0,
      promotions: 0,
      style: 'Belum cukup data'
    },

    black: {
      moves: 0,
      excellent: 0,
      good: 0,
      inaccuracies: 0,
      mistakes: 0,
      blunders: 0,
      accuracy: null,
      averageCentipawnLoss: null,
      captures: 0,
      checks: 0,
      castles: 0,
      promotions: 0,
      style: 'Belum cukup data'
    }
  };

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const s = summary[r.side === 'w' ? 'white' : 'black'];
    const raw = g.moves[i] || {};

    s.moves++;

    if (raw.captured) s.captures++;
    if (raw.check) s.checks++;
    if (raw.castle) s.castles++;
    if (raw.promotion) s.promotions++;

    if (r.centipawnLoss == null) continue;

    const loss = r.centipawnLoss;

    if (loss <= 20) s.excellent++;
    else if (loss <= 60) s.good++;
    else if (loss <= 120) s.inaccuracies++;
    else if (loss <= 250) s.mistakes++;
    else s.blunders++;
  }

  for (const s of Object.values(summary)) {
    const side = s === summary.white ? 'w' : 'b';

    const valid = rows
      .filter(r => r.side === side && r.centipawnLoss != null)
      .map(r => r.centipawnLoss);

    s.averageCentipawnLoss = valid.length
      ? Math.round(valid.reduce((a, b) => a + b, 0) / valid.length)
      : null;

    s.accuracy = valid.length
      ? Math.max(
          0,
          Math.min(100, Math.round(100 * Math.exp(-s.averageCentipawnLoss / 350)))
        )
      : null;

    s.style = s.moves < 5
      ? 'Data gaya bermain masih sedikit'
      : (s.checks + s.captures >= s.moves * 0.45
          ? 'Cenderung taktis dan aktif mencari ancaman'
          : (s.castles > 0 && s.blunders <= 1
              ? 'Cenderung mengutamakan pengembangan dan keamanan raja'
              : 'Cenderung bermain hati-hati/posisional'));
  }

  return {
    summary,
    moves: rows,

    comparison:
      summary.white.accuracy == null || summary.black.accuracy == null
        ? 'Evaluasi engine tidak lengkap.'
        : summary.white.accuracy > summary.black.accuracy
          ? 'Putih lebih akurat berdasarkan centipawn loss.'
          : summary.white.accuracy < summary.black.accuracy
            ? 'Hitam lebih akurat berdasarkan centipawn loss.'
            : 'Akurasi kedua pemain relatif seimbang.',

    note:
      'Akurasi dihitung dari selisih evaluasi engine antara langkah terbaik dan langkah yang dimainkan (estimasi centipawn loss).\n' +
      'Gaya bermain hanya inferensi sederhana dari jumlah capture, check, rokade, dan promosi; bukan kesimpulan psikologis.'
  };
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

        req.body = body;
      } catch (e) {
        return send(res, 400, {
          error: 'Invalid request'
        });
      }
    }

    // LEADERBOARD
    if (u.pathname === '/api/leaderboard' && req.method === 'GET') {
      return send(res, 200, {
        players: Object.values(db.players)
          .sort((a, b) => b.rating - a.rating)
          .slice(0, 50)
      });
    }

    // CURRENT PLAYER
    if (u.pathname === '/api/me' && req.method === 'GET') {
      const me = player(user);
      save();

      const ag = activeGame(String(user.id));

      return send(res, 200, {
        player: me,
        active: ag ? cleanGame(ag) : null
      });
    }

    // CONFIG (untuk tautan bagikan)
    if (u.pathname === '/api/config' && req.method === 'GET') {
      return send(res, 200, {
        botUsername: BOT_USERNAME,
        appName: APP_NAME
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

      const c = { res, uid: String(user.id) };
      clients.add(c);

      sse(c, 'lobby', lobbyData());

      const ag = activeGame(c.uid);
      if (ag) sse(c, 'game', cleanGame(ag));

      broadcastLobby();

      const hb = setInterval(() => {
        try { res.write(': hb\n\n'); } catch (e) {}
      }, 20000);

      req.on('close', () => {
        clearInterval(hb);
        clients.delete(c);
        broadcastLobby();
      });

      return;
    }

    // LOBBY (fallback polling)
    if (u.pathname === '/api/lobby' && req.method === 'GET') {
      player(user);
      return send(res, 200, lobbyData());
    }

    // MATCHMAKING
    if (u.pathname === '/api/matchmake' && req.method === 'POST') {
      const uid = String(user.id);
      player(user);

      const existing = activeGame(uid);

      if (existing) {
        return send(res, 200, { game: cleanGame(existing) });
      }

      let g = Object.values(db.games)
        .filter(x => x.status === 'waiting' && x.public && x.white !== uid)
        .sort((a, b) => a.createdAt - b.createdAt)[0];

      if (g) {
        startGame(g, uid);
      } else {
        const id = genId();

        g = db.games[id] = {
          id,
          white: uid,
          black: null,
          public: true,
          status: 'waiting',
          createdAt: Date.now(),
          moves: [],
          chess: null
        };
      }

      save();
      pushGame(g);
      broadcastLobby();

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

      if (playing && playing.status === 'playing') {
        return send(res, 409, {
          error: 'Selesaikan pertandingan yang sedang berjalan dulu.'
        });
      }

      dropOwnLobbies(uid);

      const id = genId();

      const g = db.games[id] = {
        id,
        white: uid,
        black: null,
        public: !!req.body.public,
        status: 'waiting',
        createdAt: Date.now(),
        moves: [],
        chess: null
      };

      save();
      pushGame(g);
      broadcastLobby();

      return send(res, 200, { id, game: cleanGame(g) });
    }

    // CANCEL OWN LOBBY
    if (u.pathname === '/api/cancel' && req.method === 'POST') {
      dropOwnLobbies(String(user.id));
      save();
      broadcastLobby();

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

      if (g.white === uid) {
        return send(res, 200, { game: cleanGame(g) });
      }

      const playing = activeGame(uid);

      if (playing && playing.status === 'playing') {
        return send(res, 409, {
          error: 'Selesaikan pertandingan yang sedang berjalan dulu.'
        });
      }

      dropOwnLobbies(uid);
      startGame(g, uid);

      save();
      pushGame(g);
      broadcastLobby();

      return send(res, 200, { game: cleanGame(g) });
    }

    // GAME ROUTES
    const gm = u.pathname.match(
      /^\/api\/games\/([^/]+)(?:\/(move|analyze|legal|resign))?$/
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
        return send(res, 200, {
          game: cleanGame(g)
        });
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
            return send(res, 400, {
              error: 'Illegal move'
            });
          }

          g.moves.push({
            from: m.from,
            to: m.to,
            promotion: m.promotion || null,
            san: m.san,
            captured: m.captured || null,
            check: g.chess.isCheck(),
            castle: m.flags.includes('k') || m.flags.includes('q')
          });

          finish(g);
          save();
          pushGame(g);
          broadcastLobby();

          return send(res, 200, {
            game: cleanGame(g)
          });
        } catch (e) {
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

      // STOCKFISH ANALYSIS
      if (gm[2] === 'analyze' && req.method === 'GET') {
        if (g.status !== 'finished') {
          return send(res, 409, {
            error: 'Game belum selesai'
          });
        }

        const result = await analyze(g);

        return send(res, 200, result);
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

// Bersihkan lobi basi: host offline > 60 detik atau umur > 20 menit.
setInterval(() => {
  const now = Date.now();
  let changed = false;

  for (const [id, g] of Object.entries(db.games)) {
    if (g.status !== 'waiting') continue;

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

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[Chess Arena] listening on ${PORT}`);
});
