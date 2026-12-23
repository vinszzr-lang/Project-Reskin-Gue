#!/data/data/com.termux/files/usr/bin/bash
set -e

echo "========================================="
echo "  Termux Panel Installer (Node.js v20)   "
echo "========================================="

pkg update -y
pkg install -y git

# Install Node.js (prefer nodejs-lts which is v20+ on Termux)
if ! command -v node >/dev/null 2>&1; then
  echo "[*] Installing Node.js LTS..."
  pkg install -y nodejs-lts || pkg install -y nodejs
else
  echo "[*] Node.js already installed: $(node -v)"
fi

echo "[*] Installing panel dependencies..."
npm install --no-audit --no-fund

echo ""
echo "========================================="
echo "  Selesai! Jalankan panel dengan:        "
echo "  npm start                              "
echo "========================================="
