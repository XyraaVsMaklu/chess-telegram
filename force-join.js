// Wajib join channel sebelum bisa memakai Mini App catur.
// Bot (BOT_TOKEN) harus jadi ADMIN di channel tersebut.
const TOKEN = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '';
const CHANNEL = process.env.FORCE_JOIN_CHANNEL || '@Wolftzyajabro';
const PESAN = 'anda belum masuk di channel informasi update xrebeliounz, silahkan follow terlebih dahulu dan mencoba kembali';
const cache = new Map(); // id -> waktu kedaluwarsa

async function cek(id) {
  if (cache.get(id) > Date.now()) return 'join';
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/getChatMember?chat_id=${encodeURIComponent(CHANNEL)}&user_id=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(8000) });
    const d = await r.json();
    if (!d.ok) {
      if (/user not found|participant_id_invalid/i.test(d.description || '')) return 'belum';
      console.warn('[ForceJoin] gagal cek:', d.description);
      return 'error';
    }
    const m = d.result;
    const joined = ['creator', 'administrator', 'member'].includes(m.status) || (m.status === 'restricted' && m.is_member);
    if (!joined) { cache.delete(id); return 'belum'; }
    cache.set(id, Date.now() + 60000);
    return 'join';
  } catch (e) {
    console.warn('[ForceJoin] koneksi Telegram gagal:', e.name);
    return 'error';
  }
}

// true = request sudah ditolak
module.exports = async function forceJoin(user, res) {
  if (!user) return false; // rute publik (leaderboard)
  const hasil = await cek(String(user.id));
  if (hasil === 'join') return false;
  res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({
    code: 'NOT_JOINED',
    error: hasil === 'belum' ? PESAN : 'Pengecekan channel sedang gagal. Coba lagi sebentar.'
  }));
  return true;
};
