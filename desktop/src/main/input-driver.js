'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { resolveKey } = require('../common/keymap');

/**
 * Cross-platform low-latency input injector.
 * - macOS: persistent compiled Swift CoreGraphics (CGEvent) daemon
 * - Windows: persistent PowerShell + compiled C# user32.dll SendInput daemon
 * - Linux: persistent xdotool stdin daemon (or ydotool on Wayland)
 */
class InputDriver {
  constructor() {
    this.platform = process.platform;
    this.proc = null;
    this.pressedButtons = new Set();
    this.pressedKeys = new Set();
    this.lastPos = { x: 0, y: 0 };
    this.pendingPermResolvers = [];
  }

  getNativeBinaryPath(name) {
    const devPath = path.resolve(__dirname, '..', '..', 'native', 'bin', name);
    if (fs.existsSync(devPath)) return devPath;
    if (process.resourcesPath) {
      const prodPath = path.join(process.resourcesPath, 'native', 'bin', name);
      if (fs.existsSync(prodPath)) return prodPath;
    }
    return devPath;
  }

  start() {
    if (this.proc) return;

    if (this.platform === 'darwin') {
      const bin = this.getNativeBinaryPath('mac-input');
      if (!fs.existsSync(bin)) {
        console.warn('[InputDriver] mac-input binary missing. Run npm run build:native');
        return;
      }
      this.proc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdoutBuf = '';
      this.proc.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line);
            while (this.pendingPermResolvers.length > 0) {
              this.pendingPermResolvers.shift()(parsed);
            }
          } catch {
            // ignore
          }
        }
      });
    } else if (this.platform === 'win32') {
      const winBin = this.getNativeBinaryPath('win-input.exe');
      if (fs.existsSync(winBin)) {
        this.proc = spawn(winBin, [], {
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        });
        if (this.proc.stderr) {
          this.proc.stderr.on('data', (d) => {
            const text = d.toString('utf8').trim();
            if (text) console.warn('[InputDriver/win-input]', text);
          });
        }
      } else {
        const psScript = `
$ErrorActionPreference = 'Continue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DeskFlowWinInput {
  [StructLayout(LayoutKind.Sequential)]
  struct INPUT {
    public uint type;
    public InputUnion U;
  }
  [StructLayout(LayoutKind.Explicit)]
  struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct HARDWAREINPUT {
    public uint uMsg;
    public ushort wParamL;
    public ushort wParamH;
  }

  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint uCode, uint uMapType);

  public static void Init() {
    bool ok = false;
    try { ok = SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch { ok = false; }
    if (!ok) {
      try { SetProcessDPIAware(); } catch {}
    }
  }

  public static void Move(int x, int y) {
    SetCursorPos(x, y);
  }

  public static void MouseBtn(int x, int y, int btn, bool down) {
    SetCursorPos(x, y);
    uint flag = 0;
    if (btn == 0) flag = down ? 0x0002u : 0x0004u;
    else if (btn == 2) flag = down ? 0x0008u : 0x0010u;
    else flag = down ? 0x0020u : 0x0040u;

    INPUT[] inp = new INPUT[1];
    inp[0].type = 0;
    inp[0].U.mi = new MOUSEINPUT { dwFlags = flag };
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void Wheel(int dx, int dy) {
    if (dy != 0) {
      INPUT[] inp = new INPUT[1];
      inp[0].type = 0;
      inp[0].U.mi = new MOUSEINPUT { dwFlags = 0x0800u, mouseData = unchecked((uint)dy) };
      SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }
    if (dx != 0) {
      INPUT[] inp = new INPUT[1];
      inp[0].type = 0;
      inp[0].U.mi = new MOUSEINPUT { dwFlags = 0x1000u, mouseData = unchecked((uint)dx) };
      SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }
  }

  private static bool IsExtended(byte vk) {
    return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C || vk == 0xA3 || vk == 0xA5;
  }

  public static void Key(byte vk, bool down) {
    ushort scan = (ushort)MapVirtualKey(vk, 0);
    uint flags = down ? 0u : 0x0002u;
    if (IsExtended(vk)) flags |= 0x0001u;
    INPUT[] inp = new INPUT[1];
    inp[0].type = 1;
    inp[0].U.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags };
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void Run() {
    Init();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      if (line.Length == 0) continue;
      string[] p = line.Split(' ');
      char cmd = p[0][0];
      if (cmd == 'M' && p.Length >= 3) {
        int x, y;
        if (int.TryParse(p[1], out x) && int.TryParse(p[2], out y)) Move(x, y);
      } else if (cmd == 'B' && p.Length >= 5) {
        int x, y, btn;
        if (int.TryParse(p[1], out x) && int.TryParse(p[2], out y) && int.TryParse(p[3], out btn)) {
          MouseBtn(x, y, btn, p[4] == "1");
        }
      } else if (cmd == 'W' && p.Length >= 3) {
        int dx, dy;
        if (int.TryParse(p[1], out dx) && int.TryParse(p[2], out dy)) Wheel(dx, dy);
      } else if (cmd == 'K' && p.Length >= 3) {
        int vk;
        if (int.TryParse(p[1], out vk)) Key((byte)vk, p[2] == "1");
      }
    }
  }
}
"@
[DeskFlowWinInput]::Run()
`;
      const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
      const psExe = process.env.SystemRoot
        ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        : 'powershell.exe';
      this.proc = spawn(
        psExe,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        {
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        }
      );
        if (this.proc.stderr) {
          this.proc.stderr.on('data', (d) => {
            const text = d.toString('utf8').trim();
            if (text) console.warn('[InputDriver/win32]', text);
          });
        }
      }
    } else {
      // Linux: persistent xdotool stdin loop
      this.proc = spawn('xdotool', ['-'], { stdio: ['pipe', 'ignore', 'pipe'] });
    }

    if (this.proc) {
      this.proc.on('exit', () => {
        this.proc = null;
      });
      this.proc.on('error', (err) => {
        console.warn('[InputDriver] Process error:', err.message);
        this.proc = null;
      });
    }
  }

  writeLine(line) {
    if (!this.proc) this.start();
    if (!this.proc || !this.proc.stdin || !this.proc.stdin.writable) return false;
    try {
      this.proc.stdin.write(line + '\n');
      return true;
    } catch {
      return false;
    }
  }

  checkAccessibility(prompt = false) {
    if (this.platform !== 'darwin') return Promise.resolve({ accessibility: true });
    if (!this.proc) this.start();
    if (!this.proc) return Promise.resolve({ accessibility: false });

    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ accessibility: false }), 1500);
      this.pendingPermResolvers.push((res) => {
        clearTimeout(timer);
        resolve(res);
      });
      this.writeLine(JSON.stringify({ t: prompt ? 'prompt_perm' : 'check_perm' }));
    });
  }

  moveMouse(x, y) {
    const rx = Math.round(x);
    const ry = Math.round(y);
    this.lastPos = { x: rx, y: ry };
    if (this.platform === 'darwin') {
      const drag = this.pressedButtons.size > 0;
      const btn = drag ? Array.from(this.pressedButtons)[0] : 0;
      this.writeLine(JSON.stringify({ t: 'move', x: rx, y: ry, drag, btn }));
    } else if (this.platform === 'win32') {
      this.writeLine(`M ${rx} ${ry}`);
    } else {
      this.writeLine(`mousemove ${rx} ${ry}`);
    }
  }

  mouseButton(x, y, button = 0, down = true) {
    const rx = Math.round(x);
    const ry = Math.round(y);
    this.lastPos = { x: rx, y: ry };
    if (down) this.pressedButtons.add(button);
    else this.pressedButtons.delete(button);

    if (this.platform === 'darwin') {
      this.writeLine(JSON.stringify({ t: down ? 'down' : 'up', x: rx, y: ry, btn: button }));
    } else if (this.platform === 'win32') {
      this.writeLine(`B ${rx} ${ry} ${button} ${down ? '1' : '0'}`);
    } else {
      const xBtn = button === 2 ? 3 : button === 1 ? 2 : 1;
      this.writeLine(`mousemove ${rx} ${ry}`);
      this.writeLine(`${down ? 'mousedown' : 'mouseup'} ${xBtn}`);
    }
  }

  wheel(dx, dy) {
    const rdx = Math.round(dx || 0);
    const rdy = Math.round(dy || 0);
    if (rdx === 0 && rdy === 0) return;

    if (this.platform === 'darwin') {
      // Browser deltaY > 0 means scroll down; macOS CGEvent pixel wheel1 < 0 scrolls down
      this.writeLine(JSON.stringify({ t: 'wheel', dx: -rdx, dy: -rdy }));
    } else if (this.platform === 'win32') {
      // Win32 mouse_event wheel: +120 scrolls up, -120 scrolls down
      const winDy = rdy !== 0 ? Math.sign(-rdy) * Math.max(40, Math.min(240, Math.abs(rdy))) : 0;
      const winDx = rdx !== 0 ? Math.sign(rdx) * Math.max(40, Math.min(240, Math.abs(rdx))) : 0;
      this.writeLine(`W ${winDx} ${winDy}`);
    } else {
      if (rdy !== 0) {
        this.writeLine(`click ${rdy > 0 ? 5 : 4}`);
      }
      if (rdx !== 0) {
        this.writeLine(`click ${rdx > 0 ? 7 : 6}`);
      }
    }
  }

  keyEvent({ code, down, mods = [], key }) {
    const mapped = resolveKey(code, this.platform);
    if (mapped === null || mapped === undefined) {
      // Fallback for international unicode characters on keydown
      if (down && key && key.length === 1 && this.platform === 'darwin') {
        this.writeLine(JSON.stringify({ t: 'text', text: key }));
      }
      return;
    }

    if (down) this.pressedKeys.add(code);
    else this.pressedKeys.delete(code);

    if (this.platform === 'darwin') {
      this.writeLine(JSON.stringify({ t: 'key', code: mapped, down: Boolean(down), mods }));
    } else if (this.platform === 'win32') {
      this.writeLine(`K ${mapped} ${down ? '1' : '0'}`);
    } else {
      this.writeLine(`${down ? 'keydown' : 'keyup'} ${mapped}`);
    }
  }

  releaseAll() {
    for (const btn of Array.from(this.pressedButtons)) {
      this.mouseButton(this.lastPos.x, this.lastPos.y, btn, false);
    }
    for (const code of Array.from(this.pressedKeys)) {
      this.keyEvent({ code, down: false, mods: [] });
    }
    if (this.platform === 'darwin') {
      this.writeLine(JSON.stringify({ t: 'release_all' }));
    }
  }

  stop() {
    this.releaseAll();
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }
}

module.exports = { InputDriver };
