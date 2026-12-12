using System.Buffers.Binary;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DeskFlow.NativeHost;

static void Check(bool success, string message)
{
    if (!success) throw new Exception(message);
}

static async Task Reject(byte[] data)
{
    try { await Wire.ReadAsync(new MemoryStream(data), CancellationToken.None); }
    catch (Exception error) when (error is InvalidDataException or EndOfStreamException) { return; }
    throw new Exception("Invalid or truncated packet was accepted.");
}

Check(Marshal.SizeOf<Native.Input>() == (IntPtr.Size == 8 ? 40 : 28), "Incorrect INPUT layout.");
Check(Marshal.OffsetOf<Native.Input>("Data").ToInt32() == (IntPtr.Size == 8 ? 8 : 4), "Incorrect INPUT union offset.");
var privileges = typeof(Native).GetNestedType("TokenPrivileges", System.Reflection.BindingFlags.NonPublic)!;
Check(Marshal.OffsetOf(privileges, "Luid").ToInt32() == 4, "Incorrect TOKEN_PRIVILEGES LUID offset.");
Check(Marshal.SizeOf(privileges) == 16, "Incorrect TOKEN_PRIVILEGES size.");
var trustData = typeof(SignatureTrust).GetNestedType("TrustData", System.Reflection.BindingFlags.NonPublic)!;
var trustFile = typeof(SignatureTrust).GetNestedType("FileInfo", System.Reflection.BindingFlags.NonPublic)!;
Check(Marshal.SizeOf(trustData) == (IntPtr.Size == 8 ? 88 : 52), "Incorrect WINTRUST_DATA size.");
Check(Marshal.OffsetOf(trustData, "File").ToInt32() == (IntPtr.Size == 8 ? 40 : 24),
    "Incorrect WINTRUST_DATA file union offset.");
Check(Marshal.SizeOf(trustFile) == (IntPtr.Size == 8 ? 32 : 16), "Incorrect WINTRUST_FILE_INFO size.");

using var stream = new MemoryStream();
await Wire.WriteAsync(stream, Wire.Message(new { t = "desktop", secure = true }), CancellationToken.None);
stream.Position = 0;
var result = await Wire.ReadAsync(stream, CancellationToken.None);
using (var json = JsonDocument.Parse(result.Payload))
    Check(json.RootElement.GetProperty("secure").GetBoolean(), "Wire round-trip failed.");
byte[] header = new byte[5];
foreach (int length in new[] { -1, 0, Wire.MaximumPayload + 1 })
{
    BinaryPrimitives.WriteInt32LittleEndian(header, length);
    header[4] = 1;
    await Reject(header);
}
BinaryPrimitives.WriteInt32LittleEndian(header, 1);
header[4] = 9;
await Reject(header);
header[4] = 1;
await Reject(header); // Missing payload.

string keyPath = Path.Combine(AppContext.BaseDirectory, "bridge.key");
if (File.Exists(keyPath)) throw new Exception("Refusing to overwrite an existing test-directory key.");
try
{
    byte[] key = RandomNumberGenerator.GetBytes(32);
    await File.WriteAllBytesAsync(keyPath, key);
    var request = BridgeAuth.Request("start", out string nonce);
    using var json = JsonDocument.Parse(JsonSerializer.Serialize(request));
    string expected = Convert.ToHexString(HMACSHA256.HashData(key, Encoding.UTF8.GetBytes($"client:{nonce}"))).ToLowerInvariant();
    Check(json.RootElement.GetProperty("mac").GetString() == expected, "Client proof differs from protocol.");
    var response = BridgeAuth.VerifyRequest(json.RootElement);
    using var proof = JsonDocument.Parse(JsonSerializer.Serialize(response));
    BridgeAuth.VerifyResponse(proof.RootElement, nonce);
    using var tampered = JsonDocument.Parse(JsonSerializer.Serialize(new { nonce, mac = new string('0', 64) }));
    bool rejected = false;
    try { BridgeAuth.VerifyRequest(tampered.RootElement); }
    catch (UnauthorizedAccessException) { rejected = true; }
    Check(rejected, "Invalid client proof accepted.");
    using var badServer = JsonDocument.Parse("""{"proof":"bad"}""");
    rejected = false;
    try { BridgeAuth.VerifyResponse(badServer.RootElement, nonce); }
    catch (UnauthorizedAccessException) { rejected = true; }
    Check(rejected, "Invalid server proof accepted.");
}
finally { File.Delete(keyPath); }
Console.WriteLine("PASS: packet bounds/truncation, authentication proofs, INPUT, TOKEN_PRIVILEGES and WinTrust layouts.");
