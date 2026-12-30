import json
import os
import sys
import tempfile
import time
import requests

from config import BACKEND_URL, STATION_CODE, AGENT_TOKEN, DRIVER_MODE, CUPS_PRINTER_NAME, POLL_INTERVAL_SECONDS, STATE_FILE
from virtual_adapter import VirtualPrinterAdapter
from cups_adapter import CupsPrinterAdapter

HEADERS = {
    "x-printer-station": STATION_CODE,
    "x-printer-token": AGENT_TOKEN,
}


def build_adapter():
    if DRIVER_MODE == "cups":
        if not CUPS_PRINTER_NAME.strip():
            raise ValueError("SMARTPRINT_CUPS_PRINTER must be set when DRIVER_MODE=cups.")
        return CupsPrinterAdapter(CUPS_PRINTER_NAME.strip())
    return VirtualPrinterAdapter()


def load_state(state_file: str = STATE_FILE) -> dict:
    if not os.path.exists(state_file):
        return {"active_job": None, "pending_status_queue": []}
    try:
        with open(state_file, "r", encoding="utf-8") as f:
            data = json.load(f)
        return {
            "active_job": data.get("active_job"),
            "pending_status_queue": list(data.get("pending_status_queue") or []),
        }
    except Exception:
        return {"active_job": None, "pending_status_queue": []}


def save_state(state: dict, state_file: str = STATE_FILE) -> None:
    parent = os.path.dirname(os.path.abspath(state_file))
    os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".state_", suffix=".tmp", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f)
        os.replace(tmp, state_file)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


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


def flush_pending_status_queue(state: dict, state_file: str = STATE_FILE) -> None:
    while state["pending_status_queue"]:
        item = state["pending_status_queue"][0]
        post_with_retry(item["url"], item["body"], max_attempts=3)
        state["pending_status_queue"].pop(0)
        save_state(state, state_file)


def recover_on_startup(adapter, state_file: str = STATE_FILE) -> dict:
    """Flushes persisted status updates and checks/cancels any interrupted CUPS job before claiming."""
    state = load_state(state_file)
    flush_pending_status_queue(state, state_file)

    active = state.get("active_job")
    if active:
        job_id = active["job_id"]
        lease_token = active.get("lease_token")
        cups_job_id = active.get("cups_job_id")
        total_pages = active.get("total_pages", 1)
        status_url = f"{BACKEND_URL}/api/agent/jobs/{job_id}/status"

        body = {
            "status": "REVIEW_REQUIRED",
            "failureReason": "Agent restarted before CUPS job submission.",
            "leaseToken": lease_token,
        }

        if cups_job_id and hasattr(adapter, "get_ipp_job_state"):
            ipp_state = adapter.get_ipp_job_state(cups_job_id)
            if ipp_state == "completed":
                body = {
                    "status": "COMPLETED",
                    "pagesPrinted": total_pages,
                    "leaseToken": lease_token,
                }
            else:
                if ipp_state in ("pending", "processing", "stopped") and hasattr(adapter, "cancel_job"):
                    adapter.cancel_job(cups_job_id)
                body = {
                    "status": "REVIEW_REQUIRED",
                    "failureReason": f"Agent restarted mid-job (CUPS job {cups_job_id} state: {ipp_state}).",
                    "leaseToken": lease_token,
                }

        try:
            post_with_retry(status_url, body, max_attempts=4)
        except Exception:
            state["pending_status_queue"].append({"url": status_url, "body": body})
        state["active_job"] = None
        save_state(state, state_file)

    return state


def sync_capabilities(adapter):
    if hasattr(adapter, "get_capabilities"):
        try:
            caps = adapter.get_capabilities()
            post_with_retry(f"{BACKEND_URL}/api/agent/capabilities", caps, max_attempts=3)
            print(f"[Printora Agent] Synced capabilities: {caps}")
        except Exception as err:
            print(f"[Printora Agent] Capability sync deferred: {err}")


def main():
    if DRIVER_MODE == "cups" and not AGENT_TOKEN:
        print("[Printora Agent] ERROR: SMARTPRINT_AGENT_TOKEN must be set when DRIVER_MODE=cups.", file=sys.stderr)
        sys.exit(1)
    if DRIVER_MODE == "cups" and not CUPS_PRINTER_NAME.strip():
        print("[Printora Agent] ERROR: SMARTPRINT_CUPS_PRINTER must be set when DRIVER_MODE=cups.", file=sys.stderr)
        sys.exit(1)
    adapter = build_adapter()
    print(f"[Printora Agent] Started for station {STATION_CODE} in {DRIVER_MODE} mode")
    caps_synced = False
    state = recover_on_startup(adapter, STATE_FILE)

    while True:
        try:
            flush_pending_status_queue(state, STATE_FILE)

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
                total_pages = int(job["selected_pages_count"]) * int(job["copies"])
                state["active_job"] = {
                    "job_id": job["id"],
                    "order_code": job["order_code"],
                    "lease_token": lease_token,
                    "cups_job_id": None,
                    "total_pages": total_pages,
                }
                save_state(state, STATE_FILE)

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

                    def on_job_submitted(cups_job_id):
                        if state.get("active_job"):
                            state["active_job"]["cups_job_id"] = cups_job_id
                            save_state(state, STATE_FILE)

                    if DRIVER_MODE == "cups":
                        adapter.print_pdf(tmp_path or "", job, on_progress=on_progress, on_job_submitted=on_job_submitted)
                    else:
                        adapter.print_pdf(tmp_path or "", job, on_progress=on_progress)

                    done_body = {
                        "status": "COMPLETED",
                        "pagesPrinted": total_pages,
                        "leaseToken": lease_token,
                    }
                    try:
                        post_with_retry(status_url, done_body, max_attempts=4)
                    except Exception:
                        state["pending_status_queue"].append({"url": status_url, "body": done_body})
                    state["active_job"] = None
                    save_state(state, STATE_FILE)
                    print(f"[Printora Agent] Completed job {job['order_code']}")
                except Exception as exc:
                    err_body = {"status": "REVIEW_REQUIRED", "failureReason": str(exc), "leaseToken": lease_token}
                    try:
                        post_with_retry(status_url, err_body, max_attempts=4)
                    except Exception:
                        state["pending_status_queue"].append({"url": status_url, "body": err_body})
                    state["active_job"] = None
                    save_state(state, STATE_FILE)
                finally:
                    if tmp_path and os.path.exists(tmp_path):
                        os.remove(tmp_path)
        except Exception as err:
            print(f"[Printora Agent] Loop error: {err}")

        time.sleep(POLL_INTERVAL_SECONDS)


if __name__ == "__main__":
    main()
