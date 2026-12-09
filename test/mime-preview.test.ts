import PostalMime from 'postal-mime'
import { expect, it } from 'vitest'
import { mimePreview } from '../src/mime-preview'
import { stream } from './mime'

it.each([
    ['boundary*0=part; boundary*1=ition', 'partition'],
    ['BOUNDARY*1="ition";\r\n boundary*0=part', 'partition'],
    ["boundary*0*=utf-8'en'part%3; boundary*1*=A; boundary*2=%41", 'part:%41'],
    ["boundary*=utf-16le''%62%00", 'b'],
    ['boundary*0=ignored; boundary=chosen; boundary*1=too', 'chosen'],
])('reads the same body as full parsing for %s', async (params, boundary) => {
    const raw = [
        'Content-Type: multipart/mixed; ' + params, '', '--' + boundary,
        'Content-Type: application/pdf', 'Content-Disposition: attachment; filename="invoice.pdf"', '',
        'X'.repeat(1024 * 1024), '--' + boundary, 'Content-Type: text/plain', '', 'Invoice total: 42.', '--' + boundary + '--',
    ].join('\r\n')
    const full = await PostalMime.parse(raw)
    expect(full.text).toBe('Invoice total: 42.')
    const preview = await mimePreview(stream(raw), 200)
    const mail = await PostalMime.parse(preview.bytes)
    expect(mail.text).toBe(full.text)
    expect(mail.attachments[0]?.filename).toBe('invoice.pdf')
    expect(mail.attachments[0]?.content).toHaveProperty('byteLength', 0)
})

it.each(['text/plain (US-ASCII)', '(note (inner)) text/plain', 'text/plain (escaped \\) here)'])(
    'keeps the same body as full parsing for %s', async type => {
        const raw = ['Content-Type: ' + type, '', 'Invoice total: 42.'].join('\r\n')
        const full = await PostalMime.parse(raw)
        const preview = await mimePreview(stream(raw), 200)
        expect(full.text?.trimEnd()).toBe('Invoice total: 42.')
        expect((await PostalMime.parse(preview.bytes)).text).toBe(full.text)
    },
)

it('ignores commented parameters, preserves quoted parentheses and skips the file before the body', async () => {
    const raw = [
        'Content-Type: multipart/mixed (note; boundary=unused);', ' boundary="part(1)"',
        '', '--part(1)', 'Content-Type: text/plain', 'Content-Disposition: (file) attachment; filename="notes(1).txt"',
        '', 'X'.repeat(1024 * 1024), '--part(1)', 'Content-Type: text/plain', '', 'Invoice total: 42.', '--part(1)--',
    ].join('\r\n')
    const full = await PostalMime.parse(raw)
    const preview = await mimePreview(stream(raw), 200)
    const mail = await PostalMime.parse(preview.bytes)
    expect(full.text).toBe('Invoice total: 42.')
    expect(mail.text).toBe(full.text)
    expect(mail.attachments[0]?.filename).toBe('notes(1).txt')
    expect(mail.attachments[0]?.content).toHaveProperty('byteLength', 0)
    expect(preview.truncated).toBe(false)
})

it.each([
    ['mixed', ['Content-Type: message/rfc822', 'Content-Disposition: inline', 'Content-Transfer-Encoding: 8bit']],
    ['mixed', ['Content-Type: message/rfc822']],
    ['mixed', ['Content-Type: message/rfc822', 'Content-Disposition: inline(note)', 'Content-Transfer-Encoding: 8(note)bit']],
    ['digest', []],
] as const)('keeps inline forwarded mail in multipart/%s while skipping nested file contents', async (subtype, wrapper) => {
    const raw = [
        `Content-Type: multipart/${subtype}; boundary=outer`, '', '--outer', ...wrapper, '',
        'Subject: Forwarded invoice', 'Content-Type: multipart/mixed; boundary=inner', '',
        '--inner', 'Content-Type: application/pdf', 'Content-Disposition: attachment; filename="invoice.pdf"', '',
        'X'.repeat(1024 * 1024), '--inner', 'Content-Type: text/plain', '', 'Invoice total: 42.',
        '--inner--', '--outer', 'Content-Type: text/plain', '', 'Outer note.', '--outer--',
    ].join('\r\n')
    const full = await PostalMime.parse(raw)
    const preview = await mimePreview(stream(raw), 200)
    expect(preview.bytes.length).toBeLessThan(1024)
    const mail = await PostalMime.parse(preview.bytes)
    expect(mail.text).toBe(full.text)
    expect(mail.text).toContain('Forwarded invoice')
    expect(mail.text).toContain('Invoice total: 42.')
    expect(mail.text).toContain('Outer note.')
    expect(mail.attachments[0]?.filename).toBe('invoice.pdf')
    expect(mail.attachments[0]?.content).toHaveProperty('byteLength', 0)
})

