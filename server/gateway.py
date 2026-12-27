"""Private application gateway. Run beside authd.py under the same user."""
import fcntl
import json
import os
import re
import secrets
import socketserver
import threading
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import Request, urlopen

import hermes_backend as hermes
from api_http import APIHandler
from io_backend import IOBackend, as_text
from panels import Conflict, PanelStore, validate_panel
from settings import CHAT_MAX_CHARS, CONFIG, DB_PATH, GATEWAY_SOCKET, STATE_DIR


class Application:
    """An external app owns its session list, history, and send operation."""
    def __init__(self, url, panel_token=None):
        self.panel_token = panel_token
        self.url = url.rstrip("/")

    def request(self, path, payload=None):
        body = json.dumps(payload).encode() if payload is not None else None
        req = Request(self.url + path, data=body, headers={"Content-Type": "application/json"})
        if path == "/panel/action" and self.panel_token:
            req.add_unredirected_header("Authorization", "Bearer " + self.panel_token)
        with urlopen(req, timeout=30 if body else 5) as response:
            data = response.read(2**20 + 1)
        if len(data) > 2**20:
            raise ValueError("application response exceeds 1 MiB")
        return json.loads(data)

    def sessions(self):
        return self.request("/sessions")["sessions"]

    def history(self, sid):
        return self.request("/history?" + urlencode({"id": sid}))["messages"]

    def events(self, value, sid):
        yield {"type": "init", "session_id": sid}
        try:
            reply = self.request("/send", {"session_id": sid, "input": value})
            if "output" in reply:
                yield {"type": "output", "output": reply["output"]}
            elif reply.get("accepted") is not True:
                raise ValueError("missing output or delivery acknowledgement")
            yield {"type": "done", "session_id": sid, "accepted": reply.get("accepted") is True}
        except (OSError, ValueError, KeyError, TypeError) as exc:
            yield {"type": "error", "error": str(exc)[:300]}


def connections():
    configs = {"default": {"type": CONFIG.get("backend", "hermes"),
                           "url": CONFIG.get("handler_url", "")}}
    for name, cfg in CONFIG.get("applications", {}).items():
        if name == "default" or not re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", name):
            raise ValueError("invalid or reserved application name")
        configs[name] = cfg
    result = {}
    for name, cfg in configs.items():
        kind = cfg["type"]
        url = cfg.get("url", "")
        if kind in ("http", "app") and (urlparse(url).scheme not in ("http", "https")
                                       or not urlparse(url).hostname):
            raise ValueError(f"{name} requires an absolute HTTP URL")
        if kind == "hermes":
            result[name] = None
        elif kind == "app":
            result[name] = Application(url, cfg.get("panel_token"))
        elif kind in ("echo", "http"):
            result[name] = IOBackend(kind, url, DB_PATH, name)
        else:
            raise ValueError(f"unknown application type: {kind}")
    return result


CONNECTIONS = connections()


def public_id(source, sid):
    return sid if source == "default" and ":" not in sid else source + ":" + sid


def route(sid, source="default"):
    if sid is not None:
        if not isinstance(sid, str):
            raise ValueError("invalid session id")
        source, sep, local = sid.partition(":")
        source, sid = (source, local) if sep else ("default", sid)
    if not isinstance(source, str) or source not in CONNECTIONS:
        raise ValueError("unknown application")
    return source, sid


def valid_id(adapter, sid):
    if isinstance(adapter, Application):
        return isinstance(sid, str) and 0 < len(sid) <= 512 and sid.isprintable()
    return (hermes.CHAT_SESSION_RE if adapter else hermes.HERMES_SID_RE).fullmatch(sid)


