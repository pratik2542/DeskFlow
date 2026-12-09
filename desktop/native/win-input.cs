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

  static void Init() {
    bool ok = false;
    try { ok = SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch { ok = false; }
    if (!ok) {
      try { SetProcessDPIAware(); } catch {}
    }
  }

  static void Move(int x, int y) {
    SetCursorPos(x, y);
  }

  static void MouseBtn(int x, int y, int btn, bool down) {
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

  static void Wheel(int dx, int dy) {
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

  static bool IsExtended(byte vk) {
    return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C || vk == 0xA3 || vk == 0xA5;
  }

  static void Key(byte vk, bool down) {
    ushort scan = (ushort)MapVirtualKey(vk, 0);
    uint flags = down ? 0u : 0x0002u;
    if (IsExtended(vk)) flags |= 0x0001u;
    INPUT[] inp = new INPUT[1];
    inp[0].type = 1;
    inp[0].U.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags };
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void Main(string[] args) {
    Init();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      line = line.Trim();
      if (line.Length == 0) continue;
      string[] p = line.Split(' ');
      if (p.Length == 0 || p[0].Length == 0) continue;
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
