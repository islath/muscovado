"""Shared HTTP response framing for the gateway and browser-facing API."""
from http.server import BaseHTTPRequestHandler
import json


class APIHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def handle(self):
        try:
            super().handle()
        except (ConnectionResetError, BrokenPipeError):
            # A session switch aborts the long poll, including idle keep-alive reads.
            self.close_connection = True

    def _headers(self, status: int, ctype: str, length: int, extra: dict | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; "
            "style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; "
            "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        )
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()

    def _send(self, status: int, body: bytes, ctype: str, extra: dict | None = None, head_only=False) -> None:
        self._headers(status, ctype, len(body), extra)
        if not head_only:
            self.wfile.write(body)

    def _json(self, status: int, payload: dict, extra: dict | None = None) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send(status, body, "application/json; charset=utf-8", extra)

    def _read_json(self, limit: int = 64 * 1024) -> dict:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return {}
        if length <= 0 or length > limit:
            return {}
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8", "replace"))
        except (ValueError, OSError):
            return {}
        return payload if isinstance(payload, dict) else {}

    def _ndjson_start(self) -> None:
        """Start an NDJSON stream.

        Use HTTP/1.1 chunked encoding rather than "no Content-Length + Connection: close".
        The latter requires the browser to detect end-of-body from the connection
        closing -- if the FIN is swallowed or delayed by an intermediary
        (frp / nginx / carrier proxy), read() hangs forever: the content is fully
        displayed, yet the frontend still sits in "busy" and can't even send the
        next message. Chunked has an explicit terminating block ("0" chunk) and
        does not depend on connection state.
        """
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        # Tell nginx / intermediaries not to buffer so the browser receives chunks as they come
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self._chunked = True

    def _ndjson_write(self, payload: dict) -> None:
        body = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        try:
            if getattr(self, "_chunked", False):
                self.wfile.write(b"%x\r\n" % len(body) + body + b"\r\n")
            else:
                self.wfile.write(body)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            raise

    def _ndjson_end(self) -> None:
        """Send the chunked terminating block. Without it the browser keeps waiting for another chunk."""
        if not getattr(self, "_chunked", False):
            return
        try:
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
