// Keep the MIME structure so PostalMime still handles transfer encodings, charsets,
// filenames and multipart/alternative. Its input must fit in memory even when a
// file part (or a single unterminated line) fills most of the original message.
const MAX_STRUCTURE = 128 * 1024
const MAX_PARTS = 256
const MAX_TEXT_BYTES = 512 * 1024
const CRLF = new Uint8Array([13, 10])
const decoder = new TextDecoder()

type Part = 'headers' | 'plain' | 'html' | 'skip'
type DefaultType = 'text/plain' | 'message/rfc822'
interface Boundary {
    delimiter: string
    childType: DefaultType
}

function withoutComments(value: string): string {
    if (!value.includes('(')) return value
    let result = ''
    let start = 0
    let depth = 0
    let commentStart = 0
    let quoted = false
    let parameterValue = false
    let previous = ''
    for (let i = 0; i < value.length; i++) {
        const char = value[i]!
        if (char === '\\') {
            if (depth === 0) previous = value[i + 1] ?? char
            i++
        } else if (depth > 0) {
            if (char === '(') depth++
            else if (char === ')' && --depth === 0) start = i + 1
        } else if (!quoted && char === '(' && (!parameterValue || previous === ' ' || previous === '\t')) {
            // PostalMime keeps parentheses attached to an unquoted parameter value.
            result += value.slice(start, i)
            commentStart = i
            depth = 1
        } else {
            if (char === '"') quoted = !quoted
            else if (!quoted && char === '=') parameterValue = true
            else if (!quoted && char === ';') parameterValue = false
            previous = char
        }
    }
    // Match PostalMime's recovery for an open comment before a later parameter.
    if (depth > 0) return value.includes(';', commentStart) ? value : result
    return result + value.slice(start)
}

function decodeBoundaryBytes(value: string, charset: string): string {
    const bytes = new TextEncoder().encode(value)
    let length = 0
    for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] === 0x25 && i + 2 < bytes.length) {
            const hex = String.fromCharCode(bytes[i + 1]!, bytes[i + 2]!)
            if (/^[0-9a-f]{2}$/i.test(hex)) {
                bytes[length++] = parseInt(hex, 16)
                i += 2
                continue
            }
        }
        bytes[length++] = bytes[i]!
    }
    const data = bytes.subarray(0, length)
    try {
        return new TextDecoder(charset).decode(data)
    } catch {
        return decoder.decode(data)
    }
}

