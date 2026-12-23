# Termux Panel (Pterodactyl-Style)

Controller web ringan mirip Pterodactyl Panel untuk Termux. Bisa menjalankan project **Node.js (v20)**, kontrol **Start / Restart / Stop**, **Terminal Log asli (real-time)**, ubah **Start Command** bebas (default `npm start` + auto `npm install` jika `node_modules` belum ada), dan akses lewat **localhost** atau **IP WiFi**.

## Fitur Utama
- **First-Time Setup:** Pertama kali buka web, langsung diminta bikin Username & Password Admin.
- **Create Project:** Bikin project baru, pilih runtime Node.js.
- **Kontrol Lengkap:** Start, Restart, Stop.
- **Real-Time Terminal:** Log stdout/stderr asli + bisa kirim input stdin.
- **Auto Install Dependency:** Saat Start dengan `npm start`, jika `package.json` ada dan `node_modules` belum ada, otomatis menjalankan `npm install` dulu.
- **Custom Start Command:** Bebas ganti perintah start (contoh: `npm start`, `node index.js`, `node app.js`).
- **Upload ZIP / File:** Bisa upload file `.zip` project bot langsung dari web (otomatis ekstrak).
- **Tanpa Native Build:** Tidak butuh `node-pty`, `sqlite3`, `python`, atau `clang`. Ringan & anti-error di Termux!

## Cara Pasang di Termux (via GitHub)
1. Upload seluruh isi folder ini ke repository GitHub kamu.
2. Buka Termux, lalu jalankan:
```bash
pkg update && pkg install -y git nodejs-lts
git clone https://github.com/USERNAME/REPO_KAMU.git
cd REPO_KAMU
bash install.sh
npm start
```
3. Buka browser di HP atau device lain satu jaringan WiFi:
   - Lokal: `http://localhost:3000`
   - WiFi: lihat alamat `http://192.168.x.x:3000` yang muncul di terminal Termux saat `npm start`.

## Catatan
- Data admin tersimpan di `data/config.json` (password di-hash dengan bcrypt).
- Semua folder project tersimpan di `projects/<id-project>/`.
- Kamu juga bisa menaruh file bot langsung ke folder `projects/<id-project>/` via Termux CLI.

## File Manager (Update)
- Masuk ke folder dengan menekan nama folder.
- Tombol `../` kembali ke folder induk.
- Centang satu atau beberapa file **dan/atau folder**, atau gunakan `Pilih Semua` untuk memilih seluruh item pada folder yang sedang dibuka.
- `Hapus Terpilih` menghapus item yang dicentang; folder akan dihapus beserta seluruh isinya (dengan konfirmasi).
- `Move ../` memindahkan item yang dicentang ke folder induk. Jika yang dipilih folder, folder dipindahkan sebagai satu folder utuh beserta seluruh isi dan subfoldernya (dengan konfirmasi).
