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


def post_with_retry(url: str, json_body: dict, max_attempts: int = 5, timeout: int = 8):
    """Retries status/heartbeat updates with exponential backoff on Pi network drops."""
    delay = 1.0
    last_err = None
    for attempt in range(max_attempts):
        try:
            resp = requests.post(url, headers=HEADERS, json=json_body, timeout=timeout)
            if resp.status_code < 500:
                return resp
            last_err = RuntimeError(f"HTTP {resp.status_code}")
        except Exception as exc:
            last_err = exc
        if attempt < max_attempts - 1:
            time.sleep(delay)
            delay = min(delay * 2, 15.0)
    raise last_err


def sync_capabilities(adapter):
    if hasattr(adapter, "get_capabilities"):
        try:
            caps = adapter.get_capabilities()
            post_with_retry(f"{BACKEND_URL}/api/agent/capabilities", caps, max_attempts=3)
            print(f"[Printora Agent] Synced capabilities: {caps}")
        except Exception as err:
            print(f"[Printora Agent] Capability sync deferred: {err}")


def main():
    adapter = build_adapter()
    print(f"[Printora Agent] Started for station {STATION_CODE} in {DRIVER_MODE} mode")
    caps_synced = False
    pending_status_queue = []

    while True:
        try:
            # Flush any failed status updates from a temporary internet outage first
            while pending_status_queue:
                queued_url, queued_body = pending_status_queue[0]
                post_with_retry(queued_url, queued_body, max_attempts=3)
                pending_status_queue.pop(0)

            if not caps_synced:
                sync_capabilities(adapter)
                caps_synced = True

            status = adapter.get_status()
            post_with_retry(f"{BACKEND_URL}/api/agent/heartbeat", status, max_attempts=2)

            if status.get("status") != "online":
                time.sleep(POLL_INTERVAL_SECONDS)
                continue

            claim_resp = requests.post(f"{BACKEND_URL}/api/agent/claim", headers=HEADERS, timeout=10)
            claim_data = claim_resp.json()
            job = claim_data.get("job")
            lease_token = claim_data.get("leaseToken")

            if job:
                print(f"[Printora Agent] Claimed job {job['order_code']}")
                status_url = f"{BACKEND_URL}/api/agent/jobs/{job['id']}/status"
                post_with_retry(status_url, {"status": "PRINTING", "pagesPrinted": 0, "leaseToken": lease_token})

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

                    last_hb = [time.monotonic()]

                    def on_progress(printed, total):
                        now = time.monotonic()
                        if printed >= total or now - last_hb[0] >= 15.0:
                            last_hb[0] = now
                            try:
                                post_with_retry(
                                    status_url,
                                    {"status": "PRINTING", "pagesPrinted": printed, "leaseToken": lease_token},
                                    max_attempts=2,
                                )
                            except Exception:
                                pass

                    adapter.print_pdf(tmp_path or "", job, on_progress=on_progress)
                    done_body = {
                        "status": "COMPLETED",
                        "pagesPrinted": job["selected_pages_count"] * job["copies"],
                        "leaseToken": lease_token,
                    }
                    try:
                        post_with_retry(status_url, done_body, max_attempts=4)
                    except Exception:
                        pending_status_queue.append((status_url, done_body))
                    print(f"[Printora Agent] Completed job {job['order_code']}")
                except Exception as exc:
                    err_body = {"status": "REVIEW_REQUIRED", "failureReason": str(exc), "leaseToken": lease_token}
                    try:
                        post_with_retry(status_url, err_body, max_attempts=4)
                    except Exception:
                        pending_status_queue.append((status_url, err_body))
                finally:
                    if tmp_path and os.path.exists(tmp_path):
                        os.remove(tmp_path)
        except Exception as err:
            print(f"[Printora Agent] Loop error: {err}")

        time.sleep(POLL_INTERVAL_SECONDS)


if __name__ == "__main__":
    main()
