# Muscovado

Muscovado is a self-hosted JSON input/output service with a mobile chat
interface. Connect a workflow, model or other program through an HTTP handler.
The web service handles login, the conversation list and voice drafts. A separate
application gateway handles message routing and application-specific history. The bundled Hermes
integration also supports token streaming, tool activity and generated images.

For a tested client example, adapter contracts and troubleshooting, see the [中文应用接入指南](docs/INTEGRATION.md).

## Connect a handler

Set these fields in `server/config.json` and restart the gateway:

```json
{"backend": "http", "handler_url": "http://127.0.0.1:9000/process"}
```

Muscovado POSTs `{"input": <JSON value>, "session_id": "..."}` to that URL.
Return one JSON object containing an `output` field (up to 1 MiB for the full
response). The value may be text, a number, a boolean, null, an array or an
object. Implement business logic in any language. The handler receives the
current input and a stable session ID and can use that ID for context.
Completed turns are saved locally in SQLite, grouped by handler and session.

New generated configurations select `echo`, a local round-trip handler for
trying the service. Set `backend` to `hermes` for Hermes Agent. Existing
configurations without a backend setting continue to select Hermes.

## Application gateway

The gateway is an independent process. Run `python3 server/gateway.py` alongside
`python3 server/authd.py` for development. The systemd installer starts both.
They communicate through a private Unix socket in `server/state/`. ASR and
transcript correction run through the web service independently of the gateway.

Keep the existing `backend` as the default for new conversations and existing
session IDs. Add named applications in the same config, for example:

```json
{
  "backend": "hermes",
  "applications": {
    "team": {"type": "app", "url": "http://127.0.0.1:9101"}
  }
}
```

An app adapter implements three endpoints under its URL:

| Request | Response |
| --- | --- |
| `GET /sessions` | `{"sessions":[{"id":"room-1","title":"Team","at":1700000000000}]}` (Unix milliseconds) |
| `GET /history?id=room-1` | `{"messages":[{"role":"assistant","text":"Hello"}]}` in chronological order; use `user` for outgoing text |
| `POST /send` with `{"session_id":"room-1","input":"Hello"}` | `{"accepted":true}` for asynchronous delivery, or `{"output":"Reply"}` |

The gateway combines the lists and scopes each app's IDs. The browser polls
for incoming conversations and messages while visible. Selecting a listed
conversation routes replies back to its app. API clients can start a new
conversation on a named connection by including `source` in the first POST.
Platform credentials and platform-specific synchronization belong in the
adapter. An external chat platform needs a matching adapter.

### Session panels

An app can push a session-specific image, text, progress or a choice of actions
to `POST /api/panel/push` with its own bearer token. Add a unique `panel_token`
to that app's config and handle `POST /panel/action` to receive button clicks.
The gateway stores the latest snapshot per source and local session ID. Its
version protects against stale buttons and delayed callbacks. Existing adapters
can continue using just the three chat endpoints.

See the [integration guide, section 4](docs/INTEGRATION.md) and
[local demo](examples/panel_app.py). Run `python3 -B -m unittest discover -s tests`
to check authentication, routing, concurrent updates and image compatibility.

## Voice correction

Release to send the transcript, or swipe up before releasing to keep it as an editable draft. A new long press replaces the draft. To automatically
proofread it there, configure a Chat Completions-compatible text model in
`server/config.json` and restart Muscovado. For example, with a local model
server, set `correction_url` to
`http://127.0.0.1:8000/v1/chat/completions` and `correction_model` to its
served model ID. For endpoints requiring a bearer token, supply
`MUSCOVADO_CORRECTION_API_KEY` in the web service environment.

Only transcript text goes to that endpoint. Automatic sending waits for successful
correction. If correction fails, the original stays in the composer. The × button
clears the draft and cancels pending correction.

## Call the service

After login, read `csrf` from `GET /api/session`. Send the session cookie, an
allowed Origin and that token as `X-CSRF` on `POST /api/io`. For example:

