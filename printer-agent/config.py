import os

BACKEND_URL = os.getenv("SMARTPRINT_BACKEND_URL", "http://localhost:3000")
STATION_CODE = os.getenv("SMARTPRINT_STATION_CODE", "LIB-01")
DRIVER_MODE = os.getenv("SMARTPRINT_DRIVER_MODE", "virtual")  # "virtual" or "cups"
_default_token = "" if DRIVER_MODE == "cups" else "agent-secret-lib-01"
AGENT_TOKEN = os.getenv("SMARTPRINT_AGENT_TOKEN", "").strip() or _default_token
CUPS_PRINTER_NAME = os.getenv("SMARTPRINT_CUPS_PRINTER", "")
POLL_INTERVAL_SECONDS = float(os.getenv("SMARTPRINT_POLL_INTERVAL", "2.0"))
STATE_FILE = os.getenv("SMARTPRINT_STATE_FILE", os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent_state.json"))
