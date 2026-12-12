using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.ComponentModel;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;

namespace DeskFlow.NativeHost;

internal static class DesktopAgent
{
    internal static async Task RunAsync(string pipeName, uint parentPid)
    {
        using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
        using var stop = new CancellationTokenSource();
        stop.CancelAfter(TimeSpan.FromSeconds(5));
        await pipe.ConnectAsync(stop.Token);
        Native.Check(Native.GetNamedPipeServerProcessId(pipe.SafePipeHandle, out uint serverPid), "Identify service pipe");
        if (serverPid != parentPid) throw new UnauthorizedAccessException("Unexpected agent pipe server.");
        stop.CancelAfter(Timeout.InfiniteTimeSpan);
        using var input = new BlockingCollection<JsonElement>(256);
        var output = Channel.CreateBounded<Packet>(new BoundedChannelOptions(2) {
            FullMode = BoundedChannelFullMode.Wait, SingleReader = true, SingleWriter = true
        });
        long lastCommand = Environment.TickCount64;
        Exception? threadError = null;
        void Fail(Exception error)
        {
            Interlocked.CompareExchange(ref threadError, error, null);
            stop.Cancel();
        }
        var inputThread = new Thread(() =>
        {
            using var desktop = new DesktopBinding();
            var injector = new Injector();
            try
            {
                Native.Check(Native.SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero, "Set input DPI awareness");
                while (!stop.IsCancellationRequested)
                {
                    if (Environment.TickCount64 - Interlocked.Read(ref lastCommand) > 4000)
                        throw new IOException("Input heartbeat expired.");
                    if (!input.TryTake(out var command, 100)) continue;
                    desktop.Attach(injector.ReleaseAll);
                    injector.Dispatch(command);
                }
            }
            catch (Exception error) when (error is Win32Exception or IOException or InvalidOperationException or
                JsonException or KeyNotFoundException or FormatException)
            { Fail(error); }
            finally
            {
                try
                {
                    desktop.Attach();
                    injector.ReleaseAll();
                }
                catch (Win32Exception error) { Fail(error); }
            }
        }) { IsBackground = true, Name = "DeskFlow desktop input" };
        var captureThread = new Thread(() =>
        {
            using var desktop = new DesktopBinding();
            try
            {
                Native.Check(Native.SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero, "Set capture DPI awareness");
                bool? previousSecure = null;
                while (!stop.IsCancellationRequested)
                {
                    string name = desktop.Attach();
                    bool secure = !name.Equals("Default", StringComparison.OrdinalIgnoreCase);
                    if (secure != previousSecure)
                    {
                        output.Writer.WriteAsync(Wire.Message(new { t = "desktop", secure }), stop.Token)
                            .AsTask().GetAwaiter().GetResult();
                        previousSecure = secure;
                    }
                    if (secure) output.Writer.TryWrite(Capture());
                    stop.Token.WaitHandle.WaitOne(100);
                }
            }
            catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
            catch (Exception error) when (error is Win32Exception or IOException or ArgumentException or
                ExternalException or InvalidOperationException)
            { Fail(error); }
        }) { IsBackground = true, Name = "DeskFlow desktop capture" };
        await Wire.WriteAsync(pipe, Wire.Message(new { t = "ready", protocol = 1 }), stop.Token);
        inputThread.Start();
        captureThread.Start();
        try
        {
            Task receive = ReceiveAsync();
            Task send = SendAsync();
            await Task.WhenAny(receive, send);
            stop.Cancel();
            try { await Task.WhenAll(receive, send); }
            catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        }
        finally
        {
            stop.Cancel();
            if (!inputThread.Join(1500) || !captureThread.Join(1500))
                Environment.FailFast("Native desktop worker failed to stop.");
            if (threadError != null)
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(1));
                try
                {
                    await Wire.WriteAsync(pipe, Wire.Message(new { t = "error", message = threadError.Message }), timeout.Token);
                }
                catch (Exception error) when (error is IOException or OperationCanceledException)
                { Console.Error.WriteLine($"Could not report agent failure: {error.Message}"); }
            }
        }

        async Task ReceiveAsync()
        {
            while (true)
            {
                var packet = await Wire.ReadAsync(pipe, stop.Token);
                if (packet.Type != Wire.Json || packet.Payload.Length > 4096)
                    throw new InvalidDataException("Invalid agent input.");
                using var json = JsonDocument.Parse(packet.Payload);
                Interlocked.Exchange(ref lastCommand, Environment.TickCount64);
                string? type = json.RootElement.GetProperty("t").GetString();
                if (type == "heartbeat") continue;
                if (type == "shutdown")
                {
                    stop.Cancel();
                    return;
                }
                if (!input.TryAdd(json.RootElement.Clone()))
                    throw new IOException("Native input queue overflow; disconnecting to release held inputs.");
            }
        }
        async Task SendAsync()
        {
            await foreach (Packet packet in output.Reader.ReadAllAsync(stop.Token))
                await Wire.WriteAsync(pipe, packet, stop.Token);
        }
    }

    private static Packet Capture()
    {
        int x = Native.GetSystemMetrics(76), y = Native.GetSystemMetrics(77);
        int width = Native.GetSystemMetrics(78), height = Native.GetSystemMetrics(79);
        if (width <= 0 || height <= 0 || (long)width * height > 32_000_000)
            throw new IOException("Unsupported virtual desktop size (maximum 32 megapixels).");
        using var bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb);
        using (var graphics = Graphics.FromImage(bitmap))
        {
            graphics.CopyFromScreen(x, y, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
            var cursor = new CursorInfo { Size = Marshal.SizeOf<CursorInfo>() };
            if (GetCursorInfo(ref cursor) && (cursor.Flags & 1) != 0)
            {
                // DrawIconEx uses the icon origin; subtract the cursor hotspot.
                if (GetIconInfo(cursor.Cursor, out var icon))
                {
                    try
                    {
                        IntPtr dc = graphics.GetHdc();
                        try { Native.Check(DrawIconEx(dc, cursor.X - x - (int)icon.HotX,
                            cursor.Y - y - (int)icon.HotY, cursor.Cursor, 0, 0, 0, IntPtr.Zero, 3), "Draw native cursor"); }
                        finally { graphics.ReleaseHdc(dc); }
                    }
                    finally
                    {
                        if (icon.Mask != IntPtr.Zero) DeleteObject(icon.Mask);
                        if (icon.Color != IntPtr.Zero) DeleteObject(icon.Color);
                    }
                }
            }
        }
        using var memory = new MemoryStream();
        var codec = ImageCodecInfo.GetImageEncoders().Single(c => c.FormatID == ImageFormat.Jpeg.Guid);
        using var quality = new EncoderParameters(1);
        quality.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 85L);
        bitmap.Save(memory, codec, quality);
        byte[] jpeg = memory.ToArray();
        byte[] bytes = new byte[16 + jpeg.Length];
        jpeg.CopyTo(bytes, 16);
        if (bytes.Length > Wire.MaximumPayload) throw new IOException("Protected-desktop frame exceeds its size limit.");
        BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(0), x);
        BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(4), y);
        BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(8), width);
        BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(12), height);
        return new Packet(Wire.Frame, bytes);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CursorInfo { internal int Size, Flags; internal IntPtr Cursor; internal int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    private struct IconInfo
    {
        [MarshalAs(UnmanagedType.Bool)] internal bool Icon;
        internal uint HotX, HotY;
        internal IntPtr Mask, Color;
    }
    [DllImport("user32.dll")] private static extern bool GetCursorInfo(ref CursorInfo info);
    [DllImport("user32.dll")] private static extern bool GetIconInfo(IntPtr cursor, out IconInfo info);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr handle);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool DrawIconEx(IntPtr dc, int x, int y, IntPtr icon, int width, int height,
        uint step, IntPtr brush, uint flags);
}

