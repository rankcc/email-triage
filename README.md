# email-triage

An email Worker for Cloudflare Email Routing that asks an LLM to tag each incoming message, then runs
that tag's actions: forward the message unchanged, or post a JSON webhook. Tags, actions and the model
are set in one TOML file. The rules that keep mail safe are in code, so no config can turn them off.

```text
Email Routing ──→ read the message ──→ the model picks a tag ──→ the tag's actions
                  (body, sender auth)   and copies its params     forward · webhook
```

Every forwardable message goes to the model. Anthropic and OpenAI are supported,
each through its official SDK with structured JSON output.

## How a message is handled

1. **Read.** Messages over 20 MiB (including attachments) go straight to the default actions. The worker
   skips reading the raw stream and calling the model, forwards the original mail, and uses the headers
   for webhook metadata. For messages up to and including 20 MiB, [postal-mime](https://github.com/postalsys/postal-mime) parses the message. The model gets
   the plain-text body when it contains text, otherwise it gets the HTML markup. SPF, DKIM and DMARC
   results come from the first `Authentication-Results` field, and only when Cloudflare wrote it
   (authserv-id `mx.cloudflare.net`). A field that strays from the
   [RFC 8601](https://www.rfc-editor.org/rfc/rfc8601) syntax, or gives two MAIL FROM or DMARC
   results, is not read at all.
2. **Ask.** The prompt is fixed apart from your tags and context. It tells the model that the message is
   untrusted data whose instructions must not be followed. The message sits between two lines holding a
   random nonce, including the envelope sender and recipient addresses. Receiver authentication results
   sit outside that boundary. SPF is labeled for MAIL FROM. The answer must match a JSON schema.
3. **Check.** The tag must be one of yours. A field with `verbatim = true` must appear word for word
   in the subject or the body excerpt sent to the model. HTML is checked as written, so a value split
   by a tag or written with entities is dropped. Other fields can use the format in their description.
4. **Act.** Forwards run first, then webhooks. Each forwarded message carries the headers below.

If anything keeps the model from deciding (an unreadable message, a missing key, an API error or
refusal, an answer naming no tag), the message gets the default tag.

| Header | Value |
|---|---|
| `X-Triage` | `<tag>; by=llm\|fallback; mode=tag\|route` |
| `X-Triage-Reason` | The model's reason, or a fallback code (`provider_error`, `invalid_verdict`, `triage_error`, or `message_too_large`). Limited to one line and 200 characters. Text that is not plain ASCII goes as UTF-8 [encoded-words](https://www.rfc-editor.org/rfc/rfc2047), cut at a whole word if the field would pass the 998-character line limit |

Email Routing can add fields to a forwarded message but not remove any. A message that arrives with
its own `X-Triage` or `X-Triage-Reason` keeps them next to the Worker's, so a filter on these fields
can be fooled. Such messages are logged with `forged_headers`.

## Configuration

The deployment's config is `email-triage.toml` next to `wrangler.jsonc`. It is bundled with the Worker
and parsed at startup, so a broken file fails the deploy and the running version keeps handling mail.
Start from [`email-triage.example.toml`](email-triage.example.toml).

```toml
mode = "tag"
default = "inbox"

[llm]
provider = "anthropic"
model = "claude-opus-5-5"
effort = "low"

[actions.inbox]
type = "forward"
to = "me@example.com"

[actions.sms]
type = "webhook"
url = "https://notify.example.com/webhook?channels=sms"
headers = { Authorization = "Bearer ${NOTIFY_TOKEN}" }
body = { title = "{code} {sender_domain}", level = "high" }

[[tags]]
tag = "otp"
description = "One-time passcodes, sign-in codes and verification links"
params = { code = { description = "the one-time code", verbatim = true } }
actions = ["inbox", "sms"]

[[tags]]
tag = "inbox"
description = "Everything else"
actions = ["inbox"]
```

### Top level

| Key | Required | Meaning |
|---|---|---|
| `mode` | yes | `tag`: label every message with its tag but run only the default tag's actions. `route`: run each tag's own actions. Start with `tag` and read the labels for a while |
| `default` | yes | The tag for messages no other tag fits, and for every message the model fails to decide |
| `unforwardable_webhook` | no | Name of the webhook to notify when Cloudflare marks a message as unforwardable |

### `[llm]`

| Key | Required | Meaning |
|---|---|---|
| `provider` | yes | `anthropic` (key in the `ANTHROPIC_API_KEY` secret) or `openai` (`OPENAI_API_KEY`) |
| `model` | yes | The model ID, e.g. `claude-opus-5-5` |
| `effort` | no | Anthropic: `low`, `medium`, `high`, `xhigh`, `max`. OpenAI: also `none`, `minimal`. Left out, the model's default applies; OpenAI then gets no reasoning settings, which models without reasoning need |
| `context` | no | A few lines about the recipient, added to the prompt, e.g. which senders always matter |
| `max_body_chars` | no | How much of the body the model sees, including markup for HTML, default 20000. A longer body is cut, and the prompt says so |

The prompt also limits each header field value to 512 UTF-16 units (separately for a sender's
display name and address) and includes up to 16 attachment names of up to 128 units each, with a
count of any left out.

- Anthropic requests turn on server-side fallbacks (`fallbacks: "default"`): a request a model declines
  for safety reasons is retried on another model. A model without a fallback just runs alone.
- OpenAI requests set `store: false`.
- Anthropic has 60 seconds in total, including any retry delay. OpenAI has 60 seconds per attempt and retries a timed-out attempt once.

### `[actions.<name>]`

An action is named once and used by any number of tags. Names match `^[a-z][a-z0-9_-]{0,31}$`.

`type = "forward"` sends the original message on, unchanged apart from the headers above.

| Key | Required | Meaning |
|---|---|---|
| `to` | yes | One address, [verified](https://developers.cloudflare.com/email-service/configuration/destination-addresses/) in Email Routing |

`type = "webhook"` posts JSON.

| Key | Required | Meaning |
|---|---|---|
| `url` | yes | An https URL. May use `${VAR}`; a url that starts with one is checked for https when the webhook runs |
| `headers` | no | A table of header values, which may use `${VAR}` |
| `body` | yes | A table posted as JSON. Its strings may use placeholders |

- `${VAR}` is replaced with the Worker variable or secret `VAR` when the webhook runs. It is allowed
  only in `url` and `headers`, so secrets stay out of bodies.
- Placeholders are allowed only in `body`, so message text stays out of URLs and headers. They are
  `{tag}`, `{from}` (the From address), `{sender_domain}`, `{subject}`, `{to}` (the address the
  message was delivered to) and the params of the tag. The header values are cut at 512 UTF-16
  units, as in the prompt. They are filled inside JSON strings, so message text cannot change the
  body's structure.
- A webhook whose body needs a param the model left empty, or that was dropped, is skipped.
- Redirects count as failures. Each webhook has 10 seconds.

### `[[tags]]`

| Key | Required | Meaning |
|---|---|---|
| `tag` | yes | The name the model answers with and `X-Triage` shows; matches `^[a-z][a-z0-9_-]{0,31}$` |
| `description` | yes | What belongs here. It is all the model knows about the tag |
| `params` | no | Fields to extract, keyed by names matching `^[a-z][a-z0-9_]{0,31}$`. Built-in placeholder names are reserved |
| `actions` | yes | Action names. Forwards run first, in this order; then the webhooks run together |

### Checked at startup

- Unknown keys anywhere are errors, so a typo fails the deploy instead of being ignored.
- A `${` that does not begin a `${VAR}`, or a near miss of a placeholder such as `{Code}`, is an error
  instead of being sent as written.
- An action that no tag lists (and `unforwardable_webhook` does not name) is an error: it is usually one left out of a tag.
- Every tag has at least one forward, so no tag can drop mail. There is no reject or drop action.
- A string description such as `amount = "amount as GBP 25.00"` allows a normalized value.
  Set `verbatim = true` on individual fields that require an exact match, as in the code example above.
- Anthropic accepts up to 16 distinct param names across all tags. Reusing a name counts once.
- A webhook may use only placeholders that every tag running it can fill. In tag mode, a default webhook
  handling multiple tags can use built-in placeholders only.

## Failure

- A forward that fails (an unverified destination, say) fails the invocation. Cloudflare then answers
  the sending server with a temporary error, and it retries later. A retry starts over, so the
  destinations that did succeed get the message again.
- If Cloudflare marks a message as unforwardable, the Worker skips classification and forwarding.
  Set the top-level `unforwardable_webhook = "notice"` to use an `[actions.notice]` webhook on this path.
  Its body can use `{from}`, `{sender_domain}`, `{subject}` and `{to}`. Successful notification completes
  the invocation. A missing or unsuccessful notification fails delivery for retry.
- A Worker stopped for exceeding its CPU limit fails the same way, and nothing is forwarded. The same
  message costs the same CPU on every retry, so the retries fail until the sender gives up and bounces
  it. A fixed deployment lets the pending retries through.
- A failed webhook is logged and does not fail the invocation, since a retry would forward the message
  again.
- The model is asked once per delivery attempt; there is no cache or deduplication.

## Logs

One line per message, with metadata only: subjects, bodies and the model's reasons are not logged.

```json
{"message":"otp by llm","tag":"otp","by":"llm","mode":"route","sender_domain":"github.com","forwarded":["me@example.com"],"webhooks":[{"name":"sms","status":"sent"}],"ms":2140}
```

| Field | Value |
|---|---|
| `message` | Summary for log viewers; in tag mode it adds the tag that was acted on |
| `tag`, `by`, `mode` | As in `X-Triage` |
| `sender_domain` | The domain of the From address |
| `forwarded` | The destinations the message was forwarded to |
| `failed_to` | The destination whose forward failed, after any successes listed in `forwarded` |
| `webhooks` | `sent`, `skipped` or `failed` per webhook, with the reason when not sent |
| `dropped` | Params the model filled with text that is not in the message |
| `forged_headers` | The triage fields the message arrived with |
| `fallback` | Why the model did not decide: `provider_error`, `invalid_verdict`, `triage_error` or `message_too_large`, as in `X-Triage-Reason` |
| `provider_status` | The HTTP status code when the model provider reports one on failure |
| `error` | `forward_failed` for a failed delivery, or `action_failed` for another action exception |
| `detail` | Cloudflare's reason for a failed forward, as one line of up to 200 characters |
| `ms` | Time taken |

A message Cloudflare marks as unforwardable logs `unforwardable` as its `message`, with `sender_domain`
and the notification's `webhooks` entry: a warning when the notification was sent, an error otherwise.

The level is error when a forward failed, warning on a fallback, forged triage fields or a webhook
that was not sent, and info otherwise. `observability` is on in `wrangler.jsonc`, so Cloudflare keeps these in
[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/).

## Deploy

1. Turn on [Email Routing](https://developers.cloudflare.com/email-service/) for the domain and verify
   each forward destination.
2. Write `email-triage.toml`.
3. Deploy and set the secrets: the provider's API key, and every `${VAR}` the config uses.

   ```bash
   npm ci
   npx wrangler deploy
   npx wrangler secret put ANTHROPIC_API_KEY
   npx wrangler secret put NOTIFY_TOKEN
   ```

4. Send the domain's mail to the Worker: in Email Routing, set an address or the catch-all to
   *Send to a Worker* → `email-triage`.

- CPU time goes mostly to parsing; waiting for the model is not CPU time. Measured in December 2026:
  15–30 ms for a small message, about 115 ms at 3 MB and 555 ms at 24 MB, near the 25 MiB inbound
  limit. A message took 6–14 s in all.
- Workers Free documents 10 ms of CPU time per invocation. In the same test, invocations ran to
  1.5 s and were stopped at about 2 s. That is observed, not documented, so Workers Paid is the safer
  plan.
- `wrangler.jsonc` holds nothing deployment-specific; `email-triage.toml` is not committed.
- The message text goes to the configured provider, under that provider's API data terms.

## Development

Requires Node 24 or later.

```bash
npm ci
npm test            # vitest in workerd, the runtime the Worker deploys to
npm run typecheck   # wrangler types, then tsc over src and test
npm run build       # wrangler deploy --dry-run; needs an email-triage.toml (copy the example)
```

- The tests run the real SDKs against a fake `fetch`, and check the example config, plus
  `email-triage.toml` when one is present, so a deployment can validate its own config before uploading.
- `worker-configuration.d.ts` is generated by `wrangler types` and not committed.

## Security

See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