```json
{"input":{"operation":"translate","text":"你好","language":"en"}}
```

The response is newline-delimited JSON. For a translation handler it could be:

```jsonl
{"type":"init","session_id":"aipanel-123abc"}
{"type":"output","output":{"text":"Hello"}}
{"type":"done","session_id":"aipanel-123abc"}
```

Include the returned `session_id` in the next request to continue. A failed
handler emits a terminal `error` event with an `error` string. Requests accept
up to 64 KiB of JSON. The Hermes adapter accepts text input up to 4000
characters. The browser uses the compatible `/api/chat` endpoint and displays
structured results as formatted JSON text. HTTP handlers return one complete
result per request. For HTTP handlers, status reports gateway readiness;
upstream errors are reported when a request runs.

---

## What this is

A working chat frontend focused on the problems that actually show up when you
build conversational AI for a phone browser:

- **One control, not a row of buttons** — tap to type, hold to speak, hold and
  swipe up to cancel
- **Server-side speech recognition** — no dependency on the browser's built-in
  `SpeechRecognition`, which is unavailable on many networks
- **Streaming markdown rendering** — headings, lists, tables, fenced code
- **A 28px activity bar** while waiting, showing what the backend is doing
- **Conversation sidebar** with context continuation
- **Image display** — images returned by the backend slide out from the top
  edge of the input bar
- **Tuned for iOS Safari** — consistent full-screen background and keyboard
  tracking

