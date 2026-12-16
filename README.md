# DeskFlow — Unlimited Personal Remote Desktop

An installable, zero-time-limit AnyDesk alternative for **macOS**, **Windows**, **Linux**, and **any Phone (iPhone & Android)** — no command-line needed once installed.

**Release status:** experimental. Existing GitHub installer assets are legacy
builds, not the new integrated Windows service installer. The integrated service
installer still requires publisher signing and live Windows acceptance tests.
A separate unsigned standard Windows build supports normal desktop control
with local UAC approval. Do not treat source publication or a successful package
build as a verified consumer release.

## License

DeskFlow's own source is licensed under the [MIT License](LICENSE), copyright
2026 prtk. Third-party dependencies retain their respective licenses and notices.
Publishing this licensed source does not certify its installers or transfer
third-party copyrights.

## Install on Mac, Windows, Linux & Phone

### 1. Desktop App (Mac / Windows / Linux)
- **GitHub Releases (all OSes)**: Push this repo to GitHub and trigger **Actions -> Build & Release DeskFlow Installers** (or push a tag like `v1.0.0`) to automatically generate:
  - **macOS**: `DeskFlow-*.dmg` (drag to Applications, works on Apple Silicon & Intel)
  - **Windows**: `DeskFlow Setup *.exe` assisted, publisher-signed installer.
    Windows builds require signing to be provisioned; no portable target is configured.
  - **Linux**: `DeskFlow-*.AppImage` and `.deb`
- **Local Mac Build**: Running `npm --prefix desktop run dist:mac` creates `desktop/dist/DeskFlow-1.0.0-arm64.dmg` (or `.zip`) directly on your Mac.
- **Personal-use Windows build (no system service)**: Run
  `npm --prefix desktop run dist:win:standard` to build an x64 setup EXE and ZIP
  in `desktop/dist/standard-windows/`. This separate package is unsigned and may
  trigger Windows security warnings; it does not change Windows trust, UAC, or
  the signed-service installer's checks. Setup installs for the current user
  without installing a SYSTEM service or changing firewall rules. Quit the old
  DeskFlow before installing, then open the new app and verify its version.
  Windows may ask for network access. Approve UAC prompts locally on the host;
  ordinary unelevated control cannot operate elevated apps. Do not use this
  package to upgrade or remove an integrated native-service installation.
  Install the updated build on both computers to receive both streaming fixes.
  When cross-building from macOS/Linux, first restore the target's optional input
  dependency with
  `npm --prefix desktop install --os=win32 --cpu=x64 --ignore-scripts --no-save`.
  The build fails if the Windows x64 native-input module is missing. Restore the
  development machine's dependencies afterward with
  `npm --prefix desktop install --ignore-scripts --no-save`.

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

## Remote control performance and Windows permissions

- **Auto** targets 60 FPS with adaptive resolution (up to 2560 pixels per dimension)
  and bitrate (up to 12 Mbps). Ultra/Max remain available for higher-resolution links.
- The viewer prefers H.264/VP8 over more expensive codecs and defaults to a single
  captured **Remote** cursor. **Instant** adds a local cursor, so both may be visible.
  The captured cursor necessarily arrives after network and video latency.
- Fullscreen session controls never steal the pointer from the remote desktop:
  pausing on the extreme bottom edge *peeks* a click-through bar (remote input
  keeps flowing underneath, so hovering the remote taskbar is unaffected), and
  only deliberately resting on the visible bar makes it interactive.
- Windows input travels directly from the host renderer to an isolated input
  process over a message port. Minimize, maximize, and native title-bar loops do
  not need Electron's UI thread to deliver mouse-up or subsequent input. The
  helper injects atomic Win32 `SendInput` events using cached physical monitor
  bounds, preserving button/key order.
- True Color prioritizes sharp text over the normal WebRTC video path using a
  software VP9 4:4:4 encoder at 30 FPS with an area-scaled bitrate that stays
  realtime-encodable. Encoder, network, and decoder queues are bounded; recovery
  keyframes are never dropped, so a congested link resumes instead of freezing.
  Use Auto when responsiveness matters more than maximum text sharpness.
  True Color capture is capped at the same 30 FPS as its encoder, with only one
  pending capture frame. Other presets request 15, 30, 60, or 120 FPS on both
  capture and sender; these are ceilings, not guarantees. Hardware, display
  refresh rate, and network capacity determine the delivered frame rate.
  Reconnects reapply the selected preset, and late capture requests cannot
  override a newer quality or display selection.
  Video bitrate settings are applied after SDP negotiation, with serialized
  parameter updates so quality changes do not modify read-only encoding state.
- **Restart as Admin** releases the LAN port and single-instance lock before
  elevation, and only quits after Windows reports the elevated launch. Elevation
  alone is not protected-desktop capture.
- An **experimental Windows native service** now implements desktop-aware
  capture and input using .NET/Win32. It runs a short-lived SYSTEM agent only for
  an authorized session, uses authenticated administrator-only local pipes, and
  forwards protected-desktop frames through the existing WebRTC video path.
  The Windows setup wizard is configured to install the service and its runtime
  after explicit consent, and Windows requests the app's administrator privileges
  through its manifest. No user-run PowerShell setup is required.
  Integrated Windows service releases require verified publisher signatures; no trusted integrated
  installer is available until publisher signing is provisioned.
  This first version targets
  **up to 10 FPS on protected desktops**, not lossless/60 FPS or AnyDesk parity.
  **Actual Windows UAC/OSK behavior still requires live acceptance testing.**
  See [native Windows setup, security limits, tests, and rollback](desktop/native/windows/README.md).
  Without that service, someone at the Windows PC must approve UAC locally.
  Do not disable UAC or secure desktop.