function multipartBoundary(type: string): string {
    // Consume quoted values whole so semicolons inside other parameters are skipped.
    const params = /;\s*([^;=\s]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]+))/g
    const sections = new Map<string, { index: number; encoded: boolean; value: string }>()
    let charset = 'utf-8'
    for (const [, name, quoted, token] of type.matchAll(params)) {
        const key = name!.toLowerCase()
        let value = quoted?.replace(/\\(.)/g, '$1') ?? token!
        if (key === 'boundary') return value.trimEnd()
        const match = /^boundary\*(?:(\d+)\*?)?$/.exec(key)
        if (!match || sections.has(key)) continue
        const index = Number(match[1] ?? 0)
        const encoded = key.endsWith('*')
        if (index === 0 && encoded) {
            const prefix = /^([^']*)'[^']*'/.exec(value)
            if (prefix) {
                charset = prefix[1] || 'utf-8'
                value = value.slice(prefix[0].length)
            }
        }
        sections.set(key, { index, encoded, value })
    }

    // An escape or a multibyte character can span adjacent encoded sections.
    let boundary = ''
    let pending = ''
    for (const section of [...sections.values()].sort((a, b) => a.index - b.index)) {
        if (section.encoded) pending += section.value
        else {
            if (pending) boundary += decodeBoundaryBytes(pending, charset)
            pending = ''
            boundary += section.value
        }
    }
    if (pending) boundary += decodeBoundaryBytes(pending, charset)
    return boundary.trimEnd()
}

function partHeaders(bytes: Uint8Array, defaultType: DefaultType): { part: Part; boundary?: Boundary } {
    const headers = decoder.decode(bytes).replace(/\r?\n[ \t]+/g, ' ')
    const type = withoutComments(/^content-type:[ \t]*(.*)/im.exec(headers)?.[1] ?? defaultType)
    const dispositionValue = withoutComments(/^content-disposition:[ \t]*(.*)/im.exec(headers)?.[1] ?? '')
    const disposition = /^[ \t]*([^;\s]+)/.exec(dispositionValue)?.[1]?.toLowerCase()
    const media = type.split(';', 1)[0]!.trim().toLowerCase()
    if (disposition === 'attachment') return { part: 'skip' }
    if (media === 'message/rfc822') {
        const encodingValue = withoutComments(/^content-transfer-encoding:[ \t]*(.*)/im.exec(headers)?.[1] ?? '')
        const encoding = /^[ \t]*([\w-]+)/.exec(encodingValue)?.[1]?.toLowerCase()
        const inline = disposition === undefined || disposition === 'inline'
        const raw = encoding === undefined || ['7bit', '8bit', 'binary'].includes(encoding)
        return { part: inline && raw ? 'headers' : 'skip' }
    }
    if (media.startsWith('multipart/')) {
        const boundary = multipartBoundary(type)
        if (boundary.length > 70 || !/^[\x20-\x7e]+$/.test(boundary)) throw new Error('Invalid multipart boundary')
        return {
            part: 'skip',
            boundary: { delimiter: '--' + boundary, childType: media === 'multipart/digest' ? 'message/rfc822' : 'text/plain' },
        }
    }
    const part: Part = media === 'text/plain' ? 'plain' : media === 'text/html' ? 'html' : 'skip'
    return { part }
}

export async function mimePreview(raw: ReadableStream<Uint8Array>, maxBodyChars: number) {
    // Allow for transfer encoding and HTML markup, and reserve text and HTML
    // separately so an HTML alternative cannot crowd out later plain text.
    const plain = Math.min(MAX_TEXT_BYTES, Math.max(4096, maxBodyChars * 12))
    const html = Math.min(MAX_TEXT_BYTES, Math.max(65_536, plain * 4))
    const remaining = { plain, html }
    const output = new Uint8Array(MAX_STRUCTURE + plain + html)
    const line = new Uint8Array(Math.max(MAX_STRUCTURE, plain, html))
    const boundaries: Boundary[] = []
    let part: Part = 'headers'
    let defaultType: DefaultType = 'text/plain'
    let parts = 1
    let written = 0
    let structure = 0
    let headerStart = 0
    let truncated = false

    function beginHeaders(type: DefaultType) {
        if (++parts > MAX_PARTS) throw new Error('Too many MIME parts')
        defaultType = type
        part = 'headers'
        headerStart = written
    }

    function writeStructure(bytes: Uint8Array) {
        structure += bytes.length
        if (structure > MAX_STRUCTURE) throw new Error('MIME structure exceeds preview budget')
        output.set(bytes, written)
        written += bytes.length
    }

    function finishLine(bytes: Uint8Array, length: number) {
        if (boundaries.length && bytes[0] === 45 && bytes[1] === 45 && bytes.length === length) {
            const delimiter = decoder.decode(bytes).trimEnd()
            const index = boundaries.findLastIndex(b => delimiter === b.delimiter || delimiter === b.delimiter + '--')
            if (index >= 0) {
                writeStructure(bytes)
                const boundary = boundaries[index]!
                const closing = delimiter !== boundary.delimiter
                boundaries.length = index + (closing ? 0 : 1)
                if (closing) part = 'skip'
                else beginHeaders(boundary.childType)
                return
            }
        }
        if (part === 'headers') {
            if (length !== bytes.length) throw new Error('MIME header exceeds preview budget')
            writeStructure(bytes)
            if ((length === 1 && bytes[0] === 10) || (length === 2 && bytes[0] === 13 && bytes[1] === 10)) {
                const parsed = partHeaders(output.subarray(headerStart, written), defaultType)
                part = parsed.part
                if (parsed.boundary) boundaries.push(parsed.boundary)
                if (part === 'headers') beginHeaders('text/plain')
            }
        } else if (part !== 'skip') {
            const count = Math.min(length, remaining[part])
            output.set(bytes.subarray(0, count), written)
            remaining[part] -= count
            written += count
            if (count < length) {
                // A boundary must start a fresh line even if the retained prefix
                // ended in the middle of a long text line.
                if (count && output[written - 1] !== 10) writeStructure(CRLF)
                truncated = true
            }
        }
    }

    let length = 0
    let kept = 0
    function consume(chunk: Uint8Array) {
        let start = 0
        while (start < chunk.length) {
            // Base64 file data contains no dashes. Scan past entire chunks without
            // copying each encoded line into the line buffer.
            if (part === 'skip' && (!kept || line[0] !== 45)) {
                let dash = chunk.indexOf(45, start)
                while (dash >= 0 && (dash === start ? length !== 0 : chunk[dash - 1] !== 10)) {
                    const lf = chunk.indexOf(10, dash)
                    dash = lf < 0 ? -1 : chunk.indexOf(45, lf + 1)
                }
                if (dash < 0) {
                    kept = 0
                    length = chunk[chunk.length - 1] === 10 ? 0 : 1
                    break
                }
                start = dash
                length = 0
                kept = 0
            }
            const lf = chunk.indexOf(10, start)
            const end = lf < 0 ? chunk.length : lf + 1
            // A discarded part only needs enough lookahead to recognize a delimiter.
            const limit = part === 'headers' ? MAX_STRUCTURE : Math.max(1024, part === 'skip' ? 0 : remaining[part])
            const count = Math.min(end - start, limit - kept)
            if (count > 0) line.set(chunk.subarray(start, start + count), kept)
            kept += count
            length += end - start
            if (lf >= 0) {
                finishLine(line.subarray(0, kept), length)
                kept = 0
                length = 0
            }
            start = end
        }
    }
    for await (const chunk of raw) consume(chunk)
    if (length) finishLine(line.subarray(0, kept), length)
    return { bytes: output.subarray(0, written), truncated }
}