it.each([
    ['Content-Disposition: attachment; filename="invoice.eml"', 'Subject: invoice\r\n\r\nInvoice total: 42.'],
    ['Content-Transfer-Encoding: base64', btoa('Subject: invoice\r\n\r\nInvoice total: 42.')],
    ['Content-Transfer-Encoding: (encoded) base64', btoa('Subject: invoice\r\n\r\nInvoice total: 42.')],
    ['Content-Transfer-Encoding: quoted-printable', 'Subject: invoice\r\n\r\nInvoice total: 42.'],
])('drops the enclosed message payload for %s', async (header, payload) => {
    const raw = ['Content-Type: message/rfc822', header, '', payload].join('\r\n')
    const preview = await mimePreview(stream(raw), 200)
    const mail = await PostalMime.parse(preview.bytes)
    expect(mail.attachments[0]?.content).toHaveProperty('byteLength', 0)
    expect(mail.text).toBeUndefined()
})

it('shares the text budget across forwarded messages', async () => {
    const forwarded = ['--b', 'Content-Type: message/rfc822', '', 'Subject: Invoice', '', 'x'.repeat(3000)]
    const raw = ['Content-Type: multipart/mixed; boundary=b', '', ...forwarded, ...forwarded, '--b--'].join('\r\n')
    const preview = await mimePreview(stream(raw), 200)
    expect(preview.truncated).toBe(true)
    expect(preview.bytes.length).toBeLessThan(4500)
})

it('drops file bytes across chunks and decodes the following text and filename', async () => {
    const encoder = new TextEncoder()
    const block = encoder.encode('A'.repeat(16_384))
    const chunks = [
        encoder.encode('Content-Type: multipart/mixed;\r\n boundary="b;1"\r\n\r\n--b;1\r\nContent-Type: image/png\r\nContent-Disposition: inline; filename*=UTF-8\'\'caf%C3%A9.png\r\n\r\n'),
        ...Array<Uint8Array>(80).fill(block),
        encoder.encode('\r\n--b;'), encoder.encode('1\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\ncaf=C3=A9\r\n--b;1--'),
    ]
    const raw = new ReadableStream<Uint8Array>({
        pull(controller) {
            const next = chunks.shift()
            if (next) controller.enqueue(next)
            else controller.close()
        },
    })
    const preview = await mimePreview(raw, 200)
    expect(preview.bytes.length).toBeLessThan(400)
    const mail = await PostalMime.parse(preview.bytes)
    expect(mail.text).toBe('café')
    expect(mail.attachments[0]?.filename).toBe('café.png')
    expect(mail.attachments[0]?.content).toHaveProperty('byteLength', 0)
})

it('bounds retained text and reserves space for the plain alternative after long HTML', async () => {
    const raw = [
        'Content-Type: multipart/alternative; boundary=alt', '', '--alt',
        'Content-Type: text/html', '', '<p>' + 'x'.repeat(120_000) + '</p>',
        '--alt', 'Content-Type: text/plain', '', 'plain alternative', '--alt--',
    ].join('\r\n')
    const preview = await mimePreview(stream(raw), 200)
    expect(preview.truncated).toBe(true)
    expect(preview.bytes.length).toBeLessThan(67_000)
    expect((await PostalMime.parse(preview.bytes)).text).toBe('plain alternative')
})
