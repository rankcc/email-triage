// Builds raw RFC 5322 messages for tests, with only the structure the triage reads
export interface TestMail {
    from?: string | undefined
    to?: string | undefined
    subject?: string | undefined
    text?: string | undefined
    html?: string | undefined
    headers?: Record<string, string>
    attachments?: { filename: string | null; type: string; content: string; inline?: boolean }[]
}

export const DEFAULT_MAIL = {
    from: 'GitHub <noreply@github.com>',
    to: 'me@example.net',
    subject: 'Your sign-in code',
    text: 'Your code is 482913. It expires in 10 minutes.',
}

export function mime(mail: TestMail = DEFAULT_MAIL): string {
    const lines: string[] = []
    if (mail.from !== undefined) lines.push(`From: ${mail.from}`)
    if (mail.to !== undefined) lines.push(`To: ${mail.to}`)
    if (mail.subject !== undefined) lines.push(`Subject: ${encodeWord(mail.subject)}`)
    lines.push('Date: Wed, 02 Dec 2026 10:00:00 +0000', 'Message-ID: <test@example.com>', 'MIME-Version: 1.0')
    for (const [name, value] of Object.entries(mail.headers ?? {})) lines.push(`${name}: ${value}`)

    const parts: string[][] = []
    const texts: string[][] = []
    if (mail.text !== undefined) texts.push(textPart('plain', mail.text))
    if (mail.html !== undefined) texts.push(textPart('html', mail.html))
    if (texts.length === 2) parts.push(multipart('alternative', 'alt-boundary', texts))
    else parts.push(...texts)
    for (const attachment of mail.attachments ?? []) {
        const disposition = attachment.inline ? 'inline' : 'attachment'
        const name = attachment.filename === null ? '' : `; filename="${attachment.filename}"`
        parts.push([
            `Content-Type: ${attachment.type}`,
            `Content-Disposition: ${disposition}${name}`,
            'Content-Transfer-Encoding: base64',
            '',
            btoa(attachment.content),
        ])
    }

    const body = parts.length === 1 ? parts[0]! : multipart('mixed', 'mixed-boundary', parts)
    return [...lines, ...body].join('\r\n') + '\r\n'
}

function multipart(subtype: string, boundary: string, parts: string[][]): string[] {
    const lines = [`Content-Type: multipart/${subtype}; boundary="${boundary}"`, '']
    for (const part of parts) lines.push(`--${boundary}`, ...part)
    lines.push(`--${boundary}--`)
    return lines
}

export function stream(text: string): ReadableStream<Uint8Array> {
    return new Blob([text]).stream()
}

function textPart(subtype: 'plain' | 'html', content: string): string[] {
    return [
        `Content-Type: text/${subtype}; charset=utf-8`,
        'Content-Transfer-Encoding: base64',
        '',
        base64(content),
    ]
}

function encodeWord(text: string): string {
    return /^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${base64(text)}?=`
}

function base64(text: string): string {
    return btoa(String.fromCharCode(...new TextEncoder().encode(text)))
}
