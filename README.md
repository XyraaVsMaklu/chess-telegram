# XREBELIOUNZ Chess Arena

Paket ini hanya berisi Chess Web App dan server API-nya. Bot Telegram utama, plugin bot, database MD/ORDER, cookies, dan token tidak disertakan.

## Isi paket
- `chess-server.js` — API game, autentikasi Telegram Mini App, leaderboard, dan analisis Stockfish.
- `chess-web/index.html` — antarmuka Chess Arena.
- `package.json` — dependensi minimal.
- `Dockerfile` — image Node.js + Stockfish.
- `render.yaml` — konfigurasi deploy Render.

## Deploy ke Render
1. Upload isi paket ini ke repository GitHub `chess-telegram`.
2. Di Render pilih **New > Blueprint** dan hubungkan repository tersebut.
3. Tambahkan environment variable `BOT_TOKEN` di pengaturan service Render. Isi dengan token bot Telegram yang digunakan bot utama; jangan taruh token di file atau GitHub.
4. Deploy dan tunggu sampai health check `/health` berhasil.
5. Salin URL HTTPS service Render.
6. Atur `CHESS_WEBAPP_URL` pada environment bot utama ke URL tersebut, lalu restart bot.

## Catatan
- Jangan menambahkan file ZIP proyek lengkap ke repository.
- Server menyimpan data game ke `database/chess-arena.json` saat runtime. Penyimpanan lokal Render Free dapat bersifat sementara; gunakan persistent storage atau database eksternal jika data pertandingan harus bertahan setelah restart/deploy.
- Stockfish dipasang melalui Dockerfile.
