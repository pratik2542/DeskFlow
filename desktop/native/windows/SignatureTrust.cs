using System.ComponentModel;
using System.Runtime.InteropServices;

namespace DeskFlow.NativeHost;

internal static class SignatureTrust
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct FileInfo
    {
        internal uint Size;
        [MarshalAs(UnmanagedType.LPWStr)] internal string Path;
        internal IntPtr File, Subject;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TrustData
    {
        internal uint Size;
        internal IntPtr Policy, Client;
        internal uint Ui, Revocation, UnionChoice;
        internal IntPtr File;
        internal uint StateAction;
        internal IntPtr StateData, Url;
        internal uint Flags, UiContext;
        internal IntPtr Settings;
    }

    internal static void Verify(string path)
    {
        var file = new FileInfo { Size = (uint)Marshal.SizeOf<FileInfo>(), Path = path };
        IntPtr pointer = Marshal.AllocHGlobal(Marshal.SizeOf<FileInfo>());
        var action = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
        var data = new TrustData {
            Size = (uint)Marshal.SizeOf<TrustData>(), Ui = 2,
            Revocation = 1, UnionChoice = 1, File = pointer, StateAction = 1, Flags = 0x80
        };
        Marshal.StructureToPtr(file, pointer, false);
        try
        {
            int result = WinVerifyTrust(new IntPtr(-1), ref action, ref data);
            if (result != 0)
                throw new Win32Exception(result,
                    "Windows could not verify the native setup publisher. Obtain a trusted, signed DeskFlow installer.");
        }
        finally
        {
            data.StateAction = 2;
            WinVerifyTrust(new IntPtr(-1), ref action, ref data);
            Marshal.DestroyStructure<FileInfo>(pointer);
            Marshal.FreeHGlobal(pointer);
        }
    }

    [DllImport("wintrust.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int WinVerifyTrust(IntPtr window, ref Guid action, ref TrustData data);
}
