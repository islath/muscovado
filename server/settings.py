"""Paths and configuration shared by the web service and application gateway."""
import json
import os

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATE_DIR = os.path.join(BASE_DIR, "state")
DB_PATH = os.path.join(STATE_DIR, "authd.db")
SECRET_PATH = os.path.join(STATE_DIR, "secret.json")

# Optional config file: pulls domain/paths out of the code, making it easier for
# others to deploy and for the project to be open-sourced.
# Without it, the defaults below apply -- existing deployments are unaffected.
_CONFIG_PATH = os.path.join(BASE_DIR, "config.json")
CONFIG: dict = {}
if os.path.exists(_CONFIG_PATH):
    try:
        with open(_CONFIG_PATH, encoding="utf-8") as _fh:
            CONFIG = json.load(_fh)
    except (OSError, ValueError) as _exc:      # surface a bad config loudly; don't silently use defaults
        raise SystemExit(f"failed to read config.json: {_exc}")

GATEWAY_SOCKET = os.path.join(STATE_DIR, "gateway.sock")
CHAT_MAX_CHARS = 4000
