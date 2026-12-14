import PostalMime, { type Address, addressParser, decodeWords } from 'postal-mime'

export interface Attachment {
    // Empty when the part names no file
    name: string
    type: string
    bytes: number
    // Shown in the body, as an image the HTML refers to is
    inline: boolean
}

export interface Mail {
    envelopeFrom: string
    // The address this mail was delivered to, which tells catch-all aliases apart
    to: string
    from: string
    fromName: string
    // The mailboxes in the To and Cc header fields, as the sender wrote them. Mail that another
    // mailbox forwards on reaches the Worker addressed to the Worker's own route, so the alias it
    // was sent to is found here, not in to.
    toHeader: Recipient[]
    ccHeader: Recipient[]
    subject: string
    date: string
    // The header fields a bulk sender adds, as sent, for those the mail has
    bulkHeaders: { name: string; value: string }[]
    // The body as plain text and as HTML markup; a mail can carry either, both or neither
    text: string
    // As sent, apart from its style elements
    html: string
    attachments: Attachment[]
}

export interface Recipient {
    address: string
    // Empty when the header gives none
    name: string
}

const BULK_HEADERS = ['List-Unsubscribe', 'List-Id', 'Precedence']

export async function readMail(raw: ReadableStream<Uint8Array> | Uint8Array | string, envelope: { from: string; to: string }): Promise<Mail> {
    // The parser keeps a copy of the message for each nested message it reads into, ten levels
    // by default, so a 10 MiB mail could use up the Worker's memory. One level covers a forwarded
    // message; one inside that is an attachment.
    const email = await PostalMime.parse(raw, { maxRfc822NestingDepth: 1 })
    const from = mailbox(email.from)
    return {
        envelopeFrom: envelope.from,
        to: envelope.to,
        from: from.address,
        fromName: from.name,
        toHeader: recipients(email.to),
        ccHeader: recipients(email.cc),
        subject: email.subject ?? '',
        date: email.date ?? '',
        bulkHeaders: BULK_HEADERS.flatMap((name) => {
            const header = email.headers.find(({ key }) => key === name.toLowerCase())
            return header === undefined ? [] : [{ name, value: header.value }]
        }),
        text: email.text?.trim() ?? '',
        html: email.html === undefined ? '' : (await withoutStyles(email.html)).trim(),
        attachments: email.attachments.map((attachment) => ({
            name: attachment.filename ?? '',
            type: attachment.mimeType,
            bytes: typeof attachment.content === 'string' ? attachment.content.length : attachment.content.byteLength,
            inline: attachment.related === true || attachment.disposition === 'inline',
        })),
    }
}

// A stylesheet says nothing the mail says, and a long one in <head> would use up the body limit
// before the content. The runtime's HTML parser finds the elements as a browser would.
async function withoutStyles(html: string): Promise<string> {
    const rewriter = new HTMLRewriter().on('style', {
        element(element) {
            element.remove()
        },
    })
    try {
        return await rewriter.transform(new Response(html)).text()
    } catch {
        // The parser gives up on some markup: nesting past its memory limit, or a style element
        // whose reading depends on what surrounds it, as in a <select>
        return html
    }
}

// How much of a header value leaves the Worker, in the prompt or in a webhook body
const MAX_HEADER_CHARS = 512

export function cut(text: string, max: number): string {
    if (text.length <= max) return text
    // Keep a surrogate pair whole by cutting before it
    const end = /[\ud800-\udbff]/.test(text[max - 1] ?? '') ? max - 1 : max
    return text.slice(0, end)
}

// A short value the sender wrote, as it leaves the Worker: one line, since a decoded header or
// a model's answer can carry line breaks and control characters, and cut, since it has any length
export function oneLine(text: string, max = MAX_HEADER_CHARS): string {
    return cut(text.replaceAll(/[\p{Cc}\s]+/gu, ' ').trim(), max)
}

// The header values a webhook body can quote
export function headerValues(from: string, subject: string, to: string): Record<'from' | 'sender_domain' | 'subject' | 'to', string> {
    return {
        from: oneLine(from),
        sender_domain: oneLine(senderDomain(from)),
        subject: oneLine(subject),
        to: oneLine(to),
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

// Each mailbox in a header field, the members of a group included
function recipients(addresses: Address[] | undefined): Recipient[] {
    return (addresses ?? []).flatMap((address) => (address.group === undefined ? [address] : address.group)).map(({ address, name }) => ({ address, name }))
}

function mailbox(address: Address | undefined): { address: string; name: string } {
    const first = address?.group === undefined ? address : address.group[0]
    return { address: first?.address ?? '', name: first?.name ?? '' }
}
