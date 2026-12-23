'use strict';
// XREBELIOUNZ Chess Arena — anti-cheat, daftar hitam, dan alat admin.
const fs = require('fs');
const path = require('path');

const ADMIN_USERNAME = 'raa4sx';

// Ambang sengaja longgar agar pemain jujur tidak ikut terkena.
const RULES = {
  fastMs: 800, fastStreak: 10, fastSkipOwnMoves: 6, lowClockMs: 30000,
  farmWindowMs: 15 * 60000, farmGames: 5, farmMaxPlies: 10,
  floodWindowMs: 10000, floodPosts: 60,
  illegalPerGame: 12,
  engineAccuracy: 97, engineMinMoves: 25, engineMaxLoss: 10, engineStreak: 2
};

const CATEGORY = {
  speed: { label: 'Langkah super cepat (indikasi bot/script)', image: 'ban-speed.png' },
  farming: { label: 'Permainan kilat berulang (farming poin)', image: 'ban-farming.png' },
  flood: { label: 'Spam permintaan otomatis ke server', image: 'ban-bot.png' },
  illegal: { label: 'Percobaan langkah ilegal berulang', image: 'ban-bot.png' },
  engine: { label: 'Indikasi bantuan mesin catur', image: 'ban-engine.png' },
  manual: { label: 'Diblokir oleh admin', image: 'ban-admin.png' }
};

const EMOJI = { alert: '5323276453431775004', detail: '5204205747939856389', mark: '5848075728486143781' };

