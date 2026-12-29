import re
import subprocess
import time


class CupsPrinterAdapter:
    """Raspberry Pi CUPS adapter with real spooler state tracking and capability discovery."""

    def __init__(self, printer_name: str, poll_interval: float = 1.5):
        self.printer_name = printer_name
        self.poll_interval = poll_interval

    def get_status(self) -> dict:
        result = subprocess.run(
            ["lpstat", "-p", self.printer_name, "-l"],
            capture_output=True,
            text=True,
        )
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
        proc = subprocess.run(
            ["lpoptions", "-p", self.printer_name, "-l"],
            capture_output=True,
            text=True,
        )
        out = (proc.stdout or "").lower()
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
        cmd = [
            "lp",
            "-d", self.printer_name,
            "-n", str(job["copies"]),
            "-o", f"media={job['paper_size']}",
            "-o", "sides=two-sided-long-edge" if job.get("duplex") else "sides=one-sided",
            "-o", f"ColorModel={'RGB' if job.get('color_mode') == 'color' else 'Gray'}",
        ]
        if job.get("page_range") and job["page_range"] != "all":
            cmd.extend(["-P", str(job["page_range"])])
        cmd.append(pdf_path)
        return cmd

    def print_pdf(self, pdf_path: str, job: dict, on_progress=None, timeout_seconds: int = None) -> str:
        cmd = self.build_lp_command(pdf_path, job)
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(f"CUPS submission failed: {(proc.stderr or proc.stdout).strip()}")

        match = re.search(r"request id is\s+(\S+)", proc.stdout or "")
        if not match:
            raise RuntimeError(f"Could not parse CUPS job ID from lp output: {proc.stdout!r}")
        cups_job_id = match.group(1)

        total_pages = max(1, int(job.get("selected_pages_count", 1)) * int(job.get("copies", 1)))
        deadline = time.monotonic() + (timeout_seconds if timeout_seconds is not None else max(120, total_pages * 20))

        while True:
            if time.monotonic() > deadline:
                raise TimeoutError(f"CUPS job {cups_job_id} timed out (stuck in spooler)")

            # Check if job appears in completed queue
            comp = subprocess.run(
                ["lpstat", "-W", "completed", "-o", self.printer_name],
                capture_output=True,
                text=True,
            )
            if cups_job_id in (comp.stdout or ""):
                if on_progress:
                    on_progress(total_pages, total_pages)
                return cups_job_id

            # Check if job is still active/pending
            active = subprocess.run(
                ["lpstat", "-W", "not-completed", "-o", self.printer_name],
                capture_output=True,
                text=True,
            )
            active_out = active.stdout or ""

            # Check printer hardware health while waiting
            hw = self.get_status()
            if hw["status"] in ("error", "offline"):
                raise RuntimeError(f"Printer fault during {cups_job_id}: {hw['statusMessage']}")

            if cups_job_id not in active_out:
                # Re-check completed once in case it finished between calls
                comp2 = subprocess.run(
                    ["lpstat", "-W", "completed", "-o", self.printer_name],
                    capture_output=True,
                    text=True,
                )
                if cups_job_id in (comp2.stdout or ""):
                    if on_progress:
                        on_progress(total_pages, total_pages)
                    return cups_job_id
                raise RuntimeError(f"CUPS job {cups_job_id} was cancelled or aborted before completion")

            if on_progress:
                on_progress(0, total_pages)
            time.sleep(self.poll_interval)
