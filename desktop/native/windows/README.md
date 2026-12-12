# Windows native host (experimental)

This .NET 10 / Win32 implementation adds a LocalSystem broker and a
short-lived SYSTEM agent in the active console session. It is not a replacement
for the existing WebRTC host and does not promise AnyDesk-equivalent performance.

The agent attaches its input and capture threads to the active Windows input
desktop. Ordinary video remains on the existing capture path. On a non-Default
desktop (including protected UAC), JPEG frames are cropped to the selected
physical monitor and replace the WebRTC sender track through a canvas stream.
Input uses native `SendInput` on the active desktop.

## Requirements and current limits

- Windows 10/11 x64, with a logged-in user at the **active console**.
- End users need only the signed Windows installer; it includes the runtime
  and service. No SDK, PowerShell script, key creation, or policy change.
- Windows requests administrator approval for the matching DeskFlow app through
  its manifest. An unelevated app
  intentionally cannot open this service. A signed UIAccess client and an
  unelevated consent broker are not implemented.
- Protected-desktop capture targets up to 10 FPS, JPEG quality 85. It is not
  lossless or a 60/120 FPS native encoder. Ordinary video quality is unchanged.
- Virtual desktops above 32 megapixels are rejected explicitly.
- Choose the monitor before opening UAC; changing monitors during protected
  capture is intentionally disabled.
- RDP, multiple concurrent Windows logon sessions, pre-login unattended access,
  service upgrades while connected, and ARM64 are not supported in this version.
- The source compiles on macOS, but actual Windows UAC/OSK behavior is **not yet
  validated**. Do not deploy this privileged experimental build unattended.

## User installation

The Windows setup wizard installs the app and native service together:

1. Run the publisher-signed installer and approve Windows' administrator prompt.
2. Read and explicitly approve the **Windows remote control service** page.
3. Setup installs/starts the service, creates its protected key locally, verifies
   an authenticated health probe, and
   reports any failure. It does not report successful completion if service
   installation fails.
4. Open DeskFlow normally. Its manifest requests the privileges required by the
   current local broker. This version still requires approval when launching
   the host app; a normal-user consent broker is not implemented.
5. Remove DeskFlow through Windows **Installed apps** to remove the service,
   native binaries, local key, and firewall rule.

The setup helper calls Windows service APIs through the Windows service manager
and verifies its own publisher signature with `WinVerifyTrust` before any
installation/removal. It does not execute a downloaded PowerShell script.
Silent installation is intentionally disabled until a separately authorized
enterprise deployment flow exists.

**A trusted release cannot currently be produced here:** SignPath has not yet
approved/configured the project, and no local publisher certificate is available.
Older 1.0.13 app/service ZIPs are
developer test packages, not this integrated installer. Do not use them to
work around an unsigned-download warning.

## Publisher build and tests on Windows

Building a Windows release is the publisher's responsibility, not the end
user's. Provision a trusted code-signing certificate/private key in the build
account's Windows certificate store using your approved signing process.
Do not commit/export its private key or create an ad-hoc trust exception.

Configure these build-account environment variables:

- `DESKFLOW_SIGNTOOL`: absolute path to the Windows SDK `signtool.exe`.
- `DESKFLOW_CERT_SHA1`: certificate-store thumbprint of the publisher identity.

Then, from the desktop project:

```text
npm run dist:win
```

The command tests/publishes the native service, signs its executable and managed
assembly, bundles its self-contained runtime, and builds/signs an all-users
NSIS wizard, app, and uninstaller. Every signing call is followed by Windows
trust verification. Missing credentials or invalid trust **fail the release**;
there is no unsigned fallback. Certificates used for development tests are
not a consumer release-signing solution.

