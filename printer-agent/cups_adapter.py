import subprocess


class CupsPrinterAdapter:
    """Future Raspberry Pi CUPS adapter (drop-in replacement for VirtualPrinterAdapter)."""

    def __init__(self, printer_name: str):
        self.printer_name = printer_name

    def get_status(self) -> dict:
        result = subprocess.run(["lpstat", "-p", self.printer_name], capture_output=True, text=True)
        online = result.returncode == 0 and "disabled" not in result.stdout.lower()
        return {
            "status": "online" if online else "offline",
            "statusMessage": result.stdout.strip() or "CUPS status check",
            "paperLevel": 100,
            "tonerLevel": 100,
        }

    def print_pdf(self, pdf_path: str, job: dict, on_progress=None) -> None:
        cmd = [
            "lp",
            "-d", self.printer_name,
            "-n", str(job["copies"]),
            "-o", f"media={job['paper_size']}",
            "-o", "sides=two-sided-long-edge" if job["duplex"] else "sides=one-sided",
            "-o", f"ColorModel={'RGB' if job['color_mode'] == 'color' else 'Gray'}",
        ]
        if job.get("page_range") and job["page_range"] != "all":
            cmd.extend(["-P", job["page_range"]])
        cmd.append(pdf_path)

        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(f"CUPS print failed: {proc.stderr.strip()}")