Genericity comes from the **protocol**, not the code layout. Implement the
[backend contract](#backend-contract) and the frontend works unchanged.

## What this is not

An honest list, so nobody is surprised:

| Capability | Status |
|---|---|
| Text chat + streaming markdown | ✅ complete |
| Voice input (server-side ASR) | ✅ complete |
| History + context continuation | ✅ complete |
| Image **display** (images from the backend) | ✅ complete |
| Image **upload** (user sends images to the model) | ❌ **not implemented** |
| Multiple images in the preview | ❌ one at a time |
| Frontend state persistence | ❌ reload starts a new chat |
| Multi-user / roles | ❌ single password |
| Streaming ASR (words appear as you speak) | ❌ record, then transcribe |

Image upload is the biggest gap. The preview panel and the `/api/image` read
path already exist; what's missing is the upload path — pick image → encode →
send with the message → hand it to the model.

---

## Reference backend

The repo ships a complete, working Hermes backend:

```
server/authd.py    auth + static files + gateway proxy + voice draft APIs
server/gateway.py  application connections, session aggregation and routing
server/panels.py   panel storage, validation and action dispatch
server/asr_api.py  local speech recognition (sherpa-onnx Paraformer)
```

It also handles the parts that are annoying in production:

- **Password auth** — scrypt hashing, session tokens stored only as SHA-256,
  CSRF + Origin validation, per-IP and global brute-force throttling,
  fail-closed
- **Streaming transport** — chunked encoding with stall detection, so
  intermediary buffering can't swallow the end of a response
- **Local speech** — audio never leaves the machine

---

## Backend contract

These are the browser-facing routes served by Muscovado. Application adapters
implement the three routes in the [gateway contract](#application-gateway).

| Endpoint | Description |
|---|---|
| `GET /api/status` | Default backend status and configured sources |
| `GET /api/session` | Returns `{csrf}`; required on later writes |
| `GET /api/sessions` | `{sessions:[{id,title,at}]}` |
| `GET /api/history?id=<sid>` | `{messages:[{role,text}]}` |
| `POST /api/chat` | Send a message, receive an **NDJSON stream** |
| `POST /api/io` | JSON input and NDJSON result events |
| `POST /api/asr/correct` | Correct a transcript draft with the configured model |
| `POST /api/asr` | Raw audio bytes in, `{text}` out |
| `GET /api/image?t=<token>` | Image bytes |
| `GET /api/panel?id=<sid>[&since=<version>]` | Snapshot or long poll for changes |
| `POST /api/panel/read` | Mark a specific version as read |
| `POST /api/panel/action` | Dispatch a button offered by that version |

### Stream events

One JSON object per line from `POST /api/chat`:

```jsonc
{"type":"init","session_id":"..."}              // session established
{"type":"step","kind":"tool","name":"search"}   // optional: activity step
{"type":"answer_start"}                          // first token is coming
{"type":"delta","text":"..."}                    // content chunk, repeatable
{"type":"done","session_id":"...","images":[{"url":"api/image?t=..."}]}
{"type":"error","error":"..."}
```

> **Terminate with chunked encoding** (or an explicit end marker) rather than
> relying on connection close. If the FIN is swallowed by nginx, frp, or a
> carrier proxy, the client waits forever: the answer is fully rendered but the
> UI still thinks it is busy. See `docs/ARCHITECTURE.md`.

---

## Quick start (reference backend)

Requirements: Python 3.10+ and Linux for the systemd installer. Install Hermes
Agent only if selecting the Hermes backend.

```bash
git clone https://github.com/islath/muscovado.git ~/muscovado
cd ~/muscovado

python3 server/config_gen.py init     # generate config, edit paths to match yours
vim server/config.json                # for the local URL below: allowed_origins=["http://127.0.0.1:9120"], cookie_path="/", cookie_secure=false
python3 server/set_password.py        # set the access password (interactive)
bash deploy/install.sh                # install as a systemd user service

curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9120/login   # expect 200
```

Open `http://127.0.0.1:9120/`.

- **Public access** (HTTPS, usable from your phone anywhere):
  see [`docs/DEPLOY.md`](docs/DEPLOY.md)
- **Voice input** (optional): DEPLOY section 4.2 — install `sherpa-onnx` plus a
  Paraformer model. Without it everything else still works; there is just no
  voice.

---

## Customising

**Theme** — CSS variables at the top of `web/app.css`. Dark, single theme.

**Language** — UI strings live in `web/app.js`, `web/index.html`, and
`web/composer.js`. There is no i18n layer yet; the UI is Chinese only.

**Backend** — implement the [backend contract](#backend-contract) and point the
frontend at it. All requests are relative; the `API` constant at the top of
`web/app.js` is the single place to change.

**Model** — the reference backend shells out to
`hermes chat --format stream-json`. To use a different CLI or HTTP API, translate
its output into the stream events above.

---

## Layout

```
web/                    static frontend, no dependencies, no build step
  index.html            markup
  app.css               styles (dark, mobile-first, iOS tuning)
  app.js                message flow / API / streaming markdown / gestures
  composer.js           input bar and audio capture
  markdown.js           markdown renderer (dependency-free, tolerant of partial input)

server/                 reference backend, standard library only
  authd.py              auth + static + chat bridge + ASR proxy
  asr_api.py            speech transcription (sherpa-onnx Paraformer)
  set_password.py       set the access password
  config_gen.py         generate config.json
  dev_proxy.py          local development (mounts under /ai)
  fix_session_titles.py batch-rename generated session titles

deploy/                 systemd units, nginx snippet, install script
docs/
  DEPLOY.md             deployment guide, with a troubleshooting table
  ARCHITECTURE.md       design rationale and pitfalls
```

---

## Security notes

The reference backend assumes **a single user on a machine you control**:

- **One password**, no accounts or roles
- Listens on `127.0.0.1` only; public access must go through a reverse proxy
- **HTTPS required** — the session cookie is `Secure`, and browsers only allow
  microphone access in a secure context
- Changing the password invalidates all existing sessions
- The only state worth backing up is `server/state/secret.json` and
  `server/state/authd.db`

If you want a multi-user service, the auth layer needs to be rewritten. Do not
expose this directly to the internet as-is.

---

## License

MIT — see [LICENSE](LICENSE).
