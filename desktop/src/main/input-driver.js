'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { resolveKey } = require('../common/keymap');

const EXTENDED_WIN_VKS = new Set([
  0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28,
  0x2d, 0x2e, 0x5b, 0x5c, 0xa3, 0xa5,
]);

/**
 * Cross-platform low-latency input injector.
 * - Windows: Win32 SendInput via koffi (with PowerShell fallback)
 * - macOS: persistent compiled Swift CoreGraphics (CGEvent) daemon
 * - Linux: persistent xdotool stdin daemon
 */
class InputDriver {
  constructor() {
    this.platform = process.platform;
    this.proc = null;
    this.winApi = null;
    this.pressedButtons = new Set();
    this.pressedKeys = new Set();
    this.lastPos = { x: 0, y: 0 };
    this.pendingPermResolvers = [];
    this.winInputBlocked = false;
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

  initWindowsKoffi() {
    if (this.winApi) return true;
    try {
      const koffi = require('koffi');
      const user32 = koffi.load('user32.dll');
      const SetProcessDPIAware = user32.func('bool __stdcall SetProcessDPIAware()');
      let SetProcessDpiAwarenessContext = null;
      try {
        SetProcessDpiAwarenessContext = user32.func('bool __stdcall SetProcessDpiAwarenessContext(intptr_t value)');
      } catch {
        SetProcessDpiAwarenessContext = null;
      }

      const MapVirtualKeyA = user32.func('uint32_t __stdcall MapVirtualKeyA(uint32_t uCode, uint32_t uMapType)');
      const GetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int index)');
      const MouseInput = koffi.struct('DeskFlowMouseInput', {
        dx: 'int32_t', dy: 'int32_t', mouseData: 'uint32_t',
        dwFlags: 'uint32_t', time: 'uint32_t', dwExtraInfo: 'uintptr_t',
      });
      const KeyboardInput = koffi.struct('DeskFlowKeyboardInput', {
        wVk: 'uint16_t', wScan: 'uint16_t', dwFlags: 'uint32_t',
        time: 'uint32_t', dwExtraInfo: 'uintptr_t',
      });
      const Input = koffi.struct('DeskFlowInput', {
        type: 'uint32_t',
        data: koffi.union({ mouse: MouseInput, keyboard: KeyboardInput }),
      });
      const SendInput = user32.func(
        'uint32_t __stdcall SendInput(uint32_t count, const DeskFlowInput *inputs, int size)'
      );

      let dpiOk = false;
      if (SetProcessDpiAwarenessContext) {
        try {
          dpiOk = Boolean(SetProcessDpiAwarenessContext(-4));
        } catch {
          dpiOk = false;
        }
      }
      if (!dpiOk) {
        try {
          SetProcessDPIAware();
        } catch {
          // ignore
        }
      }
      const SetThreadDpiAwarenessContext = user32.func(
        'intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t value)'
      );
      if (!SetThreadDpiAwarenessContext(-4)) {
        console.warn('[InputDriver] Could not enable per-monitor DPI awareness on the input thread');
      }

      this.winApi = {
        MapVirtualKeyA, GetSystemMetrics,
        SendInput, inputSize: koffi.sizeof(Input),
      };
      console.log('[InputDriver] Windows direct user32.dll FFI ready');
      return true;
    } catch (err) {
      console.warn('[InputDriver] koffi init failed, falling back to PowerShell:', err.message);
      this.winApi = null;
      return false;
    }
  }

