using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;

namespace DeskFlow.NativeHost;

internal static class Program
{
    internal const string ServiceName = "DeskFlowNativeHost";
    internal const string PipeName = "DeskFlow.NativeHost.v1";

    private static async Task<int> Main(string[] args)
    {
        if (!OperatingSystem.IsWindows())
        {
            Console.Error.WriteLine("The DeskFlow native host requires Windows.");
            return 1;
        }
        try
        {
            if (args is ["--install-service"] or ["--uninstall-service"])
            {
                ServiceSetup.Run(args[0] == "--uninstall-service");
                return 0;
            }
            if (args is ["--service"])
            {
                ServiceBase.Run(new HostService());
                return 0;
            }
            if (args is ["--agent", var pipeName, var parentId] &&
                pipeName.StartsWith("DeskFlow.Agent.", StringComparison.Ordinal) &&
                uint.TryParse(parentId, out uint parentPid))
            {
                using var identity = WindowsIdentity.GetCurrent();
                if (!identity.IsSystem) throw new UnauthorizedAccessException("Agent requires the service SYSTEM token.");
                await DesktopAgent.RunAsync(pipeName, parentPid);
                return 0;
            }
            if (args is ["--probe"])
            {
                using var pipe = new NamedPipeClientStream(".", PipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                await pipe.ConnectAsync(timeout.Token);
                var request = BridgeAuth.Request("probe", out string nonce);
                await Wire.WriteAsync(pipe, Wire.Message(request), timeout.Token);
                var authentication = await Wire.ReadAsync(pipe, timeout.Token);
                using var response = System.Text.Json.JsonDocument.Parse(authentication.Payload);
                BridgeAuth.VerifyResponse(response.RootElement, nonce);
                var reply = await Wire.ReadAsync(pipe, timeout.Token);
                Console.WriteLine(Encoding.UTF8.GetString(reply.Payload));
                return 0;
            }
            Console.Error.WriteLine("Use the signed DeskFlow installer to install or remove the native service.");
            return 2;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or
            Win32Exception or OperationCanceledException or InvalidOperationException or
            System.ServiceProcess.TimeoutException or System.Security.SecurityException)
        {
            Console.Error.WriteLine(error);
            return 1;
        }
    }
}

internal sealed class HostService : ServiceBase
{
    private readonly CancellationTokenSource stop = new();
    private Task? run;

    internal HostService()
    {
        ServiceName = Program.ServiceName;
        CanStop = true;
        AutoLog = true;
    }

    protected override void OnStart(string[] args) => run = Task.Run(() => ServeAsync(stop.Token));

    protected override void OnStop()
    {
        stop.Cancel();
        if (run != null && !run.Wait(TimeSpan.FromSeconds(8)))
            EventLog.WriteEntry("Native host shutdown timed out.", EventLogEntryType.Error);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) stop.Dispose();
        base.Dispose(disposing);
    }

    private async Task ServeAsync(CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            try
            {
                using var client = Native.CreatePipe(Program.PipeName, administrators: true);
                await client.WaitForConnectionAsync(token);
                Native.Check(Native.GetNamedPipeClientProcessId(client.SafePipeHandle, out uint pid), "Identify client");
                Native.Check(Native.ProcessIdToSessionId(pid, out uint session), "Identify client session");
                bool administrator = false;
                client.RunAsClient(() =>
                {
                    using var identity = WindowsIdentity.GetCurrent();
                    administrator = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
                });
                if (!administrator || session == 0 || session != Native.WTSGetActiveConsoleSessionId())
                    throw new UnauthorizedAccessException("Only a local elevated client in the active console session is allowed.");

                using var connected = CancellationTokenSource.CreateLinkedTokenSource(token);
                connected.CancelAfter(TimeSpan.FromSeconds(5));
                var first = await Wire.ReadAsync(client, connected.Token);
                if (first.Type != Wire.Json || first.Payload.Length > 4096)
                    throw new InvalidDataException("Expected a bounded JSON handshake.");
                using var json = System.Text.Json.JsonDocument.Parse(first.Payload);
                var proof = BridgeAuth.VerifyRequest(json.RootElement);
                await Wire.WriteAsync(client, Wire.Message(proof), connected.Token);
                string? command = json.RootElement.GetProperty("t").GetString();
                if (command == "probe")
                {
                    await Wire.WriteAsync(client, Wire.Message(new {
                        t = "probe", ok = true, protocol = 1, session,
                        version = typeof(Program).Assembly.GetName().Version?.ToString()
                    }),
                        connected.Token);
                    continue;
                }
                if (command != "start") throw new InvalidDataException("Expected an authorized-session start.");

                string agentName = $"DeskFlow.Agent.{Guid.NewGuid():N}";
                using var agent = Native.CreatePipe(agentName, administrators: false);
                using var process = AgentProcess.Start(agentName, session);
                await agent.WaitForConnectionAsync(connected.Token);
                Native.Check(Native.GetNamedPipeClientProcessId(agent.SafePipeHandle, out uint agentPid), "Identify agent");
                if (agentPid != process.Id) throw new UnauthorizedAccessException("Unexpected agent connected.");
                connected.CancelAfter(Timeout.InfiniteTimeSpan);
                Task upstream = ForwardCommandsAsync(client, agent, session, connected.Token);
                Task downstream = ForwardFramesAsync(agent, client, connected.Token);
                await Task.WhenAny(upstream, downstream);
                connected.Cancel();
                try
                {
                    try { await Task.WhenAll(upstream, downstream); }
                    catch (OperationCanceledException) when (connected.IsCancellationRequested) { }
                }
                finally
                {
                    // Give the agent time to release injected keys/buttons before closing its job.
                    using var shutdown = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                    try { await Wire.WriteAsync(agent, Wire.Message(new { t = "shutdown" }), shutdown.Token); }
                    catch (Exception error) when (error is IOException or OperationCanceledException)
                    { EventLog.WriteEntry($"Agent shutdown request failed: {error.Message}", EventLogEntryType.Warning); }
                    if (!await process.WaitForExitAsync(2000))
                        EventLog.WriteEntry("Agent did not exit after input-release request; terminating its job.", EventLogEntryType.Error);
                }
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { break; }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or
                Win32Exception or OperationCanceledException or System.Text.Json.JsonException or
                KeyNotFoundException or InvalidOperationException)
            {
                EventLog.WriteEntry($"Native host connection ended: {error.Message}", EventLogEntryType.Warning);
                try { await Task.Delay(250, token); }
                catch (OperationCanceledException) when (token.IsCancellationRequested) { break; }
            }
        }
    }

    private static async Task ForwardCommandsAsync(Stream client, Stream agent, uint session, CancellationToken token)
    {
        while (true)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(5));
            Packet packet = await Wire.ReadAsync(client, timeout.Token);
            if (packet.Type != Wire.Json || packet.Payload.Length > 4096)
                throw new InvalidDataException("Invalid input packet.");
            if (Native.WTSGetActiveConsoleSessionId() != session)
                throw new UnauthorizedAccessException("Console session changed; reconnect to authorize it.");
            await Wire.WriteAsync(agent, packet, timeout.Token);
        }
    }

    private static async Task ForwardFramesAsync(Stream agent, Stream client, CancellationToken token)
    {
        while (true) await Wire.WriteAsync(client, await Wire.ReadAsync(agent, token), token);
    }
}