The repository's Windows CI uses managed SignPath signing, not a local
certificate. See the root [code signing policy](../../../README.md#code-signing-policy)
for required project approval, GitHub configuration, artifact restrictions, and
the live-acceptance release gate. Native binaries are signed before they are
packaged; the app, NSIS uninstaller, and installer use the same verified signing
hook. The hook uploads provenance artifacts through GitHub and invokes the pinned
official SignPath action. Without approval/configuration it deliberately fails.
This integration has not yet been exercised against an approved SignPath project.
Do not upload a PFX or key into the repository to make a job pass.

For native development only, in this directory:

Open PowerShell in this directory (no elevation needed to build):

```powershell
dotnet --version
.\build.ps1
```

Use the .NET 10 SDK. If scripts are blocked by your organization's policy, do
not bypass it; review the scripts and use an approved execution method.
The equivalent build command is:

```powershell
dotnet run --project .\tests\NativeHost.Tests.csproj -c Release
dotnet publish .\DeskFlow.NativeHost.csproj -c Release -r win-x64 --self-contained true -o .\publish -p:DebugType=None -p:DebugSymbols=false
```

The test executable also runs on macOS for packet bounds/truncation, HMAC proofs,
and native struct layout; none of those tests demonstrate working UAC capture.

## Service installation boundary

The integrated installer installs an automatically started **LocalSystem** service named
`DeskFlowNativeHost` under `%ProgramFiles%\DeskFlowNativeHost`. Installation
requires explicit confirmation. The existing app's inbound firewall rule is
configured by setup. No UAC change, new service network listener, or remote
credential is created.

The installer generates a fresh 32-byte local bridge key. Both the directory
and key are restricted to SYSTEM and Administrators. Never copy or share this
key, include it in a build, or paste it into logs.

The matching desktop app contains the native-service bridge; installing this
service alone does not retrofit older DeskFlow builds. Reconnect using the
matching app and use Auto first.

## Live acceptance checks (someone must remain at the Windows PC)

1. A standard, unelevated PowerShell running
   `& "$env:ProgramFiles\DeskFlowNativeHost\DeskFlow.NativeHost.exe" --probe`
   must be denied. Do not grant the service to Users/Everyone to work around it.
2. The same probe in elevated PowerShell must print `ok: true` and a console
   session identifier. This checks IPC only, not desktop capture.
3. With the matching app elevated and a remote session authorized, open Windows
   on-screen keyboard. Verify clicks type in a harmless local Notepad window.
4. Open a harmless UAC prompt locally, such as requesting Notepad to run as
   administrator. The remote viewer must show the protected prompt with a
   **Protected Windows desktop** notice. First test **No/Cancel** remotely.
   Do not enter credentials or approve a real installer merely to test capture.
5. After closing the prompt, ordinary video and pointer coordinates must
   recover, including top/bottom edges on the portrait monitor.
6. Repeat in True Color. The viewer should temporarily use native protected
   capture, then return to True Color.
7. Disconnect while holding a mouse button or modifier. Verify it releases.
   Stop the service and close the app as separate failure tests. A service
   error must be shown, not silently reported as successful native control.
8. Rejected remote sessions must not start an agent. The SYSTEM agent should
   disappear after the last authorized session closes.

Record which check failed and the exact message. Do not claim completion based
only on the probe or JavaScript tests.

## Security/lifecycle boundary

- A local byte-mode named pipe rejects network clients. Its protected DACL
  permits only SYSTEM/elevated Administrators. The service additionally checks
  the client's administrator token and active console session.
- Client and service exchange domain-separated HMAC proofs using the local
  protected key. The client sends no input and accepts no frames until the
  server authenticates; a fake pre-created service pipe cannot impersonate it.
- The per-session agent has a random SYSTEM-only pipe, and both ends verify
  the connecting process ID. Its command line is fixed, not client-supplied.
- No agent is launched for a health probe. The app starts the service bridge
  only after its existing remote authentication/interactive approval.
- Frame sizes and queues are bounded. Input commands are whitelisted, with
  no shell execution, file browsing, or arbitrary process launching.
- Pipe closure, heartbeat loss, console-session changes, and service stop end
  the agent. Graceful shutdown releases injected inputs before exiting; a
  kill-on-close job bounds agent lifetime if orderly shutdown fails.
- A protected capture stall longer than three seconds closes the native
  connection. The viewer reports the failure and the host blocks blind input
  until the session is reconnected.
- This initial boundary deliberately trusts elevated local administrators.
  Supporting ordinary-user clients safely requires additional design and
  Windows validation, not weakening the pipe ACL.

## Stop / rollback

In elevated PowerShell, stop native control immediately:

```powershell
Stop-Service DeskFlowNativeHost
```

To remove the service, native binaries, and local bridge key, uninstall DeskFlow
through Windows **Installed apps**. If removing the service fails, uninstall
stops and preserves the app's recovery files instead of leaving an invisible
privileged service behind. A failed upgrade leaves the old service stopped and
reports the error; retry a trusted installer to repair it.

Ordinary DeskFlow sharing does not depend on the service. When unavailable,
the app shows a warning and uses the existing normal-desktop input driver;
protected UAC capture/control is then unavailable.

Service failures are recorded in **Event Viewer > Windows Logs > Application**
under `DeskFlowNativeHost`. App diagnostics use `[NativeHost]` and `[Host]`.
Logs must not include typed text, screenshots, or the bridge key.