internal sealed class DesktopBinding : IDisposable
{
    private readonly IntPtr original = GetThreadDesktop(GetCurrentThreadId());
    private IntPtr current;
    private string? name;

    internal string Attach(Action? afterSwitch = null)
    {
        IntPtr next = Native.OpenInputDesktop(0, false, Native.AllDesktopAccess);
        Native.Check(next != IntPtr.Zero, "Open active input desktop");
        try
        {
            var value = new StringBuilder(256);
            Native.Check(Native.GetUserObjectInformation(next, 2, value, 512, out _), "Read input desktop name");
            string nextName = value.ToString();
            bool changed = name != null && name != nextName;
            Native.Check(Native.SetThreadDesktop(next), "Attach to active input desktop");
            if (current != IntPtr.Zero) Native.CloseDesktop(current);
            current = next;
            next = IntPtr.Zero;
            name = nextName;
            if (changed) afterSwitch?.Invoke();
            return nextName;
        }
        finally { if (next != IntPtr.Zero) Native.CloseDesktop(next); }
    }

    public void Dispose()
    {
        if (current == IntPtr.Zero) return;
        Native.SetThreadDesktop(original);
        Native.CloseDesktop(current);
        current = IntPtr.Zero;
    }

    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint threadId);
}

internal sealed class Injector
{
    private readonly HashSet<int> buttons = [];
    private readonly HashSet<ushort> keys = [];
    private static readonly HashSet<ushort> ExtendedKeys =
        [0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2d, 0x2e, 0x5b, 0x5c, 0xa3, 0xa5];