def panel_tokens():
    tokens = {}
    for source, cfg in CONFIG.get("applications", {}).items():
        if "panel_token" not in cfg:
            continue
        token = cfg["panel_token"]
        if (cfg["type"] != "app" or not isinstance(token, str)
                or not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", token) or token in tokens.values()):
            raise ValueError(f"{source} requires a unique, URL-safe app panel token (32-128 chars)")
        tokens[source] = token
    return tokens


PANEL_TOKENS = panel_tokens()
PANELS = PanelStore(DB_PATH)


def panel_session(public):
    source, sid = route(public)
    if not sid or not valid_id(CONNECTIONS[source], sid):
        raise ValueError("invalid session id")
    return source, sid


def panel_version(value):
    if type(value) is not int or value < 0:
        raise ValueError("invalid panel version")
    return value


class Gateway(APIHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/panel":
            self._get_panel()
            return
        if path == "/api/status":
            kind = CONFIG.get("backend", "hermes")
            status = {"name": kind, **(hermes.hermes_status() if kind == "hermes" else {"ok": True})}
            self._json(200, {"ok": True, "backend": status, "sources": list(CONNECTIONS),
                             **({"hermes": status} if kind == "hermes" else {})})
            return
        if path == "/api/sessions":
            rows, unavailable = [], []
            for source, adapter in CONNECTIONS.items():
                try:
                    items = adapter.sessions() if adapter else hermes.list_sessions()
                    batch = [{**item, "id": public_id(source, item["id"]), "application": source,
                              "at": int(item.get("at") or 0), "remote": isinstance(adapter, Application)}
                             for item in items if valid_id(adapter, item["id"])]
                    rows.extend(batch)
                except (OSError, ValueError, TypeError, KeyError):
                    unavailable.append(source)
            rows.sort(key=lambda item: item["at"], reverse=True)
            self._json(200, {"sessions": rows, "unavailable": unavailable, "ok": True})
            return
        if path == "/api/history":
            try:
                source, sid = route(parse_qs(urlparse(self.path).query).get("id", [""])[0])
                adapter = CONNECTIONS[source]
                if not valid_id(adapter, sid):
                    raise ValueError("invalid session id")
            except ValueError as exc:
                self._json(400, {"error": str(exc)})
                return
            try:
                messages = adapter.history(sid) if adapter else hermes.session_history(sid)
                self._json(200, {"ok": True, "messages": messages})
            except (OSError, ValueError, KeyError, TypeError):
                self._json(502, {"error": "application history unavailable"})
            return
        if path == "/api/image":
            qs = parse_qs(urlparse(self.path).query)
            token = (qs.get("t") or [""])[0]
            real = hermes.path_from_token(token)
            if not real:
                self._json(404, {"ok": False, "error": "image not found or access denied"})
                return
            try:
                with open(real, "rb") as fh:
                    body = fh.read()
            except OSError:
                self._json(404, {"ok": False, "error": "read failed"})
                return
            ext = os.path.splitext(real)[1].lower()
            self._send(
                200, body,
                hermes.IMAGE_MIME.get(ext, "application/octet-stream"),
                {"Cache-Control": "private, max-age=600"},
            )
            return

        self._json(404, {"error": "unknown route"})

    def do_POST(self):
        if self.path in ("/api/panel/push", "/api/panel/read", "/api/panel/action"):
            self._post_panel()
        elif self.path in ("/api/io", "/api/chat"):
            self._handle_chat(self.path == "/api/io")
        else:
            self._json(404, {"error": "unknown route"})

    def _get_panel(self):
        try:
            qs = parse_qs(urlparse(self.path).query)
            source, sid = panel_session(qs.get("id", [""])[0])
            since = panel_version(int(qs["since"][0])) if "since" in qs else None
            result = PANELS.get(source, sid, since)
            self._json(200, {"ok": True, **result}, {"Cache-Control": "no-store"})
        except ValueError as exc:
            self._json(400, {"error": str(exc)})
        except (BrokenPipeError, ConnectionResetError):
            pass  # The user switched chats while waiting for the next version.

    def _post_panel(self):
        try:
            if self.path == "/api/panel/push":
                auth = self.headers.get("Authorization", "")
                source = next((name for name, key in PANEL_TOKENS.items()
                               if auth.isascii() and secrets.compare_digest(auth, "Bearer " + key)), None)
                if not source:
                    self.close_connection = True
                    self._json(401, {"error": "invalid application credential"})
                    return
                body = self._read_json(limit=1024 * 1024)
                sid = body.get("session_id")
                if not valid_id(CONNECTIONS[source], sid) or "panel" not in body:
                    raise ValueError("requires a local session_id and panel")
                if body.keys() - {"session_id", "panel", "expected_version"}:
                    raise ValueError("unknown push fields")
                expected = panel_version(body["expected_version"]) if "expected_version" in body else None
                result = PANELS.put(source, sid, validate_panel(body["panel"]), expected)
                self._json(200, {"ok": True, "version": result["version"]})
                return
            body = self._read_json()
            source, sid = panel_session(body.get("session_id"))
            version = panel_version(body.get("version"))
            if self.path == "/api/panel/read":
                result = PANELS.read(source, sid, version)
            else:
                adapter = CONNECTIONS[source]
                if not isinstance(adapter, Application):
                    raise ValueError("session does not support actions")
                result = PANELS.act(source, sid, version, body.get("action_id"), adapter)
            self._json(200, {"ok": True, **result})
        except Conflict as exc:
            self._json(409, {"error": str(exc)})
        except (ValueError, RecursionError) as exc:
            self._json(400, {"error": str(exc)})

    def _handle_chat(self, io_request=False) -> None:
        payload = self._read_json(limit=64 * 1024)
        key = "input" if io_request else "message"
        if key not in payload:
            self._json(400, {"error": f"missing {key}"})
            return
        message = payload[key]
        rid = payload.get("session_id" if io_request else "rid")
        try:
            source, rid = route(rid, payload.get("source", "default"))
        except ValueError as exc:
            self._json(400, {"error": str(exc)})
            return
        adapter = CONNECTIONS[source]
        if rid is not None and not valid_id(adapter, rid):
            self._json(400, {"error": "invalid session id"})
            return
        if not io_request or adapter is None:
            if not isinstance(message, str):
                self._json(400, {"error": "text input required"})
                return
            message = message.replace("\x00", "").strip()
            if not message:
                self._json(400, {"error": "content is empty"})
                return
            if len(message) > CHAT_MAX_CHARS:
                self._json(413, {"error": "text input exceeds character limit"})
                return

        bk = payload.get("bk")
        session_name = (bk if isinstance(bk, str) and hermes.CHAT_SESSION_RE.fullmatch(bk)
                        else "aipanel-" + secrets.token_hex(8))
        events = (adapter.events(message, rid or session_name) if adapter else
                  hermes.ask_hermes_stream(message, session_name, rid))
        self._ndjson_start()
        final_sid = ""
        try:
            pieces = []
            for evt in events:
                if io_request and adapter is None:
                    if evt["type"] == "delta":
                        pieces.append(evt["text"])
                        continue
                    if evt["type"] == "done":
                        self._ndjson_write({"type": "output", "output": "".join(pieces)})
                elif not io_request and evt["type"] == "output":
                    evt = {"type": "delta", "text": as_text(evt["output"])}
                if evt.get("session_id"):
                    final_sid = evt["session_id"]
                    evt["session_id"] = public_id(source, final_sid)
                if adapter is None and evt["type"] == "done" and evt.get("images") and final_sid:
                    saved = PANELS.put(source, final_sid, {"state": "new", "image": evt["images"][0]["url"]})
                    evt["panel_version"] = saved["version"]
                self._ndjson_write(evt)
        except (BrokenPipeError, ConnectionResetError):
            # Browser disconnected (page switch / network loss); the Hermes process is
            # already cleaned up inside the generator
            pass
        finally:
            events.close()
            # Whether we finish normally or with an exception, the chunked
            # terminator must be sent, otherwise the browser waits for another
            # chunk forever and the frontend never sees the stream end.
            self._ndjson_end()

        # After the first turn of a new session, use the user's first sentence as the
        # title (done in the background, doesn't block the response)
        if adapter is None and final_sid and not rid:
            threading.Thread(
                target=hermes.rename_session, args=(final_sid, message), daemon=True
            ).start()


class GatewayServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


def main():
    os.umask(0o077)
    os.makedirs(STATE_DIR, mode=0o700, exist_ok=True)
    with open(GATEWAY_SOCKET + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if os.path.exists(GATEWAY_SOCKET):
            os.unlink(GATEWAY_SOCKET)
        PANELS.initialize()
        for adapter in CONNECTIONS.values():
            if isinstance(adapter, IOBackend):
                adapter.initialize()
        with GatewayServer(GATEWAY_SOCKET, Gateway) as server:
            try:
                server.serve_forever()
            finally:
                os.unlink(GATEWAY_SOCKET)


if __name__ == "__main__":
    main()