internal sealed class AgentProcess : IDisposable
{
    private IntPtr job;
    private IntPtr processHandle;
    internal uint Id { get; private init; }

    private AgentProcess(IntPtr job, IntPtr processHandle)
    {
        this.job = job;
        this.processHandle = processHandle;
    }

    internal static AgentProcess Start(string pipe, uint session)
    {
        IntPtr token = IntPtr.Zero, duplicate = IntPtr.Zero, environment = IntPtr.Zero, job = IntPtr.Zero;
        var process = new Native.ProcessInformation();
        try
        {
            Native.Check(Native.OpenProcessToken(Native.GetCurrentProcess(), Native.TokenAllAccess, out token), "Open SYSTEM token");
            Native.EnablePrivilege(token, "SeTcbPrivilege");
            Native.EnablePrivilege(token, "SeAssignPrimaryTokenPrivilege");
            Native.EnablePrivilege(token, "SeIncreaseQuotaPrivilege");
            Native.Check(Native.DuplicateTokenEx(token, Native.TokenAllAccess, IntPtr.Zero, 2, 1, out duplicate), "Duplicate SYSTEM token");
            Native.Check(Native.SetTokenInformation(duplicate, 12, ref session, sizeof(uint)), "Set agent console session");
            Native.Check(Native.CreateEnvironmentBlock(out environment, duplicate, false), "Create agent environment");
            job = Native.CreateJobObject(IntPtr.Zero, null);
            Native.Check(job != IntPtr.Zero, "Create agent job");
            var limits = new Native.ExtendedLimit { Basic = new Native.BasicLimit { Flags = 0x2000 } };
            Native.Check(Native.SetInformationJobObject(job, 9, ref limits,
                (uint)Marshal.SizeOf<Native.ExtendedLimit>()), "Configure agent kill-on-close");
            string executable = Environment.ProcessPath ?? throw new InvalidOperationException("Missing service executable path.");
            var command = new StringBuilder($"\"{executable}\" --agent {pipe} {Environment.ProcessId}");
            var startup = new Native.StartupInfo { Size = Marshal.SizeOf<Native.StartupInfo>(), Desktop = @"winsta0\default" };
            Native.Check(Native.CreateProcessAsUser(duplicate, executable, command, IntPtr.Zero, IntPtr.Zero,
                false, 0x08000404, environment, AppContext.BaseDirectory, ref startup, out process), "Launch console agent");
            Native.Check(Native.AssignProcessToJobObject(job, process.Process), "Assign agent to lifetime job");
            Native.Check(Native.ResumeThread(process.Thread) != uint.MaxValue, "Resume console agent");
            var result = new AgentProcess(job, process.Process) { Id = process.ProcessId };
            job = IntPtr.Zero;
            process.Process = IntPtr.Zero;
            return result;
        }
        catch
        {
            if (process.Process != IntPtr.Zero) Native.TerminateProcess(process.Process, 1);
            throw;
        }
        finally
        {
            if (process.Thread != IntPtr.Zero) Native.CloseHandle(process.Thread);
            if (process.Process != IntPtr.Zero) Native.CloseHandle(process.Process);
            if (environment != IntPtr.Zero) Native.DestroyEnvironmentBlock(environment);
            if (duplicate != IntPtr.Zero) Native.CloseHandle(duplicate);
            if (token != IntPtr.Zero) Native.CloseHandle(token);
            if (job != IntPtr.Zero) Native.CloseHandle(job);
        }
    }

    public void Dispose()
    {
        IntPtr value = Interlocked.Exchange(ref job, IntPtr.Zero);
        if (value != IntPtr.Zero) Native.CloseHandle(value);
        value = Interlocked.Exchange(ref processHandle, IntPtr.Zero);
        if (value != IntPtr.Zero) Native.CloseHandle(value);
    }

    internal Task<bool> WaitForExitAsync(uint milliseconds) =>
        Task.Run(() => Native.WaitForSingleObject(processHandle, milliseconds) == 0);
}