  start() {
    if (this.platform === 'win32') {
      if (this.initWindowsKoffi()) return;
    }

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
      const psScript = `
$ErrorActionPreference = 'Continue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DeskFlowWinInput {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
  public static void Run() {
    bool ok = false;
    try { ok = SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch { ok = false; }
    if (!ok) { try { SetProcessDPIAware(); } catch {} }
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      line = line.Trim();
      if (line.Length == 0) continue;
      string[] p = line.Split(' ');
      if (p.Length == 0 || p[0].Length == 0) continue;
      char cmd = p[0][0];
      if (cmd == 'M' && p.Length >= 3) {
        int x, y; if (int.TryParse(p[1], out x) && int.TryParse(p[2], out y)) SetCursorPos(x, y);
      } else if (cmd == 'B' && p.Length >= 5) {
        int x, y, b;
        if (int.TryParse(p[1], out x) && int.TryParse(p[2], out y) && int.TryParse(p[3], out b)) {
          SetCursorPos(x, y);
          bool down = p[4] == "1";
          uint f = b == 0 ? (down ? 2u : 4u) : (b == 2 ? (down ? 8u : 16u) : (down ? 32u : 64u));
          mouse_event(f, 0, 0, 0, UIntPtr.Zero);
        }
      } else if (cmd == 'W' && p.Length >= 3) {
        int dx, dy;
        if (int.TryParse(p[1], out dx) && int.TryParse(p[2], out dy)) {
          if (dy != 0) mouse_event(0x0800u, 0, 0, unchecked((uint)dy), UIntPtr.Zero);
          if (dx != 0) mouse_event(0x1000u, 0, 0, unchecked((uint)dx), UIntPtr.Zero);
        }
      } else if (cmd == 'K' && p.Length >= 3) {
        int vk;
        if (int.TryParse(p[1], out vk)) {
          byte sc = (byte)MapVirtualKey((uint)vk, 0);
          uint fl = p[2] == "1" ? 0u : 2u;
          keybd_event((byte)vk, sc, fl, UIntPtr.Zero);
        }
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
    if (this.platform === 'win32' && this.winApi) {
      this.sendWindowsMouse(0, rx, ry);
      return;
    }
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

    if (this.platform === 'win32' && this.winApi) {
      let flag = 0;
      if (button === 0) flag = down ? 0x0002 : 0x0004;
      else if (button === 2) flag = down ? 0x0008 : 0x0010;
      else flag = down ? 0x0020 : 0x0040;
      this.sendWindowsMouse(flag, rx, ry);
      return;
    }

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

    if (this.platform === 'win32' && this.winApi) {
      if (rdy !== 0) {
        const winDy = Math.sign(-rdy) * Math.max(60, Math.min(240, Math.abs(rdy)));
        this.sendWindowsMouse(0x0800, null, null, winDy >>> 0);
      }
      if (rdx !== 0) {
        const winDx = Math.sign(rdx) * Math.max(60, Math.min(240, Math.abs(rdx)));
        this.sendWindowsMouse(0x1000, null, null, winDx >>> 0);
      }
      return;
    }

    if (this.platform === 'darwin') {
      this.writeLine(JSON.stringify({ t: 'wheel', dx: -rdx, dy: -rdy }));
    } else if (this.platform === 'win32') {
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
      if (down && key && key.length === 1 && this.platform === 'darwin') {
        this.writeLine(JSON.stringify({ t: 'text', text: key }));
      }
      return;
    }

    if (down) this.pressedKeys.add(code);
    else this.pressedKeys.delete(code);

    if (this.platform === 'win32' && this.winApi) {
      const vk = mapped & 0xff;
      const scan = this.winApi.MapVirtualKeyA(vk, 0) & 0xff;
      let flags = down ? 0 : 0x0002;
      if (EXTENDED_WIN_VKS.has(vk)) flags |= 0x0001;
      this.sendWindowsInputs([{
        type: 1,
        data: { keyboard: { wVk: vk, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
      }]);
      return;
    }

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

  sendWindowsInputs(inputs) {
    const sent = this.winApi.SendInput(inputs.length, inputs, this.winApi.inputSize);
    if (sent !== inputs.length) {
      if (!this.winInputBlocked) {
        console.error('[InputDriver] Windows blocked input injection. Elevated apps require DeskFlow to run as Administrator; protected UAC desktops are not supported.');
      }
      this.winInputBlocked = true;
    } else {
      this.winInputBlocked = false;
    }
  }

  sendWindowsMouse(flags, x, y, mouseData = 0) {
    let dx = 0;
    let dy = 0;
    if (x !== null && y !== null) {
      const left = this.winApi.GetSystemMetrics(76);
      const top = this.winApi.GetSystemMetrics(77);
      const width = this.winApi.GetSystemMetrics(78);
      const height = this.winApi.GetSystemMetrics(79);
      if (width <= 0 || height <= 0) {
        console.error('[InputDriver] Windows returned invalid virtual desktop dimensions');
        return;
      }
      dx = Math.min(65535, Math.max(0, Math.floor((x - left + 0.5) * 65536 / width)));
      dy = Math.min(65535, Math.max(0, Math.floor((y - top + 0.5) * 65536 / height)));
      flags |= 0x0001 | 0x8000 | 0x4000;
    }
    this.sendWindowsInputs([{
      type: 0,
      data: { mouse: { dx, dy, mouseData, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
    }]);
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
