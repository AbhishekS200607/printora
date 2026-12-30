import re
import subprocess
import time


class CupsPrinterAdapter:
    """Raspberry Pi CUPS adapter with real spooler state tracking and capability discovery."""

    def __init__(self, printer_name: str, poll_interval: float = 1.5):
        self.printer_name = printer_name
        self.poll_interval = poll_interval

    def get_status(self) -> dict:
        try:
            result = subprocess.run(
                ["lpstat", "-p", self.printer_name, "-l"],
                capture_output=True,
                text=True,
                timeout=15,
            )
        except subprocess.TimeoutExpired:
            return {
                "status": "offline",
                "statusMessage": "CUPS lpstat timed out",
                "paperLevel": 0,
                "tonerLevel": 100,
            }
        out = (result.stdout or "") + "\n" + (result.stderr or "")
        low = out.lower()

        if result.returncode != 0 or "unknown printer" in low:
            return {
                "status": "offline",
                "statusMessage": out.strip() or "Printer not found in CUPS",
                "paperLevel": 0,
                "tonerLevel": 100,
            }

        if "media-empty" in low or "out of paper" in low or "paper empty" in low:
            return {
                "status": "error",
                "statusMessage": "Paper out detected by CUPS",
                "paperLevel": 0,
                "tonerLevel": 100,
            }

        if "jam" in low:
            return {
                "status": "error",
                "statusMessage": "Paper jam detected by CUPS",
                "paperLevel": 50,
                "tonerLevel": 100,
            }

        if "disabled" in low or "offline" in low or "paused" in low:
            return {
                "status": "offline",
                "statusMessage": out.strip() or "CUPS printer disabled/offline",
                "paperLevel": 100,
                "tonerLevel": 100,
            }

        return {
            "status": "online",
            "statusMessage": "CUPS printer ready",
            "paperLevel": 100,
            "tonerLevel": 100,
        }

    def get_capabilities(self) -> dict:
        """Discovers real printer capabilities via lpoptions -p <printer> -l."""
        try:
            proc = subprocess.run(
                ["lpoptions", "-p", self.printer_name, "-l"],
                capture_output=True,
                text=True,
                timeout=15,
            )
            out = (proc.stdout or "").lower()
        except subprocess.TimeoutExpired:
            out = ""
        supports_color = ("colormodel" in out and ("rgb" in out or "color" in out or "cmyk" in out))
        supports_duplex = ("duplex" in out and ("duplexnotumble" in out or "two-sided" in out or "duplextumble" in out))

        sizes = []
        for s in ["A4", "A3", "Letter", "Legal"]:
            if s.lower() in out:
                sizes.append(s)
        if not sizes:
            sizes = ["A4"]

        return {
            "supports_color": supports_color,
            "supports_bw": True,
            "supports_duplex": supports_duplex,
            "supported_paper_sizes": sizes,
        }

    def build_lp_command(self, pdf_path: str, job: dict) -> list:
        color_mode = job.get("color_mode")
        use_rgb = color_mode == "color" or (color_mode == "auto" and int(job.get("color_pages_count") or 0) > 0)
        cmd = [
            "lp",
            "-d", self.printer_name,
            "-n", str(job["copies"]),
            "-o", f"media={job['paper_size']}",
            "-o", "sides=two-sided-long-edge" if job.get("duplex") else "sides=one-sided",
            "-o", f"ColorModel={'RGB' if use_rgb else 'Gray'}",
        ]
        if job.get("pages_per_sheet") in (2, 4, "2", "4"):
            cmd.extend(["-o", f"number-up={int(job['pages_per_sheet'])}"])
        if job.get("orientation") == "landscape":
            cmd.extend(["-o", "landscape"])
        if job.get("fit_to_page", True):
            cmd.extend(["-o", "fit-to-page"])
        rot_map = {90: 4, 180: 5, 270: 6}
        rot = int(job.get("rotation_deg") or 0)
        if rot in rot_map:
            cmd.extend(["-o", f"orientation-requested={rot_map[rot]}"])
        if job.get("clean_scan"):
            cmd.extend(["-o", "brightness=115"])
        if job.get("corner_stamp"):
            cmd.extend(["-o", f"page-label={str(job['corner_stamp'])[:40]}"])
        if job.get("page_range") and job["page_range"] != "all":
            cmd.extend(["-P", str(job["page_range"])])
        cmd.append(pdf_path)
        return cmd

    @staticmethod
    def exact_job_id_in_line(line: str, cups_job_id: str) -> bool:
        stripped = line.strip()
        if not stripped:
            return False
        return stripped.split()[0] == cups_job_id

    def get_ipp_job_state(self, cups_job_id: str) -> str:
        """
        Reads the IPP job-state for a specific CUPS job ID.
        Returns one of: 'completed', 'canceled', 'aborted', 'processing', 'pending', 'stopped', 'unknown'.
        """
        # Try ipptool first if available for exact IPP job-state attribute
        job_num = cups_job_id.rsplit("-", 1)[-1] if "-" in cups_job_id else cups_job_id
        if re.fullmatch(r"\d+", job_num):
            try:
                ipp = subprocess.run(
                    ["ipptool", "-t", f"ipp://localhost/jobs/{job_num}", "get-job-attributes.test"],
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                ipp_out = (ipp.stdout or "").lower()
                if ipp.returncode == 0 and "job-state" in ipp_out:
                    m = re.search(r"job-state\s*\([^)]+\)\s*=\s*([a-z0-9-]+)", ipp_out)
                    if m:
                        raw_state = m.group(1).strip()
                        state_map = {
                            "3": "pending",
                            "4": "pending",
                            "5": "processing",
                            "6": "stopped",
                            "7": "canceled",
                            "8": "aborted",
                            "9": "completed",
                        }
                        return state_map.get(raw_state, raw_state)
            except (FileNotFoundError, subprocess.TimeoutExpired):
                pass

        # Fallback: parse lpstat -W all -l -o <printer> for the exact job ID token
        try:
            lp_all = subprocess.run(
                ["lpstat", "-W", "all", "-l", "-o", self.printer_name],
                capture_output=True,
                text=True,
                timeout=15,
            )
        except subprocess.TimeoutExpired:
            return "unknown"
        out = lp_all.stdout or ""
        in_block = False
        block_lines = []
        for line in out.splitlines():
            stripped = line.strip()
            if not line.startswith((" ", "\t")) and stripped:
                if in_block:
                    break
                if self.exact_job_id_in_line(line, cups_job_id):
                    in_block = True
                    block_lines.append(stripped.lower())
            elif in_block:
                block_lines.append(stripped.lower())

        if not in_block:
            return "unknown"

        block_text = "\n".join(block_lines)
        if "aborted" in block_text:
            return "aborted"
        if "canceled" in block_text or "cancelled" in block_text:
            return "canceled"
        if "stopped" in block_text:
            return "stopped"
        if "completed" in block_text:
            return "completed"
        if "printing" in block_text or "processing" in block_text:
            return "processing"
        return "pending"

    def cancel_job(self, cups_job_id: str) -> None:
        """Cancels an in-flight or pending CUPS job so it cannot print after restart."""
        try:
            subprocess.run(["cancel", cups_job_id], capture_output=True, text=True, timeout=15)
        except subprocess.TimeoutExpired:
            pass

    def print_pdf(self, pdf_path: str, job: dict, on_progress=None, timeout_seconds: int = None, on_job_submitted=None) -> str:
        cmd = self.build_lp_command(pdf_path, job)
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(f"CUPS lp submission timed out: {exc}") from exc
        if proc.returncode != 0:
            raise RuntimeError(f"CUPS submission failed: {(proc.stderr or proc.stdout).strip()}")

        match = re.search(r"request id is\s+(\S+)", proc.stdout or "")
        if not match:
            raise RuntimeError(f"Could not parse CUPS job ID from lp output: {proc.stdout!r}")
        cups_job_id = match.group(1)
        if on_job_submitted:
            on_job_submitted(cups_job_id)

        total_pages = max(1, int(job.get("selected_pages_count", 1)) * int(job.get("copies", 1)))
        deadline = time.monotonic() + (timeout_seconds if timeout_seconds is not None else max(120, total_pages * 20))

        while True:
            if time.monotonic() > deadline:
                raise TimeoutError(f"CUPS job {cups_job_id} timed out (stuck in spooler)")

            state = self.get_ipp_job_state(cups_job_id)
            if state == "completed":
                if on_progress:
                    on_progress(total_pages, total_pages)
                return cups_job_id

            if state in ("canceled", "cancelled", "aborted", "stopped"):
                raise RuntimeError(f"CUPS job {cups_job_id} ended with state: {state}")

            hw = self.get_status()
            if hw["status"] in ("error", "offline"):
                raise RuntimeError(f"Printer fault during {cups_job_id}: {hw['statusMessage']}")

            if state == "unknown":
                raise RuntimeError(f"CUPS job {cups_job_id} disappeared from spooler without completing")

            if on_progress:
                on_progress(0, total_pages)
            time.sleep(self.poll_interval)
