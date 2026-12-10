import PostalMime, { type Address, addressParser, decodeWords, type Header } from 'postal-mime'

// Results of the receiving server's checks, as Cloudflare recorded them
export interface Auth {
    spfMailFrom?: string
    dkim: string[]
    dmarc?: string
}

export interface Mail {
    envelopeFrom: string
    // The address this mail was delivered to, which tells catch-all aliases apart
    to: string
    from: string
    fromName: string
    subject: string
    date: string
    body: string
    bodyType: 'text/plain' | 'text/html'
    attachments: string[]
    auth: Auth | null
}

const CLOUDFLARE = 'mx.cloudflare.net'
// Cloudflare's own field is short; a long one is not Cloudflare's and is not worth scanning
const MAX_AUTH_FIELD = 8192
// RFC 8601: "method[/version]=result", then "reason=value" and "ptype.property=value"
const METHOD_RESULT = /^([a-z][a-z0-9-]*)(?:\/\d+)?=([a-z]+)$/i
// A quoted string, which authTokens leaves as "", is a whole value or it is not Cloudflare's
const PROPERTY = /^(?:reason|[a-z][a-z0-9-]*\.[a-z][a-z0-9_-]*)=(?:""|[^\s"]+)$/i
const RESULTS = new Set(['none', 'pass', 'fail', 'policy', 'neutral', 'softfail', 'temperror', 'permerror'])

export async function readMail(raw: ReadableStream<Uint8Array> | Uint8Array | string, envelope: { from: string; to: string }): Promise<Mail> {
    const email = await PostalMime.parse(raw)
    const from = mailbox(email.from)
    const text = email.text?.trim()
    return {
        envelopeFrom: envelope.from,
        to: envelope.to,
        from: from.address,
        fromName: from.name,
        subject: email.subject ?? '',
        date: email.date ?? '',
        body: text || email.html || '',
        bodyType: !text && email.html ? 'text/html' : 'text/plain',
        attachments: email.attachments.flatMap((attachment) => (attachment.filename === null ? [] : [attachment.filename])),
        auth: cloudflareAuth(email.headers),
    }
}

// How much of a header value leaves the Worker, in the prompt or in a webhook body
export const MAX_HEADER_CHARS = 512

export function cut(text: string, max: number): string {
    if (text.length <= max) return text
    // Keep a surrogate pair whole by cutting before it
    const end = /[\ud800-\udbff]/.test(text[max - 1] ?? '') ? max - 1 : max
    return text.slice(0, end)
}

// The header values a webhook body can quote. The sender wrote them at any length, so they are cut.
export function headerValues(from: string, subject: string, to: string): Record<'from' | 'sender_domain' | 'subject' | 'to', string> {
    return {
        from: cut(from, MAX_HEADER_CHARS),
        sender_domain: cut(senderDomain(from), MAX_HEADER_CHARS),
        subject: cut(subject, MAX_HEADER_CHARS),
        to: cut(to, MAX_HEADER_CHARS),
    }
}

export function senderDomain(address: string): string {
    const at = address.lastIndexOf('@')
    return at === -1 ? '' : address.slice(at + 1).toLowerCase()
}

export function readHeaderMetadata(headers: Headers): Pick<Mail, 'from' | 'subject'> {
    return {
        from: addressParser(headers.get('from') ?? '', { flatten: true })[0]?.address ?? '',
        subject: decodeWords(headers.get('subject') ?? ''),
    }
}

function mailbox(address: Address | undefined): { address: string; name: string } {
    const first = address?.group === undefined ? address : address.group[0]
    return { address: first?.address ?? '', name: first?.name ?? '' }
}

// Cloudflare prepends its own Authentication-Results field. Only the first field is read:
// later ones came with the message and say whatever its sender wanted.
function cloudflareAuth(headers: Header[]): Auth | null {
    const field = headers.find((header) => header.key === 'authentication-results')
    if (field === undefined || field.value.length > MAX_AUTH_FIELD) return null

    const tokens = authTokens(field.value)
    if (tokens === null) return null
    const [id, ...results] = tokens.split(';')
    if (id?.trim().split(/\s+/)[0]?.toLowerCase() !== CLOUDFLARE) return null

    // Cloudflare copies values the sender chose, such as the HELO name, into its field. One that
    // holds a semicolon reads as results of its own, so a field that strays from the syntax or
    // gives a second answer where there is one question is not trusted at all.
    const auth: Auth = { dkim: [] }
    for (const result of results) {
        const [spec, ...props] = result.replaceAll(/\s*=\s*/g, '=').trim().split(/\s+/)
        if (spec === '' || (spec === 'none' && props.length === 0)) continue
        const match = METHOD_RESULT.exec(spec!)
        if (match === null || !props.every((prop) => PROPERTY.test(prop))) return null
        const method = match[1]!.toLowerCase()
        const value = match[2]!.toLowerCase()
        if (method !== 'spf' && method !== 'dkim' && method !== 'dmarc') continue
        if (!RESULTS.has(value)) return null
        if (method === 'dkim') {
            auth.dkim.push(value)
        } else if (method === 'dmarc') {
            if (auth.dmarc !== undefined) return null
            auth.dmarc = value
        } else if (props.some((prop) => /^smtp\.mailfrom=/i.test(prop))) {
            if (auth.spfMailFrom !== undefined) return null
            auth.spfMailFrom = value
        }
    }
    return auth
}

// Quoted values and nested comments can themselves contain semicolons and identity names, so
// their text is left out. One still open at the end has hidden the results after it.
function authTokens(field: string): string | null {
    let tokens = ''
    let depth = 0
    let quoted = false
    for (let i = 0; i < field.length; i++) {
        const char = field[i]!
        if ((quoted || depth > 0) && char === '\\') i++
        else if (depth === 0 && char === '"') {
            quoted = !quoted
            tokens += '"'
        } else if (!quoted && char === '(') {
            depth++
            tokens += ' '
        } else if (depth > 0 && char === ')') depth--
        else if (!quoted && depth === 0) tokens += char
    }
    return quoted || depth > 0 ? null : tokens
}
