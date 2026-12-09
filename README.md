# DeskFlow — Unlimited Personal Remote Desktop

An installable, zero-time-limit AnyDesk alternative for **macOS**, **Windows**, **Linux**, and **any Phone (iPhone & Android)** — no command-line needed once installed.

## Install on Mac, Windows, Linux & Phone

### 1. Desktop App (Mac / Windows / Linux)
- **GitHub Releases (all OSes)**: Push this repo to GitHub and trigger **Actions -> Build & Release DeskFlow Installers** (or push a tag like `v1.0.0`) to automatically generate:
  - **macOS**: `DeskFlow-*.dmg` (drag to Applications, works on Apple Silicon & Intel)
  - **Windows**: `DeskFlow Setup *.exe` installer + portable `.exe`
  - **Linux**: `DeskFlow-*.AppImage` and `.deb`
- **Local Mac Build**: Running `npm --prefix desktop run dist:mac` creates `desktop/dist/DeskFlow-1.0.0-arm64.dmg` (or `.zip`) directly on your Mac.

### 2. Any Phone or Tablet (iPhone & Android — No App Store Required)
DeskFlow includes an installable **Mobile & Web PWA** (`server/public/`) served automatically by both:
- **Home Wi-Fi (LAN)**: Open the **Phone / Browser URL** shown in your Desktop DeskFlow window (e.g. `http://192.168.1.42:47770`) on iPhone Safari or Android Chrome, then tap **Add to Home Screen** / **Install App**.
- **Anywhere Over the Internet**: Open your hosted Signaling Server URL (`https://your-deskflow.onrender.com`) on your phone and tap **Add to Home Screen** / **Install App**.
  - Supports **Trackpad Mode** (slide to move cursor, tap to click, 2-finger tap for right-click, 2-finger scroll), **Direct Tap**, **Zoom**, **Phone Keyboard**, and `Ctrl/Cmd/Alt/Esc/Tab/Arrow` quick keys.

---

## Connecting From Outside Your Home (1-Click Cloud Signaling)

When both computers are on the same home Wi-Fi, **no server is needed** — they auto-discover each other under **Same Network (LAN)**.

To connect from anywhere else (travel, mobile data, work):
1. Deploy the signaling server with 1 click on **Render.com** (uses [render.yaml](render.yaml)), **Fly.io** (uses [fly.toml](fly.toml)), or Docker ([server/Dockerfile](server/Dockerfile)).
2. Open **Settings** in DeskFlow on your computers and paste your `wss://your-app.onrender.com` URL (and secret if set).
3. Enable **Unattended Access** + **Start DeskFlow automatically when computer boots** on your home PC.

---

## Developer Commands

```bash
npm test                     # Run all server, crypto, and protocol tests
npm run start:app            # Run desktop app in dev mode
npm run start:server         # Run signaling + mobile PWA server locally
npm --prefix desktop run dist:mac   # Build macOS .dmg & .zip installer
```
