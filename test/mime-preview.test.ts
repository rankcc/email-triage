import PostalMime from 'postal-mime'
import { expect, it } from 'vitest'
import { mimePreview } from '../src/mime-preview'
import { stream } from './mime'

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
