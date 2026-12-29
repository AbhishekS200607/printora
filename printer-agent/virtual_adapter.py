import time


class VirtualPrinterAdapter:
    """Simulates a physical printer without requiring CUPS or hardware."""

    def __init__(self, ppm: int = 12):
        self.ppm = ppm

    def get_status(self) -> dict:
        return {
            "status": "online",
            "statusMessage": "Virtual printer ready",
            "paperLevel": 95,
            "tonerLevel": 90,
        }

    def print_pdf(self, pdf_path: str, job: dict, on_progress=None) -> None:
        total_pages = int(job["selected_pages_count"]) * int(job["copies"])
        delay = max(0.2, 60.0 / max(self.ppm, 6) * 0.25)
        for page in range(1, total_pages + 1):
            time.sleep(delay)
            if on_progress:
                on_progress(page, total_pages)
