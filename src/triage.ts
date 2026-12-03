import { type Forwardable, type Outcome, runActions, type WebhookResult } from './actions'
import type { Config, Tag } from './config'
import { createModel, type Fetch } from './llm'
import { type Mail, readMail, senderDomain } from './mail'
import { buildPrompt } from './prompt'
import { readVerdict, type Verdict } from './verdict'

export type LogLevel = 'info' | 'warn' | 'error'

// Metadata only: the subject, body and the model's reason stay out of the logs
export interface LogEntry {
    // Summary for log viewers that display only this field
    message: string
    tag: string
    by: 'llm' | 'fallback'
    mode: Config['mode']
    sender_domain: string
    forwarded?: string[]
    webhooks?: WebhookResult[]
    dropped?: string[]
    error?: string
    ms: number
}

export type Log = (level: LogLevel, entry: LogEntry) => void

export interface Deps {
    fetch: Fetch
    log: Log
    nonce: () => string
    now: () => number
}

export interface IncomingMail extends Forwardable {
    // Envelope addresses
    from: string
    to: string
    raw: ReadableStream<Uint8Array>
}

const MAX_HEADER_TEXT = 200

export async function triage(message: IncomingMail, env: Record<string, unknown>, config: Config, deps: Deps): Promise<void> {
    const started = deps.now()

    // Anything that keeps the model from deciding sends the mail to the default tag
    let mail: Mail | undefined
    let verdict: Verdict | undefined
    let error: string | undefined
    try {
        mail = await readMail(message.raw, { from: message.from, to: message.to })
        const { prompt, shown } = buildPrompt(config, mail, deps.nonce())
        const answer = await createModel(config.llm, env, deps.fetch).generate(prompt)
        verdict = readVerdict(answer, config, shown)
    } catch (caught) {
        error = describe(caught)
    }

    const tag = verdict?.tag ?? config.default
    const by = verdict === undefined ? 'fallback' : 'llm'
    // Tag mode labels mail and handles all of it the default way, to watch the model first
    const acting = config.mode === 'route' ? tag : config.default

    const headers: Record<string, string> = { 'X-Triage': `${tag.name}; by=${by}; mode=${config.mode}` }
    const reason = headerText(verdict?.reason ?? error ?? '')
    if (reason !== '') headers['X-Triage-Reason'] = reason

    const values: Record<string, string> = {
        tag: tag.name,
        from: mail?.from ?? '',
        sender_domain: senderDomain(mail?.from ?? ''),
        subject: mail?.subject ?? '',
        to: message.to,
        // A tag's params mean nothing to another tag's actions
        ...(verdict !== undefined && acting === verdict.tag ? verdict.params : {}),
    }

    const entry = (outcome?: Outcome): LogEntry => ({
        message: summary(tag, by, acting),
        tag: tag.name,
        by,
        mode: config.mode,
        sender_domain: values.sender_domain!,
        ...(outcome !== undefined && { forwarded: outcome.forwarded, webhooks: outcome.webhooks }),
        ...(verdict !== undefined && verdict.dropped.length > 0 && { dropped: verdict.dropped }),
        ...(error !== undefined && { error }),
        ms: deps.now() - started,
    })

    let outcome: Outcome
    try {
        outcome = await runActions(acting.actions, { message, headers, values, env, fetch: deps.fetch })
    } catch (caught) {
        deps.log('error', { ...entry(), error: `forward failed: ${describe(caught)}` })
        throw caught
    }
    const troubled = error !== undefined || outcome.webhooks.some((webhook) => webhook.status !== 'sent')
    deps.log(troubled ? 'warn' : 'info', entry(outcome))
}

function summary(tag: Tag, by: string, acting: Tag): string {
    return acting === tag ? `${tag.name} by ${by}` : `${tag.name} by ${by}, handled as ${acting.name}`
}

// Header values must be one line of ASCII; the reason comes from the model and errors from anywhere
function headerText(text: string): string {
    const chars = Array.from(text.replaceAll(/[\p{Cc}\s]+/gu, ' ').trim()).slice(0, MAX_HEADER_TEXT)
    const line = chars.join('')
    // Plain ASCII that looks like an encoded-word would be decoded by the reader, so it is encoded too
    if (/^[\x20-\x7e]*$/.test(line) && !line.includes('=?')) return line
    return encodedWords(chars)
}

// RFC 2047 caps an encoded-word at 75 characters: "=?UTF-8?B?" and "?=" leave 63 for base64, or 45 bytes
const MAX_WORD_BYTES = 45

// Each word ends on a whole character, since a reader decodes the words one by one
function encodedWords(chars: string[]): string {
    const encoder = new TextEncoder()
    const words: string[] = []
    let bytes: number[] = []
    for (const char of chars) {
        const encoded = encoder.encode(char)
        if (bytes.length + encoded.length > MAX_WORD_BYTES) {
            words.push(encodedWord(bytes))
            bytes = []
        }
        bytes.push(...encoded)
    }
    if (bytes.length > 0) words.push(encodedWord(bytes))
    return words.join(' ')
}

function encodedWord(bytes: number[]): string {
    return `=?UTF-8?B?${btoa(String.fromCharCode(...bytes))}?=`
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}
