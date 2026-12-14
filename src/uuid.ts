// A version 7 UUID (RFC 9562): the time in milliseconds, then random bits, so IDs sort by time
export function uuidv7(now: number): string {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    // Division, since the 48-bit time is past what the bitwise operators hold
    for (let i = 0; i < 6; i++) bytes[i] = Math.floor(now / 256 ** (5 - i)) % 256
    bytes[6] = 0x70 | (bytes[6]! & 0x0f)
    bytes[8] = 0x80 | (bytes[8]! & 0x3f)
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}
