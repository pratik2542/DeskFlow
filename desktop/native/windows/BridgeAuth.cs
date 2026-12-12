using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace DeskFlow.NativeHost;

internal static class BridgeAuth
{
    private static byte[] Key()
    {
        byte[] key = File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "bridge.key"));
        if (key.Length != 32) throw new InvalidDataException("Invalid native-host installation key.");
        return key;
    }

    private static byte[] Sign(string domain, string nonce) =>
        HMACSHA256.HashData(Key(), Encoding.UTF8.GetBytes($"{domain}:{nonce}"));

    internal static object Request(string type, out string nonce)
    {
        nonce = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
        return new { t = type, nonce, mac = Convert.ToHexString(Sign("client", nonce)).ToLowerInvariant() };
    }

    internal static object VerifyRequest(JsonElement request)
    {
        string nonce = request.GetProperty("nonce").GetString() ?? "";
        string mac = request.GetProperty("mac").GetString() ?? "";
        if (nonce.Length != 64 || !nonce.All(Uri.IsHexDigit) || mac.Length != 64 || !mac.All(Uri.IsHexDigit) ||
            !CryptographicOperations.FixedTimeEquals(Convert.FromHexString(mac), Sign("client", nonce)))
            throw new UnauthorizedAccessException("Invalid native-host client proof.");
        return new { t = "authenticated", proof = Convert.ToHexString(Sign("server", nonce)).ToLowerInvariant() };
    }

    internal static void VerifyResponse(JsonElement response, string nonce)
    {
        string proof = response.GetProperty("proof").GetString() ?? "";
        if (proof.Length != 64 || !proof.All(Uri.IsHexDigit) ||
            !CryptographicOperations.FixedTimeEquals(Convert.FromHexString(proof), Sign("server", nonce)))
            throw new UnauthorizedAccessException("Invalid native-host server proof.");
    }
}
