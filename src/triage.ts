import { APIError as AnthropicAPIError } from '@anthropic-ai/sdk'
import { APIError as OpenAIAPIError } from 'openai'
import { type Forwardable, ForwardError, type Outcome, runActions, type WebhookResult } from './actions'
import type { Config, Tag } from './config'
import { createModel, type Fetch, ModelError } from './llm'
import { headerValues, type Mail, readHeaderMetadata, readMail } from './mail'
import { buildPrompt } from './prompt'
import { readVerdict, type Verdict, VerdictError } from './verdict'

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
    failed_to?: string
    webhooks?: WebhookResult[]
    dropped?: string[]
    // Triage fields the mail arrived with, which the forwarded copy keeps next to ours
    forged_headers?: string[]
    fallback?: FallbackDiagnostic['fallback']
    provider_status?: number
    error?: 'forward_failed' | 'action_failed'
    // The runtime's reason for a failed forward
    detail?: string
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
    headers: Headers
    rawSize: number
    raw: ReadableStream<Uint8Array>
}

const MAX_HEADER_TEXT = 200
const MAX_PARSE_BYTES = 20 * 1024 * 1024
const MAX_DETAIL = 200
const TRIAGE_HEADERS = ['x-triage', 'x-triage-reason']

interface FallbackDiagnostic {
    fallback: 'provider_error' | 'invalid_verdict' | 'triage_error' | 'message_too_large'
    provider_status?: number
}

function fallbackDiagnostic(caught: unknown): FallbackDiagnostic {
    if (caught instanceof VerdictError) return { fallback: 'invalid_verdict' }
    if (caught instanceof AnthropicAPIError || caught instanceof OpenAIAPIError) {
        const status = caught.status
        if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
            return { fallback: 'provider_error', provider_status: status }
        }
        return { fallback: 'provider_error' }
    }
    if (caught instanceof ModelError) return { fallback: 'provider_error' }
    return { fallback: 'triage_error' }
}

export async function triage(message: IncomingMail, env: Record<string, unknown>, config: Config, deps: Deps): Promise<void> {
    const started = deps.now()

    // Anything that keeps the model from deciding sends the mail to the default tag
    let mail: Mail | undefined
    let verdict: Verdict | undefined
    let diagnostic: FallbackDiagnostic | undefined
    if (message.rawSize > MAX_PARSE_BYTES) {
        diagnostic = { fallback: 'message_too_large' }
    } else {
        try {
            mail = await readMail(message.raw, message)
            const { prompt, shown } = buildPrompt(config, mail, deps.nonce())
            const answer = await createModel(config.llm, env, deps.fetch).generate(prompt)
            verdict = readVerdict(answer, config, shown)
        } catch (caught) {
            diagnostic = fallbackDiagnostic(caught)
        }
    }

    const tag = verdict?.tag ?? config.default
    const by = verdict === undefined ? 'fallback' : 'llm'
    // Tag mode labels mail and handles all of it the default way, to watch the model first
    const acting = config.mode === 'route' ? tag : config.default

    // forward() adds fields but cannot remove the sender's, so a forged copy can only be reported
    const forged = TRIAGE_HEADERS.filter((name) => message.headers.has(name))
    const headers: Record<string, string> = { 'X-Triage': `${tag.name}; by=${by}; mode=${config.mode}` }
    const reason = headerText(verdict?.reason ?? diagnostic?.fallback ?? '')
    if (reason !== '') headers['X-Triage-Reason'] = reason

    const { from, subject } = mail ?? readHeaderMetadata(message.headers)
    const values: Record<string, string> = {
        tag: tag.name,
        ...headerValues(from, subject, message.to),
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
        ...(forged.length > 0 && { forged_headers: forged }),
        ...diagnostic,
        ms: deps.now() - started,
    })

    let outcome: Outcome
    try {
        outcome = await runActions(acting.actions, { message, headers, values, env, fetch: deps.fetch })
    } catch (caught) {
        if (caught instanceof ForwardError) {
            const cause = caught.cause instanceof Error ? caught.cause.message : String(caught.cause)
            const detail = cause.replaceAll(/\s+/g, ' ').slice(0, MAX_DETAIL)
            deps.log('error', { ...entry(), error: 'forward_failed', detail, forwarded: caught.forwarded, failed_to: caught.failedTo })
        } else {
            deps.log('error', { ...entry(), error: 'action_failed' })
        }
        throw caught
    }
    const troubled = diagnostic !== undefined || forged.length > 0 || outcome.webhooks.some((webhook) => webhook.status !== 'sent')
    deps.log(troubled ? 'warn' : 'info', entry(outcome))
}

function summary(tag: Tag, by: string, acting: Tag): string {
    return acting === tag ? `${tag.name} by ${by}` : `${tag.name} by ${by}, handled as ${acting.name}`
}

// Header values must be one line of ASCII
function headerText(text: string): string {
    const chars = Array.from(text.replaceAll(/[\p{Cc}\s]+/gu, ' ').trim()).slice(0, MAX_HEADER_TEXT)
    const line = chars.join('')
    // Plain ASCII that looks like an encoded-word would be decoded by the reader, so it is encoded too
    if (/^[\x20-\x7e]*$/.test(line) && !line.includes('=?')) return line
    return encodedWords(chars)
}

// RFC 2047 caps an encoded-word at 75 characters: "=?UTF-8?B?" and "?=" leave 63 for base64, or 45 bytes
const MAX_WORD_BYTES = 45
// RFC 5322 caps a line at 998 characters, and a Headers value cannot be folded onto more lines
const MAX_ENCODED_REASON = 998 - 'X-Triage-Reason: '.length

// Each word ends on a whole character, since a reader decodes the words one by one
function encodedWords(chars: string[]): string {
    const encoder = new TextEncoder()
    let value = ''
    let bytes: number[] = []
    const addWord = (): boolean => {
        const word = encodedWord(bytes)
        const next = value === '' ? word : `${value} ${word}`
        if (next.length > MAX_ENCODED_REASON) return false
        value = next
        bytes = []
        return true
    }
    for (const char of chars) {
        const encoded = encoder.encode(char)
        if (bytes.length + encoded.length > MAX_WORD_BYTES && !addWord()) return value
        bytes.push(...encoded)
    }
    if (bytes.length > 0) addWord()
    return value
}

function encodedWord(bytes: number[]): string {
    return `=?UTF-8?B?${btoa(String.fromCharCode(...bytes))}?=`
}
