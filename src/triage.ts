import { APIError as AnthropicAPIError } from '@anthropic-ai/sdk'
import { APIError as OpenAIAPIError } from 'openai'
import { type Forwardable, ForwardError, type Outcome, postWebhook, runActions, type WebhookResult } from './actions'
import type { Config } from './config'
import { createModel, type Fetch, ModelError } from './llm'
import { headerValues, type Mail, readHeaderMetadata, readMail } from './mail'
import { buildPrompt } from './prompt'
import { matchRule } from './rules'
import { readVerdict, type Verdict, VerdictError } from './verdict'

export type LogLevel = 'info' | 'warn' | 'error'

// Metadata only: the subject, body and the model's reason stay out of the logs
export interface LogEntry {
    // Summary for log viewers that display only this field
    message: string
    // Absent for mail that was never classified
    tag?: string
    by?: 'llm' | 'rule' | 'fallback'
    // The rule that matched, when one decided
    rule?: string
    // The configured model, when it decided
    model?: string
    // The forwarded mail's X-Triage-Id, to match a delivered mail to its line. Absent when tag is
    triage_id?: string
    sender_domain: string
    forwarded?: string[]
    failed_to?: string
    // The tag's webhooks, or the error actions when the mail was not delivered
    webhooks?: WebhookResult[]
    fallback?: FallbackDiagnostic['fallback']
    provider_status?: number
    error?: ErrorCode
    // The runtime's reason for a failed forward
    detail?: string
    ms: number
}

// Each means the mail was not delivered. An unforwardable one is rejected; after the others
// the sending server tries again.
type ErrorCode = 'forward_failed' | 'action_failed' | 'unforwardable'

export type Log = (level: LogLevel, entry: LogEntry) => void

export interface Deps {
    fetch: Fetch
    id: () => string
    log: Log
    nonce: () => string
    now: () => number
}

export interface IncomingMail extends Forwardable {
    // Envelope addresses
    from: string
    to: string
    headers: Headers
    canBeForwarded: boolean
    setReject(reason: string): void
    rawSize: number
    raw: ReadableStream<Uint8Array>
}

const MAX_HEADER_TEXT = 200
const MAX_PARSE_BYTES = 20 * 1024 * 1024
const MAX_DETAIL = 200
// Any other model name would break the "; name=value" form of X-Triage
const PLAIN_MODEL = /^[A-Za-z0-9._:/-]+$/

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

    // The error actions run before a failure is thrown. One that fails is only reported,
    // so it cannot take the place of the error it was reporting.
    const reportError = async (error: ErrorCode, values: Record<string, string>, detail = ''): Promise<{ webhooks?: WebhookResult[] }> => {
        if (config.errorActions.length === 0) return {}
        const context = { values: { ...values, error, detail }, env, fetch: deps.fetch }
        return { webhooks: await Promise.all(config.errorActions.map((action) => postWebhook(action, context))) }
    }

    // forward() would fail on every retry, so the mail is not read and the model is not asked.
    // Rejecting it tells the sender at once, where a failure would be retried for days and
    // run the error actions each time. Only an explicit false counts, so a runtime without the
    // property cannot turn all mail away.
    if (message.canBeForwarded === false) {
        // First, so that it stands even if the Worker is stopped while an error action hangs
        message.setReject('This message cannot be delivered')
        const { from, subject } = readHeaderMetadata(message.headers)
        const values = headerValues(from, subject, message.to)
        const reported = await reportError('unforwardable', values)
        deps.log('error', { message: 'unforwardable', error: 'unforwardable', sender_domain: values.sender_domain, ...reported, ms: deps.now() - started })
        return
    }

    // A rule decides from the headers and the envelope, so its mail is not read and the model is not asked.
    // Anything that keeps the model from deciding the rest sends the mail to the default tag.
    const header = readHeaderMetadata(message.headers)
    const rule = matchRule(config.rules, { ...header, to: message.to })
    let mail: Mail | undefined
    let verdict: Verdict | undefined
    let diagnostic: FallbackDiagnostic | undefined
    if (rule === undefined) {
        if (message.rawSize > MAX_PARSE_BYTES) {
            diagnostic = { fallback: 'message_too_large' }
        } else {
            try {
                mail = await readMail(message.raw, message)
                const prompt = buildPrompt(config, mail, deps.nonce())
                const answer = await createModel(config.llm, env, deps.fetch).generate(prompt)
                verdict = readVerdict(answer, config)
            } catch (caught) {
                diagnostic = fallbackDiagnostic(caught)
            }
        }
    }

    const tag = rule?.tag ?? verdict?.tag ?? config.defaultTag
    const by = rule !== undefined ? 'rule' : verdict === undefined ? 'fallback' : 'llm'

    const model = verdict === undefined ? undefined : config.llm.model
    const id = deps.id()
    const named = rule !== undefined ? `; rule=${rule.name}` : model !== undefined && PLAIN_MODEL.test(model) ? `; model=${model}` : ''
    const headers: Record<string, string> = { 'X-Triage': `${tag.name}; by=${by}${named}`, 'X-Triage-Id': id }
    const reason = headerText(verdict?.reason ?? diagnostic?.fallback ?? '')
    if (reason !== '') headers['X-Triage-Reason'] = reason

    const { from, subject } = mail ?? header
    const values: Record<string, string> = {
        tag: tag.name,
        ...headerValues(from, subject, message.to),
        ...verdict?.params,
    }

    const entry = (outcome?: Outcome): LogEntry => ({
        message: `${tag.name} by ${by}`,
        tag: tag.name,
        by,
        ...(rule !== undefined && { rule: rule.name }),
        ...(model !== undefined && { model }),
        triage_id: id,
        sender_domain: values.sender_domain!,
        ...(outcome !== undefined && { forwarded: outcome.forwarded, webhooks: outcome.webhooks }),
        ...diagnostic,
        ms: deps.now() - started,
    })

    let outcome: Outcome
    try {
        outcome = await runActions(tag.actions, { message, headers, values, env, fetch: deps.fetch })
    } catch (caught) {
        if (caught instanceof ForwardError) {
            const cause = caught.cause instanceof Error ? caught.cause.message : String(caught.cause)
            const detail = cause.replaceAll(/\s+/g, ' ').slice(0, MAX_DETAIL)
            const reported = await reportError('forward_failed', values, detail)
            deps.log('error', { ...entry(), error: 'forward_failed', detail, forwarded: caught.forwarded, failed_to: caught.failedTo, ...reported })
        } else {
            deps.log('error', { ...entry(), error: 'action_failed', ...(await reportError('action_failed', values)) })
        }
        throw caught
    }
    const troubled = diagnostic !== undefined || outcome.webhooks.some((webhook) => webhook.status !== 'sent')
    deps.log(troubled ? 'warn' : 'info', entry(outcome))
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
