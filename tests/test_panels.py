"""End-to-end panel contract, using only temporary storage and local test servers."""
import json
import secrets
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
import authd
import gateway
from panels import PanelStore, validate_panel


class QuietWeb(authd.Handler):
    def log_message(self, *args):
        pass


class FakeApp(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, payload):
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/sessions":
            self.reply({"sessions": [{"id": "room", "title": "Test room", "at": 1}]})
        else:
            self.reply({"messages": []})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/send":
            self.reply({"output": body["input"]})
            return
        self.server.calls.append((self.path, self.headers.get("Authorization"), body))
        self.reply(self.server.callback(body))


class Panels(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(tmp.cleanup)
        database = tmp.name + "/db"
        sock = tmp.name + "/gateway.sock"
        self.keys = {s: secrets.token_urlsafe(32) for s in ("red", "blue")}
        self.app = self.serve(ThreadingHTTPServer(("127.0.0.1", 0), FakeApp))
        self.app.calls = []
        self.app.callback = lambda body: {"panel": {"title": "Done"}}
        url = "http://127.0.0.1:" + str(self.app.server_port)
        sources = {s: gateway.Application(url, token) for s, token in self.keys.items()}
        sources["default"] = None
        self.store = PanelStore(database)
        self.enter_patch(gateway, CONNECTIONS=sources, PANELS=self.store, PANEL_TOKENS=self.keys)
        self.enter_patch(authd, DB_PATH=database, STATE_DIR=tmp.name, GATEWAY_SOCKET=sock)
        authd.init_db()
        self.store.initialize()
        self.serve(gateway.GatewayServer(sock, gateway.Gateway))
        web = self.serve(ThreadingHTTPServer(("127.0.0.1", 0), QuietWeb))
        self.port = web.server_port
        self.origin = "http://127.0.0.1:" + str(self.port)
        self.enter_patch(authd, ALLOWED_ORIGINS={self.origin})
        token = authd.create_session("127.0.0.1", "test")
        self.headers = {"Cookie": "ai_session=" + token, "X-CSRF": authd.csrf_for(token),
                        "Origin": self.origin}

    def enter_patch(self, module, **values):
        changes = patch.multiple(module, **values)
        changes.start()
        self.addCleanup(changes.stop)

    def serve(self, server):
        threading.Thread(target=server.serve_forever, args=(0.03,), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server

    def api(self, path, value=None, status=200, headers=None):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=4)
        try:
            conn.request("GET" if value is None else "POST", "/api/" + path,
                         None if value is None else json.dumps(value),
                         self.headers if headers is None else headers)
            response = conn.getresponse()
            data = response.read()
            self.assertEqual(response.status, status, data[:100])
            if path == "chat":
                return [json.loads(line) for line in data.splitlines()]
            return json.loads(data)
        finally:
            conn.close()

    def push(self, content, source="red", local="room", status=200, **extra):
        return self.api("panel/push", {"session_id": local, "panel": content, **extra}, status,
                        {"Authorization": "Bearer " + self.keys[source]})

    def test_isolation_and_restore(self):
        self.push({"title": "A"})
        self.push({"title": "B"}, source="blue")
        self.push({"title": "C"}, local="blue:room")
        for key, name in (("red:room", "A"), ("blue:room", "B"), ("red:blue:room", "C")):
            self.assertEqual(self.api("panel?id=" + key)["panel"]["title"], name)
        self.assertIsNone(self.api("panel?id=red:other")["panel"])
        store = PanelStore(self.store.database)
        store.initialize()
        self.assertEqual(store.get("red", "room")["panel"]["title"], "A")
        self.push(None)
        self.assertIsNone(store.get("red", "room")["panel"])
        self.assertEqual(store.get("blue", "room")["panel"]["title"], "B")

    def test_auth_and_schema(self):
        self.api("panel?id=red:room", headers={}, status=401)
        self.api("panel/push", {}, 401)
        self.api("panel/push", {}, 401, {"Authorization": "Bearer " + "x" * 36})
        self.api("panel/action", {}, 403, {"Cookie": self.headers["Cookie"]})
        self.push({"title": "x"}, status=400, source_id="blue")
        for invalid in ({"image": "https://bad.invalid"}, {"state": "confirm"},
                        {"state": "other"}, {"progress": True}, {"progress": 101},
                        {"actions": [{"id": "go", "label": "Go", "url": "/bad"}]}):
            self.push(invalid, status=400)
        self.assertEqual(validate_panel({"progress": 0})["progress"], 0)

    def test_push_poll_and_seen(self):
        with ThreadPoolExecutor() as pool:
            result = pool.submit(self.api, "panel?id=red:room&since=0")
            self.push({"text": "First"}, expected_version=0)
            self.assertEqual(result.result()["panel"]["state"], "new")
        self.push({"text": "Next"})
        self.push(None, status=409, expected_version=1)
        self.api("panel/read", {"session_id": "red:room", "version": 1}, 409)
        data = self.api("panel/read", {"session_id": "red:room", "version": 2})
        self.assertEqual(data["panel"], {"state": "ready", "text": "Next"})
        self.assertTrue(self.store.get("red", "room", data["version"], timeout=0.01)["unchanged"])

    def test_callback_and_conflict(self):
        self.push({"state": "confirm", "actions": [{"id": "ok", "label": "Confirm"}]})
        body = {"session_id": "red:room", "version": 1, "action_id": "ok"}
        self.api("panel/action", {**body, "action_id": "other"}, 400)
        result = self.api("panel/action", body)
        self.assertEqual(result["panel"]["title"], "Done")
        self.api("panel/action", body, 409)
        self.assertEqual(self.app.calls, [
            ("/panel/action", "Bearer " + self.keys["red"],
             {"session_id": "room", "version": 1, "action_id": "ok", "pending_version": 2})])

    def test_push_during_callback(self):
        def update(body):
            self.push({"state": "running", "progress": 30}, expected_version=body["pending_version"])
            return {"panel": None}
        self.app.callback = update
        self.push({"state": "confirm", "actions": [{"id": "start", "label": "Start"}]})
        payload = {"session_id": "red:room", "version": 1, "action_id": "start"}
        self.assertEqual(self.api("panel/action", payload)["panel"]["progress"], 30)

    def test_outage_does_not_replay(self):
        self.push({"state": "confirm", "actions": [{"id": "go", "label": "Go"}]})
        with patch.object(gateway.Application, "request", side_effect=TimeoutError):
            body = {"session_id": "red:room", "version": 1, "action_id": "go"}
            self.assertEqual(self.api("panel/action", body)["panel"]["state"], "error")
            self.api("panel/action", body, 409)

    def test_hermes_and_chat_compatibility(self):
        sid = "20261227_080101_aabbcc"
        url = "api/image?t=sample"
        events = iter([{"type": "done", "session_id": sid, "images": [{"url": url}]}])
        with patch.object(gateway.hermes, "ask_hermes_stream", return_value=(e for e in events)):
            reply = self.api("chat", {"rid": sid, "message": "draw"})
        self.assertEqual(reply[-1]["images"][0]["url"], url)
        self.assertEqual(self.api("panel?id=" + sid)["panel"], {"state": "new", "image": url})
        self.assertEqual(self.api("chat", {"rid": "blue:room", "message": "hi"})[-1]["session_id"],
                         "blue:room")


if __name__ == "__main__":
    unittest.main()
