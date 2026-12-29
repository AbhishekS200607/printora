import unittest
from unittest.mock import patch, MagicMock
from cups_adapter import CupsPrinterAdapter


def cp(rc=0, stdout="", stderr=""):
    m = MagicMock()
    m.returncode = rc
    m.stdout = stdout
    m.stderr = stderr
    return m


class TestCupsPrinterAdapter(unittest.TestCase):
    def setUp(self):
        self.adapter = CupsPrinterAdapter("HP_LaserJet", poll_interval=0.01)
        self.job = {
            "id": "job-1",
            "copies": 2,
            "paper_size": "A4",
            "duplex": True,
            "color_mode": "color",
            "page_range": "1-3",
            "selected_pages_count": 3,
        }

    def test_build_lp_command_forwards_all_options(self):
        cmd = self.adapter.build_lp_command("/tmp/doc.pdf", self.job)
        self.assertEqual(cmd[:4], ["lp", "-d", "HP_LaserJet", "-n"])
        self.assertIn("2", cmd)
        self.assertIn("media=A4", cmd)
        self.assertIn("sides=two-sided-long-edge", cmd)
        self.assertIn("ColorModel=RGB", cmd)
        self.assertIn("-P", cmd)
        self.assertIn("1-3", cmd)
        self.assertEqual(cmd[-1], "/tmp/doc.pdf")

    @patch("cups_adapter.subprocess.run")
    def test_print_pdf_waits_for_completed_state(self, mock_run):
        mock_run.side_effect = [
            cp(0, "request id is HP_LaserJet-42 (1 file(s))\n"),  # lp
            cp(0, ""),  # lpstat completed (not yet)
            cp(0, "HP_LaserJet-42 user 1024 ...\n"),  # lpstat not-completed (still printing)
            cp(0, "printer HP_LaserJet is idle.\n"),  # get_status
            cp(0, "HP_LaserJet-42 user 1024 ...\n"),  # lpstat completed (now done!)
        ]
        progress_calls = []
        jid = self.adapter.print_pdf("/tmp/doc.pdf", self.job, on_progress=lambda p, t: progress_calls.append((p, t)))
        self.assertEqual(jid, "HP_LaserJet-42")
        self.assertEqual(progress_calls[-1], (6, 6))

    @patch("cups_adapter.subprocess.run")
    def test_print_pdf_detects_cancelled_or_aborted_job(self, mock_run):
        mock_run.side_effect = [
            cp(0, "request id is HP_LaserJet-43 (1 file(s))\n"),
            cp(0, ""),  # completed
            cp(0, ""),  # not-completed (gone!)
            cp(0, "printer HP_LaserJet is idle.\n"),  # get_status
            cp(0, ""),  # completed re-check (still missing -> cancelled/aborted)
        ]
        with self.assertRaisesRegex(RuntimeError, "cancelled or aborted"):
            self.adapter.print_pdf("/tmp/doc.pdf", self.job)

    @patch("cups_adapter.subprocess.run")
    def test_print_pdf_detects_paper_jam_and_timeout(self, mock_run):
        mock_run.side_effect = [
            cp(0, "request id is HP_LaserJet-44 (1 file(s))\n"),
            cp(0, ""),
            cp(0, "HP_LaserJet-44 user 1024\n"),
            cp(0, "printer HP_LaserJet disabled - Paper jam detected\n"),
        ]
        with self.assertRaisesRegex(RuntimeError, "Paper jam"):
            self.adapter.print_pdf("/tmp/doc.pdf", self.job)

    @patch("cups_adapter.subprocess.run")
    def test_print_pdf_times_out_when_stuck(self, mock_run):
        mock_run.side_effect = [
            cp(0, "request id is HP_LaserJet-45 (1 file(s))\n"),
        ] + [cp(0, ""), cp(0, "HP_LaserJet-45\n"), cp(0, "printer HP_LaserJet is printing.\n")] * 10

        with self.assertRaises(TimeoutError):
            self.adapter.print_pdf("/tmp/doc.pdf", self.job, timeout_seconds=0.02)

    @patch("cups_adapter.subprocess.run")
    def test_get_capabilities_parses_lpoptions(self, mock_run):
        mock_run.return_value = cp(0, "ColorModel/Color Mode: *Gray RGB\nDuplex/2-Sided: *None DuplexNoTumble\nPageSize/Media Size: *A4 Letter\n")
        caps = self.adapter.get_capabilities()
        self.assertTrue(caps["supports_color"])
        self.assertTrue(caps["supports_duplex"])
        self.assertEqual(caps["supported_paper_sizes"], ["A4", "Letter"])


if __name__ == "__main__":
    unittest.main()
