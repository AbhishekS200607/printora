import os
import tempfile
import time
import requests

from config import BACKEND_URL, STATION_CODE, AGENT_TOKEN, DRIVER_MODE, CUPS_PRINTER_NAME, POLL_INTERVAL_SECONDS
from virtual_adapter import VirtualPrinterAdapter
from cups_adapter import CupsPrinterAdapter

HEADERS = {
    "x-printer-station": STATION_CODE,
    "x-printer-token": AGENT_TOKEN,
}


def build_adapter():
    if DRIVER_MODE == "cups" and CUPS_PRINTER_NAME:
        return CupsPrinterAdapter(CUPS_PRINTER_NAME)
    return VirtualPrinterAdapter()


def main():
    adapter = build_adapter()
    print(f"[Printora Agent] Started for station {STATION_CODE} in {DRIVER_MODE} mode")

    while True:
        try:
            status = adapter.get_status()
            requests.post(f"{BACKEND_URL}/api/agent/heartbeat", headers=HEADERS, json=status, timeout=5)

            claim_resp = requests.post(f"{BACKEND_URL}/api/agent/claim", headers=HEADERS, timeout=10)
            claim_data = claim_resp.json()
            job = claim_data.get("job")

            if job:
                print(f"[Printora Agent] Claimed job {job['order_code']}")
                requests.post(
                    f"{BACKEND_URL}/api/agent/jobs/{job['id']}/status",
                    headers=HEADERS,
                    json={"status": "PRINTING", "pagesPrinted": 0},
                    timeout=5,
                )

                download_info = claim_data.get("download")
                tmp_path = None
                try:
                    if download_info and download_info.get("url"):
                        url = download_info["url"]
                        if url.startswith("/"):
                            url = f"{BACKEND_URL}{url}"
                        pdf_resp = requests.get(url, timeout=30)
                        pdf_resp.raise_for_status()
                        fd, tmp_path = tempfile.mkstemp(suffix=".pdf")
                        with os.fdopen(fd, "wb") as f:
                            f.write(pdf_resp.content)

                    def on_progress(printed, total):
                        requests.post(
                            f"{BACKEND_URL}/api/agent/jobs/{job['id']}/status",
                            headers=HEADERS,
                            json={"status": "PRINTING", "pagesPrinted": printed},
                            timeout=5,
                        )

                    adapter.print_pdf(tmp_path or "", job, on_progress=on_progress)
                    requests.post(
                        f"{BACKEND_URL}/api/agent/jobs/{job['id']}/status",
                        headers=HEADERS,
                        json={"status": "COMPLETED", "pagesPrinted": job["selected_pages_count"] * job["copies"]},
                        timeout=5,
                    )
                    print(f"[Printora Agent] Completed job {job['order_code']}")
                except Exception as exc:
                    requests.post(
                        f"{BACKEND_URL}/api/agent/jobs/{job['id']}/status",
                        headers=HEADERS,
                        json={"status": "REVIEW_REQUIRED", "failureReason": str(exc)},
                        timeout=5,
                    )
                finally:
                    if tmp_path and os.path.exists(tmp_path):
                        os.remove(tmp_path)
        except Exception as err:
            print(f"[Printora Agent] Loop error: {err}")

        time.sleep(POLL_INTERVAL_SECONDS)


if __name__ == "__main__":
    main()
