"""Session panels. Only the gateway writes this table, under its socket lock."""
import base64
import json
import re
import sqlite3
import threading
from contextlib import closing
from http.client import HTTPException


class Conflict(ValueError):
    pass


def validate_panel(panel):
    """Accept declarative data only. No markup, arbitrary URLs or callback targets."""
    if panel is None:
        return None
    keys = {"state", "title", "text", "progress", "image", "actions"}
    if not isinstance(panel, dict) or panel.keys() - keys:
        raise ValueError("invalid panel fields")
    state = panel.get("state", "new")
    if state not in ("ready", "running", "new", "confirm", "error"):
        raise ValueError("invalid panel state")
    clean = {"state": state}
    for field, limit in (("title", 100), ("text", 2000)):
        if field in panel:
            value = panel[field]
            if not isinstance(value, str) or len(value) > limit:
                raise ValueError("invalid panel " + field)
            if value.strip():
                clean[field] = value.strip()
    if "progress" in panel:
        number = panel["progress"]
        if type(number) is not int or not 0 <= number <= 100:
            raise ValueError("progress must be an integer from 0 to 100")
        clean["progress"] = number
    if "image" in panel:
        image = panel["image"]
        if not isinstance(image, str) or len(image) > 1024 * 1024:
            raise ValueError("invalid panel image")
        header, _, data = image.partition(",")
        signatures = {"png": b"\x89PNG\r\n\x1a\n", "jpeg": b"\xff\xd8\xff",
                      "gif": b"GIF8", "webp": b"RIFF"}
        mime = re.fullmatch(r"data:image/(png|jpeg|gif|webp);base64", header)
        raw = base64.b64decode(data, validate=True)
        if not mime or not raw.startswith(signatures[mime[1]]) or (
                mime[1] == "webp" and raw[8:12] != b"WEBP"):
            raise ValueError("expected a base64 PNG, JPEG, GIF or WebP image")
        clean["image"] = image
    actions = panel.get("actions", [])
    if not isinstance(actions, list) or len(actions) > 4 or (state == "confirm" and not actions):
        raise ValueError("invalid action count")
    seen = set()
    for button in actions:
        if not isinstance(button, dict) or button.keys() - {"id", "label", "style"}:
            raise ValueError("invalid action fields")
        key, label = button.get("id"), button.get("label")
        if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,48}", key) or key in seen:
            raise ValueError("invalid or duplicate action id")
        if not isinstance(label, str) or not label.strip() or len(label) > 40:
            raise ValueError("invalid action label")
        if button.get("style", "default") not in ("default", "primary", "danger"):
            raise ValueError("invalid action style")
        seen.add(key)
    if actions:
        clean["actions"] = actions
    if state in ("ready", "new") and len(clean) == 1:
        raise ValueError("provide content or use null to clear")
    json.dumps(clean, ensure_ascii=False).encode("utf-8")
    return clean


class PanelStore:
    """One versioned snapshot per application and local id, including clears."""
    def __init__(self, database):
        self.database = database
        self.changed = threading.Condition()

    def initialize(self):
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS panels (
                source TEXT NOT NULL, sid TEXT NOT NULL, version INTEGER NOT NULL,
                content TEXT NOT NULL, PRIMARY KEY(source, sid))""")

    def get(self, source, sid, since=None, timeout=18):
        with self.changed:
            def updated():
                with closing(sqlite3.connect(self.database)) as db:
                    row = db.execute("SELECT version FROM panels WHERE source=? AND sid=?",
                                     (source, sid)).fetchone()
                return (row[0] if row else 0) != since

            if since is not None and not self.changed.wait_for(updated, timeout):
                return {"version": since, "unchanged": True}
            with closing(sqlite3.connect(self.database)) as db:
                row = db.execute("SELECT version,content FROM panels WHERE source=? AND sid=?",
                                 (source, sid)).fetchone()
            if not row:
                return {"version": 0, "panel": None}
            return {"version": row[0], "panel": json.loads(row[1])}

    def change(self, source, sid, transform, expected=None):
        # Never hold the lock over a callback. A newer push wins over a late reply.
        with self.changed:
            with closing(sqlite3.connect(self.database)) as db, db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute("SELECT version,content FROM panels WHERE source=? AND sid=?",
                                 (source, sid)).fetchone()
                version, content = row if row else (0, "null")
                if expected is not None and version != expected:
                    raise Conflict("panel has changed")
                panel = transform(json.loads(content))
                db.execute("INSERT OR REPLACE INTO panels(source,sid,version,content) VALUES(?,?,?,?)",
                           (source, sid, version + 1, json.dumps(panel, ensure_ascii=False)))
            self.changed.notify_all()
            return {"version": version + 1, "panel": panel}

    def put(self, source, sid, panel, expected=None):
        return self.change(source, sid, lambda _: panel, expected)

    def read(self, source, sid, version):
        def mark(panel):
            if not panel or panel["state"] != "new":
                raise Conflict("no unread panel")
            return {**panel, "state": "ready"}
        return self.change(source, sid, mark, version)

    def act(self, source, sid, version, action_id, app):
        def claim(panel):
            if not panel or not any(b["id"] == action_id for b in panel.get("actions", [])):
                raise ValueError("action not offered")
            return {"state": "running", "title": "Sending action…"}

        pending = self.change(source, sid, claim, version)
        try:
            reply = app.request("/panel/action", {
                "session_id": sid, "version": version, "action_id": action_id,
                "pending_version": pending["version"],
            })
            if not isinstance(reply, dict):
                raise ValueError("invalid action reply")
            if "panel" in reply:
                result = validate_panel(reply["panel"])
            elif reply.get("accepted") is True:
                result = {"state": "ready", "title": "Action sent"}
            else:
                raise ValueError("missing acknowledgement")
        except (OSError, ValueError, TypeError, HTTPException, RecursionError):
            # Delivery may have succeeded. Never replay a potentially irreversible action.
            result = {"state": "error", "title": "Action not confirmed",
                      "text": "Check the application before trying again."}
        try:
            return self.put(source, sid, result, pending["version"])
        except Conflict:
            return self.get(source, sid)