    internal void Dispatch(JsonElement command)
    {
        string? type = command.GetProperty("t").GetString();
        switch (type)
        {
            case "move": Mouse(command.GetProperty("x").GetInt32(), command.GetProperty("y").GetInt32(), 0); break;
            case "down":
            case "up":
                int button = command.GetProperty("btn").GetInt32();
                if (button is < 0 or > 2) throw new InvalidDataException("Invalid mouse button.");
                bool down = type == "down";
                Mouse(command.GetProperty("x").GetInt32(), command.GetProperty("y").GetInt32(),
                    button == 0 ? (down ? 2u : 4u) : button == 2 ? (down ? 8u : 16u) : (down ? 32u : 64u));
                if (down) buttons.Add(button); else buttons.Remove(button);
                break;
            case "key":
                int key = command.GetProperty("vk").GetInt32();
                if (key is < 1 or > 254) throw new InvalidDataException("Invalid virtual key.");
                Key((ushort)key, command.GetProperty("down").GetBoolean());
                break;
            case "wheel":
                int dx = command.GetProperty("dx").GetInt32(), dy = command.GetProperty("dy").GetInt32();
                if (dy != 0) Scroll(0x0800, -Math.Sign(dy) * Math.Clamp(Math.Abs((long)dy), 60, 240));
                if (dx != 0) Scroll(0x1000, Math.Sign(dx) * Math.Clamp(Math.Abs((long)dx), 60, 240));
                break;
            case "release_all": ReleaseAll(); break;
            default: throw new InvalidDataException($"Unknown native input command: {type}");
        }
    }

    private static void Mouse(int x, int y, uint flags)
    {
        int left = Native.GetSystemMetrics(76), top = Native.GetSystemMetrics(77);
        int width = Native.GetSystemMetrics(78), height = Native.GetSystemMetrics(79);
        if (width <= 0 || height <= 0) throw new IOException("Invalid input desktop dimensions.");
        Send(new Native.Input { Data = new Native.InputUnion { Mouse = new Native.MouseInput {
            X = (int)Math.Clamp(Math.Floor(((double)x - left + 0.5) * 65536 / width), 0, 65535),
            Y = (int)Math.Clamp(Math.Floor(((double)y - top + 0.5) * 65536 / height), 0, 65535),
            Flags = flags | 0xc001
        } } });
    }

    private static void Scroll(uint flags, long delta) => Send(new Native.Input {
        Data = new Native.InputUnion { Mouse = new Native.MouseInput { Flags = flags, Data = unchecked((uint)delta) } }
    });

    private void Key(ushort key, bool down)
    {
        Send(new Native.Input { Type = 1, Data = new Native.InputUnion { Keyboard = new Native.KeyboardInput {
            Vk = key, Scan = (ushort)Native.MapVirtualKey(key, 0),
            Flags = (down ? 0u : 2u) | (ExtendedKeys.Contains(key) ? 1u : 0u)
        } } });
        if (down) keys.Add(key); else keys.Remove(key);
    }

    internal void ReleaseAll()
    {
        foreach (int button in buttons.ToArray())
        {
            Send(new Native.Input { Data = new Native.InputUnion { Mouse = new Native.MouseInput {
                Flags = button == 0 ? 4u : button == 2 ? 16u : 64u
            } } });
            buttons.Remove(button);
        }
        foreach (ushort key in keys.ToArray()) Key(key, false);
    }

    private static void Send(Native.Input input)
    {
        if (Native.SendInput(1, [input], Marshal.SizeOf<Native.Input>()) != 1)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Windows rejected native input injection.");
    }
}
