import os

BACKEND_URL = os.getenv("SMARTPRINT_BACKEND_URL", "http://localhost:3000")
STATION_CODE = os.getenv("SMARTPRINT_STATION_CODE", "LIB-01")
AGENT_TOKEN = os.getenv("SMARTPRINT_AGENT_TOKEN", "agent-secret-lib-01")
DRIVER_MODE = os.getenv("SMARTPRINT_DRIVER_MODE", "virtual")  # "virtual" or "cups"
CUPS_PRINTER_NAME = os.getenv("SMARTPRINT_CUPS_PRINTER", "")
POLL_INTERVAL_SECONDS = float(os.getenv("SMARTPRINT_POLL_INTERVAL", "2.0"))