## Code signing policy

**Status: SignPath integration implemented; application submitted December 11,
2026, awaiting provider approval.**
No SignPath-signed DeskFlow release is currently available. Self-signed certificates
are not a substitute for trusted release signatures.

- Project owner, reviewer, and proposed signing approver:
  [pratik2542](https://github.com/pratik2542) (prtk).
- Windows releases must verify publisher trust for the native helper and final
  installer. The helper independently checks its signature before installing or
  removing the LocalSystem service; installation requires explicit consent.
- Signing credentials and installation keys must never be included in source or
  release payloads. Keep certificate private keys out of the repository.
- Each release needs review and explicit signing approval. Third-party binaries
  retain their upstream licenses; their signing eligibility must be agreed with
  SignPath rather than assumed.

### Preparing the free signing application

Follow the [SignPath Foundation conditions](https://signpath.org/terms) and
[application process](https://signpath.org/apply):

1. Review source ownership, dependency licenses/notices, and the files to be made
   public. Obtain the owner's explicit approval before changing repository
   visibility or uploading source/artifacts to SignPath.
2. Publish the MIT-licensed source and documented releases only after that
   approval. SignPath requires an actively maintained open-source project with
   an existing release; acceptance is not guaranteed.
3. Enable multi-factor authentication for repository and signing access, and
   confirm author/reviewer/approver roles with SignPath.
4. Obtain SignPath approval, organization/project identifiers, artifact policies,
   and its supported CI integration. Configure metadata restrictions for DeskFlow
   and version 1.0.14, including the native executable and assembly.
5. Integrate managed signing into the Windows build: sign/verify native artifacts
   before packaging, then sign/verify the app, uninstaller, and installer under
   the approved artifact policy. The integration uploads each signing input as a
   GitHub workflow artifact, invokes the pinned official SignPath action, waits
   for approval, and verifies the returned binary before packaging it. Unsigned,
   missing, or rejected results fail the build. Upstream `elevate.exe` must already
   have a trusted signature; DeskFlow does not submit it for re-signing.
6. After acceptance, add the required SignPath sponsorship attribution to this
   policy and download pages. Do not claim sponsorship before acceptance.
7. Run live Windows installation/uninstallation, portrait fullscreen input,
   performance, elevated-app, and protected UAC tests before publishing a release
   as ready for users.

### Privacy and network behavior

- Authorized remote sessions transmit screen content and input to the connected
  peer. LAN discovery advertises device information to the local network by
  default and can be disabled in Settings.
- Internet signaling uses the server configured by the user. That operator sees
  connection/registration information and signaling messages; fallback relay
  sends screen frames and input through that server. Use a trusted operator and
  secure transport; do not assume relay content is hidden from the operator.
- WebRTC uses Google and Cloudflare STUN servers by default to discover network
  addresses. Those services receive network requests and the originating IP
  address even though they do not carry screen frames. Consult
  [Google's privacy policy](https://policies.google.com/privacy) and
  [Cloudflare's privacy policy](https://www.cloudflare.com/privacypolicy/).
  A configured TURN provider may also relay traffic; its own policy applies.
- Device settings, saved desks, and authentication configuration are stored
  locally. The native bridge key is generated during installation and restricted
  to Windows administrators and SYSTEM; it is not shipped with the application.

This describes current behavior, not a guarantee of SignPath eligibility. Review
the disclosures and any required user controls with SignPath before submission.

### Configuring the managed Windows release

After SignPath accepts the project and its artifact policies, configure:

- GitHub repository secret `SIGNPATH_API_TOKEN`.
- Repository variables `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG`,
  `SIGNPATH_SIGNING_POLICY_SLUG`, and `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG`.
- An approved ZIP-root artifact configuration for the individually uploaded
  DeskFlow PE files, including the NSIS uninstaller and installer. Confirm Electron
  launcher eligibility and metadata restrictions with SignPath.

The workflow tests JavaScript on Linux and Windows, including the real Electron
input-port test on Windows and native protocol/layout tests with .NET 10.
It uses GitHub-hosted runners and Node 24. It discovers
`signtool.exe`, passes GitHub artifact-runtime credentials to the signing hooks,
and checks out the official SignPath action at a pinned revision. Its signing
job has read-only repository access; only a separate release job can publish.
The approved SignPath policy must require manual signing approval.

Windows installers are not attached to a tagged release unless
`DESKFLOW_WINDOWS_ACCEPTANCE_TAG` equals that exact tag (for example `v1.0.14`).
Set it **only after** the matching signed build passes the documented live
Windows acceptance checks. Workflow artifacts are test inputs/results, not
evidence of working UAC capture. Signing-input artifacts expire after one day.
No SignPath request can run until the required project configuration is present.

## Developer Commands

```bash
npm test                     # Run all server, crypto, and protocol tests
npm run start:app            # Run desktop app in dev mode
npm run start:server         # Run signaling + mobile PWA server locally
npm --prefix desktop run dist:mac   # Build macOS .dmg & .zip installer
npm --prefix desktop run dist:win:standard # Unsigned Windows x64, local UAC only
```
