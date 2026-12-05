import { decodeHTML } from 'entities'
import PostalMime, { type Address, type Header } from 'postal-mime'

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
    attachments: string[]
    auth: Auth | null
}

const CLOUDFLARE = 'mx.cloudflare.net'
// Cloudflare's own field is short; a long one is not Cloudflare's and is not worth scanning
const MAX_AUTH_FIELD = 8192
// HTML runs to many times the text it shows, and the prompt shows a bounded amount of text
const MAX_HTML_CHARS = 1_000_000
// Skip head metadata individually: HTML permits the head to end without a closing tag.
const HIDDEN = new Set(['style', 'script', 'title', 'template'])
const WHITESPACE = new Set(['\t', '\n', '\f', '\r', ' '])
// Elements that end a line when they close
const BLOCKS = new Set(['p', 'div', 'tr', 'li', 'table', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

export async function readMail(raw: ReadableStream<Uint8Array> | string, envelope: { from: string; to: string }): Promise<Mail> {
    const email = await PostalMime.parse(raw)
    const from = mailbox(email.from)
    return {
        envelopeFrom: envelope.from,
        to: envelope.to,
        from: from.address,
        fromName: from.name,
        subject: email.subject ?? '',
        date: email.date ?? '',
        body: email.text?.trim() || htmlToText(email.html ?? ''),
        attachments: email.attachments.flatMap((attachment) => (attachment.filename === null ? [] : [attachment.filename])),
        auth: cloudflareAuth(email.headers),
    }
}

export function senderDomain(address: string): string {
    const at = address.lastIndexOf('@')
    return at === -1 ? '' : address.slice(at + 1).toLowerCase()
}

// Advance past each tag once so even unclosed markup takes linear time.
export function htmlToText(html: string): string {
    const source = html.slice(0, MAX_HTML_CHARS)
    const tagName = /<\/?([a-z][a-z0-9]*)(?=[\t\n\f\r />])/iy
    let text = ''
    let i = 0
    while (i < source.length) {
        const lt = source.indexOf('<', i)
        if (lt === -1) {
            text += decodeHTML(source.slice(i))
            break
        }
        text += decodeHTML(source.slice(i, lt))
        if (source.startsWith('<!--', lt)) {
            const end = source.indexOf('-->', lt + 4)
            if (end === -1) break
            i = end + 3
            continue
        }
        // A < that does not start a tag, as in "5 < 6", is text
        if (!/[a-z/!?]/i.test(source[lt + 1] ?? '')) {
            text += '<'
            i = lt + 1
            continue
        }
        const gt = tagEnd(source, lt + 1)
        if (gt === -1) break
        const closing = source[lt + 1] === '/'
        tagName.lastIndex = lt
        const name = tagName.exec(source)?.[1]?.toLowerCase() ?? ''
        i = gt + 1
        if (!closing && HIDDEN.has(name)) {
            const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'ig')
            close.lastIndex = i
            if (!close.test(source)) break
            const end = tagEnd(source, close.lastIndex)
            if (end === -1) break
            i = end + 1
        } else if (name === 'br' || (closing && BLOCKS.has(name))) {
            text += '\n'
        }
    }
    return text
        .replaceAll(/[ \t\u00a0]+/g, ' ')
        .replaceAll(/ ?\n ?/g, '\n')
        .replaceAll(/\n{3,}/g, '\n\n')
        .trim()
}

// A quote opens a value only after "=", as in the HTML tokenizer; elsewhere it is a plain
// character, and treating it as a value would hide the text up to the next quote
function tagEnd(source: string, start: number): number {
    let quote = ''
    let afterEquals = false
    for (let i = start; i < source.length; i++) {
        const char = source[i]!
        if (quote !== '') {
            if (char === quote) quote = ''
        } else if (char === '>') {
            return i
        } else if (afterEquals) {
            if (char === '"' || char === "'") quote = char
            if (!WHITESPACE.has(char)) afterEquals = false
        } else if (char === '=') {
            afterEquals = true
        }
    }
    return -1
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

    const [id, ...results] = authTokens(field.value).split(';')
    if (id?.trim().split(/\s+/)[0]?.toLowerCase() !== CLOUDFLARE) return null

    const auth: Auth = { dkim: [] }
    for (const result of results) {
        const match = /^\s*(spf|dkim|dmarc)\s*=\s*([a-z]+)/i.exec(result)
        if (match === null) continue
        const method = match[1]!.toLowerCase()
        const value = match[2]!.toLowerCase()
        if (method === 'dkim') auth.dkim.push(value)
        else if (method === 'dmarc') auth.dmarc ??= value
        else if (/\ssmtp\.mailfrom\s*=/i.test(result)) auth.spfMailFrom ??= value
    }
    return auth
}

// Quoted values and nested comments can themselves contain semicolons and identity names.
function authTokens(field: string): string {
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
    return tokens
}
