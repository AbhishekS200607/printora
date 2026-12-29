"""Quick hardware & backend diagnostic check for Raspberry Pi CUPS setup."""
import json
import subprocess
import sys
import requests

from config import BACKEND_URL, STATION_CODE, AGENT_TOKEN, DRIVER_MODE, CUPS_PRINTER_NAME
from cups_adapter import CupsPrinterAdapter


def main():
    print("=== Printora Raspberry Pi Hardware Check ===")
    print(f"Backend URL : {BACKEND_URL}")
    print(f"Station Code: {STATION_CODE}")
    print(f"Driver Mode : {DRIVER_MODE}")

    # 1. Check CUPS scheduler
    if DRIVER_MODE == "cups":
        r = subprocess.run(["lpstat", "-r"], capture_output=True, text=True, check=False)
        print(f"CUPS status : {r.stdout.strip() or r.stderr.strip()}")
        printers = subprocess.run(["lpstat", "-p", "-d"], capture_output=True, text=True, check=False)
        print("CUPS queues :")
        print(printers.stdout.strip() or "  (none found)")

        adapter = CupsPrinterAdapter(CUPS_PRINTER_NAME)
        print(f"Target queue: {adapter.printer_name or '(not resolved)'}")
        caps = adapter.get_capabilities()
        print("Capabilities:", json.dumps(caps, indent=2))
        health = adapter.get_health()
        print("Health      :", json.dumps(health, indent=2))
    else:
        print("DRIVER_MODE is not 'cups' — skipping local CUPS checks.")

    # 2. Check backend reachability + agent token
    try:
        resp = requests.post(
            f"{BACKEND_URL.rstrip('/')}/api/agent/heartbeat",
            headers={"x-agent-token": AGENT_TOKEN},
            json={
                "stationCode": STATION_CODE,
                "status": "online",
                "statusMessage": "Hardware diagnostic check",
            },
            timeout=10,
        )
        print(f"Backend auth: HTTP {resp.status_code}")
        if not resp.ok:
            print("Response    :", resp.text)
            sys.exit(1)
    except Exception as exc:
        print(f"Backend auth: FAILED ({exc})")
        sys.exit(1)

    print("=== All checks passed ===")


if __name__ == "__main__":
    main()
