"""JSON input/output handlers with service-owned session history."""

import json
import sqlite3
import time
from contextlib import closing
from urllib.request import Request, urlopen


def as_text(value):
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False)


class IOBackend:
    def __init__(self, kind, url, database, source="default"):
        self.source = source
        self.kind = kind
        self.url = url
        self.database = database

    def initialize(self):
        with closing(sqlite3.connect(self.database)) as conn, conn:
            conn.execute("""CREATE TABLE IF NOT EXISTS io_turns (
                id INTEGER PRIMARY KEY, handler TEXT, sid TEXT, at INTEGER,
                input TEXT, output TEXT)""")
            conn.execute("CREATE INDEX IF NOT EXISTS io_session ON io_turns(handler, sid, id)")

    @property
    def namespace(self):
        prefix = "" if self.source == "default" else self.source + "/"
        return prefix + self.kind + ":" + (self.url if self.kind == "http" else "")

    def sessions(self):
        with closing(sqlite3.connect(self.database)) as conn:
            rows = conn.execute("""
                SELECT sid, COUNT(*), MAX(at),
                       (SELECT input FROM io_turns first WHERE first.handler=t.handler
                        AND first.sid=t.sid ORDER BY id LIMIT 1)
                FROM io_turns t WHERE handler=? GROUP BY sid ORDER BY MAX(id) DESC LIMIT 40
            """, (self.namespace,)).fetchall()
        return [{"id": sid, "title": as_text(json.loads(first))[:48], "msgs": count * 2, "at": at}
                for sid, count, at, first in rows]

    def history(self, sid):
        with closing(sqlite3.connect(self.database)) as conn:
            rows = conn.execute("""SELECT input, output, at FROM io_turns
                WHERE handler=? AND sid=? ORDER BY id DESC LIMIT 60""",
                (self.namespace, sid)).fetchall()
        return [{"role": role, "text": as_text(json.loads(value)), "at": at}
                for inp, out, at in reversed(rows)
                for role, value in (("user", inp), ("assistant", out))]

    def run(self, value, sid):
        if self.kind == "echo":
            output = value
        else:
            data = json.dumps({"input": value, "session_id": sid}, allow_nan=False).encode()
            request = Request(self.url, data=data, headers={"Content-Type": "application/json"})
            with urlopen(request, timeout=60) as response:
                body = response.read(1024 * 1024 + 1)
            if len(body) > 1024 * 1024:
                raise ValueError("handler response exceeds 1 MiB")
            reply = json.loads(body)
            if not isinstance(reply, dict) or "output" not in reply:
                raise ValueError("handler response must contain output")
            output = reply["output"]

        with closing(sqlite3.connect(self.database)) as conn, conn:
            conn.execute("INSERT INTO io_turns(handler,sid,at,input,output) VALUES(?,?,?,?,?)",
                         (self.namespace, sid, int(time.time() * 1000),
                          json.dumps(value, allow_nan=False), json.dumps(output, allow_nan=False)))
        return output

    def events(self, value, sid):
        yield {"type": "init", "session_id": sid}
        try:
            output = self.run(value, sid)
        except Exception as exc:
            yield {"type": "error", "error": str(exc)[:300]}
            return
        yield {"type": "output", "output": output}
        yield {"type": "done", "session_id": sid}
