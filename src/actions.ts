import { type Action, asciiMailboxDomain, isHeaderValue, isHttps, type WebhookAction } from './config'
import type { Fetch } from './llm'
import { expandEnv, MissingEnv, render } from './template'

export interface Forwardable {
    forward(rcptTo: string, headers?: Headers): Promise<unknown>
}

export interface WebhookResult {
    name: string
    status: 'sent' | 'skipped' | 'failed'
    error?: string
}

export interface Outcome {
    forwarded: string[]
    webhooks: WebhookResult[]
}

export class ForwardError extends Error {
    constructor(readonly forwarded: string[], readonly failedTo: string, cause: unknown) {
        super('forward_failed', { cause })
    }
}

export interface ActionContext {
    message: Forwardable
    headers: Record<string, string>
    values: Record<string, string>
    env: Record<string, unknown>
    fetch: Fetch
}

const WEBHOOK_TIMEOUT_MS = 10_000

// Forwards run first and a failed one fails the run, so the sending server retries and the
// mail is not lost. Webhooks are extras: their failures are reported, never thrown, since
// a retry would forward the mail again.
export async function runActions(actions: Action[], context: ActionContext): Promise<Outcome> {
    const forwarded: string[] = []
    const sent = new Set<string>()
    for (const action of actions) {
        if (action.type !== 'forward') continue
        const at = action.to.lastIndexOf('@')
        const key = action.to.slice(0, at + 1) + asciiMailboxDomain(action.to.slice(at + 1))
        if (sent.has(key)) continue
        try {
            await context.message.forward(action.to, new Headers(context.headers))
        } catch (cause) {
            throw new ForwardError(forwarded, action.to, cause)
        }
        forwarded.push(action.to)
        sent.add(key)
    }

    const webhooks = await Promise.all(
        actions.flatMap((action) => (action.type === 'webhook' ? [postWebhook(action, context)] : [])),
    )
    return { forwarded, webhooks }
}

export async function postWebhook(action: WebhookAction, { values, env, fetch }: Pick<ActionContext, 'values' | 'env' | 'fetch'>): Promise<WebhookResult> {
    const { body, missing } = render(action.body, values)
    if (body === null) return { name: action.name, status: 'skipped', error: `no value for ${missing.map((name) => `{${name}}`).join(', ')}` }

    const failed = (error: string): WebhookResult => ({ name: action.name, status: 'failed', error })
    const signal = AbortSignal.timeout(WEBHOOK_TIMEOUT_MS)
    try {
        const url = expandEnv(action.url, env)
        if (!URL.canParse(url)) return failed('the url is not valid')
        if (!isHttps(url)) return failed('the url is not https')
        const headers = new Headers()
        for (const [name, value] of Object.entries(action.headers)) {
            const expanded = expandEnv(value, env)
            // The name is from the config; the value may be a secret and stays out of the log
            if (!isHeaderValue(expanded)) return failed(`the ${name} header value is not valid`)
            headers.append(name, expanded)
        }
        headers.set('Content-Type', 'application/json')
        const response = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            // A redirect could turn POST into a bodyless GET and falsely appear successful
            redirect: 'manual',
            signal,
        })
        await response.body?.cancel()
        if (!response.ok) return failed(`HTTP ${response.status}`)
        return { name: action.name, status: 'sent' }
    } catch (error) {
        if (error instanceof MissingEnv) return failed(error.message)
        return failed(signal.aborted ? 'timeout' : 'request_failed')
    }
}