module.exports = function createGuard({ db, save, finish, clients, broadcastLobby, sendGroup, escapeHtml, formatWib }) {
  const posts = new Map();
  const settings = () => db.settings;
  settings().bans = settings().bans || {};

  // Admin dikunci ke ID Telegram, sehingga pergantian username tidak memindahkan hak admin.
  function bindAdmin(id, username) {
    if (!settings().adminId && String(username || '').toLowerCase() === ADMIN_USERNAME) {
      settings().adminId = String(id);
      save();
    }
  }
  const isAdmin = id => !!settings().adminId && String(id) === settings().adminId;
  const isBanned = id => Object.prototype.hasOwnProperty.call(settings().bans, String(id));

  function stopPlaying(id) {
    for (const [gid, g] of Object.entries(db.games)) {
      if (g.white !== id && g.black !== id) continue;
      if (g.status === 'playing') finish(g, { result: 'aborted', reason: 'banned' });
      else if (g.status !== 'finished') delete db.games[gid];
    }
    for (const c of clients) {
      if (c.uid !== id) continue;
      try { c.res.write('event: banned\ndata: {}\n\n'); c.res.end(); } catch (e) {}
      clients.delete(c);
    }
    broadcastLobby();
  }

  function ban(id, code, chronology, by = 'sistem') {
    id = String(id);
    if (isAdmin(id) || isBanned(id)) return false;
    const p = db.players[id] || {};
    const record = {
      id, name: p.gameName || p.name || 'Pemain', username: p.telegramUsername || '',
      code, reason: CATEGORY[code].label, chronology, by, at: Date.now()
    };
    settings().bans[id] = record;
    stopPlaying(id);
    save();
    console.log(`[Chess Arena] ban ${code}: id ${id} oleh ${by}`);
    announce(record).catch(e => console.error('[Chess Arena] notifikasi ban gagal:', e.message));
    return true;
  }

  function unban(id) {
    id = String(id);
    if (!isBanned(id)) return false;
    delete settings().bans[id];
    posts.delete(id);
    const p = db.players[id];
    // Aktivitas sebelum unban tidak dihitung lagi.
    if (p) { p.guardSince = Date.now(); p.engineStreak = 0; }
    save();
    return true;
  }

  function buildCaption(r) {
    const tg = (emojiId, fallback) => `<tg-emoji emoji-id="${emojiId}">${fallback}</tg-emoji>`;
    const who = r.username ? '@' + escapeHtml(r.username) : '(tanpa username Telegram)';
    const lines = r.chronology.map((line, i) => `${i + 1}. ${escapeHtml(String(line).slice(0, 160))}`).join('\n');
    return [
      `<blockquote><b>${tg(EMOJI.alert, '🚨')} CHESS ARENA · PEMAIN DIBLOKIR ${tg(EMOJI.alert, '🚨')}</b></blockquote>`,
      `<blockquote><b>PELAKU :</b> ${who}\n<b>NAMA GAME :</b> ${escapeHtml(r.name)}\n<b>WAKTU :</b> ${formatWib(r.at)}</blockquote>`,
      `<blockquote><b>${tg(EMOJI.mark, '⛔')} PELANGGARAN :</b> ${escapeHtml(r.reason)}</blockquote>`,
      `<blockquote expandable><b>${tg(EMOJI.detail, '📋')} KRONOLOGI</b>\n${lines}</blockquote>`,
      `<blockquote><b>TINDAKAN :</b> Akun diblokir dari permainan catur (${r.by === 'sistem' ? 'otomatis oleh sistem anti-cheat' : 'keputusan admin'}).</blockquote>`
    ].join('\n');
  }

  async function announce(r) {
    const caption = buildCaption(r);
    const image = fs.readFileSync(path.join(__dirname, 'assets', CATEGORY[r.code].image));
    const photo = text => () => {
      const form = new FormData();
      form.set('chat_id', settings().groupChatId);
      form.set('caption', text);
      form.set('parse_mode', 'HTML');
      form.set('photo', new Blob([image], { type: 'image/png' }), CATEGORY[r.code].image);
      return form;
    };
    try { await sendGroup('sendPhoto', photo(caption)); }
    catch (e) {
      console.warn('[Chess Arena] notifikasi ban dikirim ulang tanpa emoji premium:', e.message);
      await sendGroup('sendPhoto', photo(caption.replace(/<\/?tg-emoji[^>]*>/g, '')));
    }
  }

  // ---------- deteksi ----------
  function onMove(g, id, now = Date.now()) {
    id = String(id);
    const started = g.turnStartedAt;
    g.turnStartedAt = now;
    if (isAdmin(id) || !started) return false;
    g.fast = g.fast || {};
    g.ownMoves = g.ownMoves || {};
    g.ownMoves[id] = (g.ownMoves[id] || 0) + 1;
    const side = id === g.white ? 'w' : 'b';
    const left = g.clock ? Number(side === 'w' ? g.clock.white : g.clock.black) : NaN;
    const scramble = Number.isFinite(left) && left < RULES.lowClockMs;
    if (g.ownMoves[id] <= RULES.fastSkipOwnMoves || scramble || now - started >= RULES.fastMs) {
      g.fast[id] = [];
      return false;
    }
    (g.fast[id] = g.fast[id] || []).push(now - started);
    if (g.fast[id].length < RULES.fastStreak) return false;
    const times = g.fast[id];
    return ban(id, 'speed', [
      `Bermain di pertandingan kode ${g.id}.`,
      `${times.length} langkah beruntun masing-masing di bawah ${RULES.fastMs / 1000} detik.`,
      `Rata-rata waktu per langkah: ${(times.reduce((a, b) => a + b, 0) / times.length / 1000).toFixed(2)} detik.`,
      'Pertandingan dibatalkan tanpa perubahan poin.'
    ]);
  }

  function onFinished(g) {
    if (g.mode === 'classic' || g.result === 'aborted') return;
    const short = x => (x.moves || []).length < RULES.farmMaxPlies;
    if (!short(g)) return;
    const pair = [g.white, g.black].sort().join(':');
    const since = Math.max(Date.now() - RULES.farmWindowMs,
      ...[g.white, g.black].map(id => (db.players[id] && db.players[id].guardSince) || 0));
    const games = Object.values(db.games).filter(x => x.status === 'finished' && x.result !== 'aborted' && x.mode !== 'classic' &&
      x.finishedAt >= since && short(x) && [x.white, x.black].sort().join(':') === pair);
    if (games.length < RULES.farmGames) return;
    const wins = {};
    for (const x of games) if (x.result !== 'draw') { const w = x.result === 'white' ? x.white : x.black; wins[w] = (wins[w] || 0) + 1; }
    let targets = Object.keys(wins).filter(id => wins[id] >= Math.ceil(games.length * 0.7));
    if (!targets.length) targets = [g.white, g.black];
    const name = id => { const p = db.players[id] || {}; return p.telegramUsername ? '@' + p.telegramUsername : (p.gameName || p.name || id); };
    const chronology = [
      `${games.length} pertandingan peringkat sangat singkat (< ${RULES.farmMaxPlies} langkah) dalam ${RULES.farmWindowMs / 60000} menit.`,
      `Selalu antara ${name(g.white)} dan ${name(g.black)}.`,
      `Kode: ${games.slice(-6).map(x => x.id).join(', ')}.`,
      `Kemenangan: ${name(g.white)} ${wins[g.white] || 0}, ${name(g.black)} ${wins[g.black] || 0}.`
    ];
    for (const id of targets) ban(id, 'farming', chronology);
  }

  function onPost(id, now = Date.now()) {
    id = String(id);
    if (isAdmin(id)) return false;
    const recent = (posts.get(id) || []).filter(t => now - t < RULES.floodWindowMs);
    recent.push(now);
    posts.set(id, recent);
    if (recent.length <= RULES.floodPosts) return false;
    return ban(id, 'flood', [
      `${recent.length} permintaan aksi dalam ${RULES.floodWindowMs / 1000} detik.`,
      'Kecepatan ini tidak mungkin dilakukan dari Mini App secara manual.'
    ]);
  }

  function onIllegal(g, id) {
    id = String(id);
    if (isAdmin(id)) return false;
    g.illegal = g.illegal || {};
    g.illegal[id] = (g.illegal[id] || 0) + 1;
    if (g.illegal[id] < RULES.illegalPerGame) return false;
    return ban(id, 'illegal', [
      `Bermain di pertandingan kode ${g.id}.`,
      `${g.illegal[id]} kali mengirim langkah yang melanggar aturan catur.`,
      'Mini App tidak mengirim langkah seperti ini secara normal.'
    ]);
  }

  function onReview(g, review) {
    if (g.mode === 'classic' || review.engine !== 'stockfish') return;
    for (const [side, id] of [['white', g.white], ['black', g.black]]) {
      const p = db.players[id], s = review[side];
      if (!p || !s || isAdmin(id) || s.moves < RULES.engineMinMoves) continue;
      const perfect = s.accuracy >= RULES.engineAccuracy && s.averageLoss <= RULES.engineMaxLoss && !s.blunders && !s.mistakes;
      p.engineStreak = perfect ? (p.engineStreak || 0) + 1 : 0;
      p.engineGames = perfect ? [...(p.engineGames || []), `${g.id} (akurasi ${s.accuracy}%, ${s.moves} langkah)`].slice(-RULES.engineStreak) : [];
      if (p.engineStreak >= RULES.engineStreak) {
        ban(id, 'engine', [
          `${p.engineStreak} pertandingan peringkat beruntun dengan permainan nyaris sempurna.`,
          ...p.engineGames.map(x => 'Partai ' + x + '.'),
          'Tanpa blunder maupun kesalahan menurut Stockfish.'
        ]);
      }
    }
    save();
  }

  // ---------- admin ----------
  function listPlayers() {
    return Object.values(db.players).map(p => ({
      id: String(p.id), name: p.gameName || p.name || 'Pemain', telegramUsername: p.telegramUsername || '',
      rating: Number(p.rating) || 1000, wins: p.wins || 0, losses: p.losses || 0, draws: p.draws || 0,
      title: p.customTitle || '', isAdmin: isAdmin(p.id),
      banned: isBanned(p.id) ? settings().bans[String(p.id)].reason : ''
    })).sort((a, b) => b.rating - a.rating);
  }

  function adminAction(adminId, body) {
    if (!isAdmin(adminId)) return [403, { error: 'Khusus admin.' }];
    const id = String(body.id || '');
    const p = db.players[id];
    const action = body.action;
    if (action === 'unban') return unban(id) ? [200, { ok: true }] : [404, { error: 'Pemain ini tidak sedang diblokir.' }];
    if (!p) return [404, { error: 'Pemain tidak ditemukan.' }];
    if (action === 'title') {
      p.customTitle = String(body.title || '').trim().replace(/\s+/g, ' ').slice(0, 30);
    } else if (isAdmin(id)) {
      return [400, { error: 'Akun admin tidak bisa diblokir atau direset.' }];
    } else if (action === 'ban') {
      const note = String(body.reason || '').trim().slice(0, 150);
      if (note.length < 3) return [400, { error: 'Tulis alasan ban (minimal 3 huruf).' }];
      return ban(id, 'manual', ['Alasan admin: ' + note], 'admin') ? [200, { ok: true }] : [409, { error: 'Pemain sudah diblokir.' }];
    } else if (action === 'reset') {
      for (const g of Object.values(db.games)) {
        if (g.status === 'playing' && (g.white === id || g.black === id)) return [409, { error: 'Pemain sedang bertanding. Coba lagi setelah selesai.' }];
      }
      p.resetBackup = { at: Date.now(), rating: p.rating, games: p.games, wins: p.wins, losses: p.losses, draws: p.draws, exp: p.exp, history: p.history };
      Object.assign(p, { rating: 1000, games: 0, wins: 0, losses: 0, draws: 0, exp: 0, history: [], engineStreak: 0, engineGames: [], guardSince: Date.now() });
      delete p.unseenReview;
    } else return [400, { error: 'Aksi tidak dikenal.' }];
    save();
    broadcastLobby();
    return [200, { ok: true }];
  }

  // Pindahkan daftar hitam lama (hanya ID) ke format baru, tanpa mengumumkan ulang.
  function start(groupChatId) {
    settings().groupChatId = groupChatId;
    for (const id of settings().bannedIds || []) {
      const p = db.players[id] || {};
      settings().bans[id] = settings().bans[id] || {
        id, name: p.gameName || p.name || 'Pemain', username: p.telegramUsername || '',
        code: 'manual', reason: CATEGORY.manual.label, chronology: ['Diblokir atas permintaan developer.'], by: 'admin', at: Date.now()
      };
    }
    delete settings().bannedIds;
    for (const p of Object.values(db.players)) bindAdmin(p.id, p.telegramUsername);
    save();
  }

  return { start, bindAdmin, isAdmin, isBanned, ban, unban, buildCaption, onMove, onFinished, onPost, onIllegal, onReview, listPlayers, adminAction };
};
