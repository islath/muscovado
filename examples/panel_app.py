"""Local, in-memory example for docs/INTEGRATION.md. No third-party libraries."""
import json
import os
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen

TOKEN = os.environ["MUSCOVADO_PANEL_TOKEN"]
BASE = os.environ.get("MUSCOVADO_URL", "http://127.0.0.1:9120").rstrip("/")
SID = "sample"
MESSAGES = []
START = {"id": "run", "label": "Run demo", "style": "primary"}
CLEAR = {"id": "clear", "label": "Clear"}
PROMPT = {"state": "confirm", "title": "Run a sample task?",
          "text": "Watch the progress here or close the panel to see the indicator change.",
          "actions": [CLEAR, START]}


def push(panel, expected=None):
    payload = {"session_id": SID, "panel": panel}
    if expected is not None:
        payload["expected_version"] = expected
    req = Request(BASE + "/api/panel/push", data=json.dumps(payload).encode(),
                  headers={"Content-Type": "application/json"})
    req.add_unredirected_header("Authorization", "Bearer " + TOKEN)
    with urlopen(req, timeout=5) as response:
        return json.load(response)["version"]


def simulate(version):
    # Stop if a different update has already taken over this session.
    try:
        for pct in (10, 35, 65, 90):
            time.sleep(1.4)
            version = push({"state": "running", "title": "Preparing preview",
                            "progress": pct}, version)
        time.sleep(1.4)
        push({"state": "new", "title": "Preview complete", "progress": 100,
              "text": "The app received your action and sent this result.",
              "actions": [CLEAR, START]}, version)
    except HTTPError as error:
        if error.code != 409:
            raise


class Demo(BaseHTTPRequestHandler):
    def reply(self, body, status=200):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/sessions":
            self.reply({"sessions": [{"id": SID, "title": "Panel demo",
                                     "at": MESSAGES[-1]["at"] if MESSAGES else 0}]})
        elif self.path == "/history?id=" + SID:
            self.reply({"messages": MESSAGES})
        else:
            self.reply({}, 404)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if body.get("session_id") != SID:
            return self.reply({}, 404)
        if self.path == "/send":
            text = str(body["input"])
            states = {
                "clear": None, "confirm": PROMPT,
                "ready": {"state": "ready", "title": "Ready", "actions": [START]},
                "new": {"state": "new", "title": "New result", "actions": [START]},
                "running": {"state": "running", "title": "Sample task", "progress": 42},
                "error": {"state": "error", "title": "Sample error", "actions": [CLEAR, START]},
            }
            push(states.get(text.strip().lower(), PROMPT))
            output = "Panel updated. Try confirm, running, new, ready, error or clear."
            for role, value in [("user", text), ("assistant", output)]:
                MESSAGES.append({"role": role, "text": value, "at": int(time.time() * 1000)})
            return self.reply({"output": output})
        if self.path == "/panel/action":
            if not secrets.compare_digest(self.headers.get("Authorization", ""), "Bearer " + TOKEN):
                return self.reply({}, 401)
            if body["action_id"] == "clear":
                return self.reply({"panel": None})
            if body["action_id"] == "run":
                # The gateway reserves the version before invoking this callback.
                version = push({"state": "running", "title": "Preparing preview",
                                "progress": 0}, body["pending_version"])
                threading.Thread(target=simulate, args=(version,), daemon=True).start()
                return self.reply({"accepted": True})
        self.reply({}, 404)


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 9107), Demo) as server:
        try:
            push(PROMPT, 0)
        except HTTPError as error:
            if error.code != 409:
                raise
        server.serve_forever()
