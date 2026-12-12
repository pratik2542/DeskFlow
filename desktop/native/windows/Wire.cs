using System.Buffers.Binary;
using System.Text.Json;

namespace DeskFlow.NativeHost;

internal sealed record Packet(byte Type, byte[] Payload);

internal static class Wire
{
    internal const int MaximumPayload = 8 * 1024 * 1024;
    internal const byte Json = 1;
    internal const byte Frame = 2;

    internal static async Task<Packet> ReadAsync(Stream stream, CancellationToken token)
    {
        byte[] header = new byte[5];
        await stream.ReadExactlyAsync(header, token);
        int length = BinaryPrimitives.ReadInt32LittleEndian(header);
        byte type = header[4];
        if (length < 1 || length > MaximumPayload || (type != Json && type != Frame))
            throw new InvalidDataException("Invalid native-host packet header.");
        byte[] payload = new byte[length];
        await stream.ReadExactlyAsync(payload, token);
        return new Packet(type, payload);
    }

    internal static async Task WriteAsync(Stream stream, Packet packet, CancellationToken token)
    {
        if (packet.Payload.Length < 1 || packet.Payload.Length > MaximumPayload)
            throw new InvalidDataException("Native-host packet exceeds its size limit.");
        byte[] header = new byte[5];
        BinaryPrimitives.WriteInt32LittleEndian(header, packet.Payload.Length);
        header[4] = packet.Type;
        await stream.WriteAsync(header, token);
        await stream.WriteAsync(packet.Payload, token);
    }

    internal static Packet Message(object value) => new(Json, JsonSerializer.SerializeToUtf8Bytes(value));
}
