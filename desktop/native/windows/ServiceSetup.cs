using System.ComponentModel;
using System.Diagnostics;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using Microsoft.Win32;

namespace DeskFlow.NativeHost;

internal static class ServiceSetup
{
    private static readonly SecurityIdentifier Administrators = new(WellKnownSidType.BuiltinAdministratorsSid, null);
    private static readonly SecurityIdentifier SystemAccount = new(WellKnownSidType.LocalSystemSid, null);
    private static string DirectoryPath => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), Program.ServiceName);
    private static string Executable => Path.Combine(DirectoryPath, "DeskFlow.NativeHost.exe");
    private static string ServiceCommand => $"\"{Executable}\" --service";

    internal static void Run(bool uninstall)
    {
        using var identity = WindowsIdentity.GetCurrent();
        if (!new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator))
            throw new UnauthorizedAccessException("DeskFlow setup must be approved by a Windows administrator.");
        // This entry point is not an alternate way to run an untrusted download.
        SignatureTrust.Verify(Environment.ProcessPath ??
            throw new InvalidOperationException("Native setup executable path is unavailable."));
        RejectReparsePoints(DirectoryPath);
        bool exists = ValidateExistingService();
        if (uninstall)
        {
            if (exists) StopAndDelete();
            if (Directory.Exists(DirectoryPath)) Directory.Delete(DirectoryPath, recursive: true);
            Console.WriteLine("DeskFlow native service and its local key were removed.");
            return;
        }

        string source = Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory);
        if (Path.GetFullPath(source).Equals(Path.GetFullPath(DirectoryPath), StringComparison.OrdinalIgnoreCase))
            throw new IOException("Run setup from the DeskFlow installer, not from the service installation directory.");
        RejectReparsePoints(source);
        foreach (string file in new[] { "DeskFlow.NativeHost.exe", "DeskFlow.NativeHost.dll",
            "DeskFlow.NativeHost.runtimeconfig.json", "DeskFlow.NativeHost.deps.json", "coreclr.dll" })
            if (!File.Exists(Path.Combine(source, file))) throw new FileNotFoundException($"Incomplete native service package: {file}");
        if (File.Exists(Path.Combine(source, "bridge.key")))
            throw new IOException("The installer payload must not contain a bridge key.");

        if (exists) Stop();
        Directory.CreateDirectory(DirectoryPath);
        SecureDirectory(new DirectoryInfo(DirectoryPath));
        try
        {
            CopyTree(new DirectoryInfo(source), new DirectoryInfo(DirectoryPath));
            string keyPath = Path.Combine(DirectoryPath, "bridge.key");
            if (!File.Exists(keyPath)) File.WriteAllBytes(keyPath, RandomNumberGenerator.GetBytes(32));
            SecureFile(new FileInfo(keyPath));
            if (new FileInfo(keyPath).Length != 32) throw new IOException("Invalid existing native service key.");
            if (!exists)
            {
                Sc("create", Program.ServiceName, "binPath=", ServiceCommand,
                    "start=", "auto", "obj=", "LocalSystem", "DisplayName=", "DeskFlow Native Host");
            }
            Sc("sdset", Program.ServiceName, "D:(A;;GA;;;SY)(A;;GA;;;BA)");
            Sc("description", Program.ServiceName,
                "Local native desktop capture and input for approved DeskFlow connections.");
            using var service = new ServiceController(Program.ServiceName);
            service.Start();
            service.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromSeconds(15));
            RunProcess(Executable, ["--probe"], 15000);
            Console.WriteLine("DeskFlow native service is installed and running.");
        }
        catch (Exception failure)
        {
            try
            {
                if (ValidateExistingService())
                {
                    if (exists) Stop();
                    else StopAndDelete();
                }
                if (!exists && Directory.Exists(DirectoryPath))
                    Directory.Delete(DirectoryPath, recursive: true);
            }
            catch (Exception cleanupFailure)
            {
                throw new AggregateException("Native service setup failed and could not complete cleanup.",
                    failure, cleanupFailure);
            }
            throw;
        }
    }

    private static bool ValidateExistingService()
    {
        using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using var service = machine.OpenSubKey($@"SYSTEM\CurrentControlSet\Services\{Program.ServiceName}");
        if (service == null) return false;
        if (service.GetValue("ImagePath") is not string command ||
            !command.Equals(ServiceCommand, StringComparison.OrdinalIgnoreCase))
            throw new IOException("A service with this name has an unexpected binary path. Setup will not modify it.");
        return true;
    }

    private static void Stop()
    {
        using var service = new ServiceController(Program.ServiceName);
        if (service.Status != ServiceControllerStatus.Stopped)
        {
            service.Stop();
            service.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(20));
        }
    }

    private static void StopAndDelete()
    {
        Stop();
        Sc("delete", Program.ServiceName);
    }

    private static void Sc(params string[] args)
        => RunProcess(Path.Combine(Environment.SystemDirectory, "sc.exe"), args, 30000);

    private static void RunProcess(string executable, string[] args, int timeout)
    {
        var start = new ProcessStartInfo(executable) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        foreach (string arg in args) start.ArgumentList.Add(arg);
        using var process = Process.Start(start) ?? throw new IOException("Could not start native service setup command.");
        Task<string> output = process.StandardOutput.ReadToEndAsync();
        Task<string> error = process.StandardError.ReadToEndAsync();
        if (!process.WaitForExit(timeout))
        {
            process.Kill();
            throw new IOException("Native service setup command timed out.");
        }
        Task.WaitAll(output, error);
        if (process.ExitCode != 0)
            throw new Win32Exception(process.ExitCode, $"Native service setup failed: {output.Result} {error.Result}");
    }

    private static void RejectReparsePoints(string path)
    {
        if (!Path.Exists(path)) return;
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Refusing to modify a service path containing a reparse point.");
        if (Directory.Exists(path))
            foreach (string child in Directory.EnumerateFileSystemEntries(path)) RejectReparsePoints(child);
    }

    private static void CopyTree(DirectoryInfo source, DirectoryInfo destination)
    {
        foreach (FileInfo file in source.EnumerateFiles())
        {
            string target = Path.Combine(destination.FullName, file.Name);
            file.CopyTo(target, overwrite: true);
            SecureFile(new FileInfo(target));
        }
        foreach (DirectoryInfo child in source.EnumerateDirectories())
        {
            DirectoryInfo target = Directory.CreateDirectory(Path.Combine(destination.FullName, child.Name));
            SecureDirectory(target);
            CopyTree(child, target);
        }
    }

    private static void SecureDirectory(DirectoryInfo directory)
    {
        var security = new DirectorySecurity();
        security.SetOwner(Administrators);
        security.SetAccessRuleProtection(true, false);
        foreach (var sid in new[] { Administrators, SystemAccount })
            security.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None, AccessControlType.Allow));
        directory.SetAccessControl(security);
    }

    private static void SecureFile(FileInfo file)
    {
        var security = new FileSecurity();
        security.SetOwner(Administrators);
        security.SetAccessRuleProtection(true, false);
        foreach (var sid in new[] { Administrators, SystemAccount })
            security.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, AccessControlType.Allow));
        file.SetAccessControl(security);
    }
}
