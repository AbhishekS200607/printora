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

    def test_build_lp_command_supports_nup_and_orientation(self):
        cmd2 = self.adapter.build_lp_command("/tmp/doc.pdf", {
            **self.job,
            "pages_per_sheet": 2,
            "orientation": "landscape",
        })
        self.assertIn("number-up=2", cmd2)
        self.assertIn("landscape", cmd2)

        cmd4 = self.adapter.build_lp_command("/tmp/doc.pdf", {
            **self.job,
            "pages_per_sheet": 4,
            "orientation": "portrait",
        })
        self.assertIn("number-up=4", cmd4)
        self.assertNotIn("landscape", cmd4)

    def test_build_lp_command_supports_fit_rotate_clean_scan_and_stamp(self):
        cmd = self.adapter.build_lp_command("/tmp/doc.pdf", {
            **self.job,
            "fit_to_page": True,
            "rotation_deg": 90,
            "clean_scan": True,
            "corner_stamp": "Abhishek 21CS045",
        })
        self.assertIn("fit-to-page", cmd)
        self.assertIn("orientation-requested=4", cmd)
        self.assertIn("brightness=115", cmd)
        self.assertIn("page-label=Abhishek 21CS045", cmd)

    def test_build_lp_command_auto_color_uses_rgb_when_color_pages_present(self):
        cmd_rgb = self.adapter.build_lp_command("/tmp/doc.pdf", {
            **self.job,
            "color_mode": "auto",
            "color_pages_count": 2,
            "bw_pages_count": 1,
        })
        self.assertIn("ColorModel=RGB", cmd_rgb)

        cmd_gray = self.adapter.build_lp_command("/tmp/doc.pdf", {
            **self.job,
            "color_mode": "auto",
            "color_pages_count": 0,
            "bw_pages_count": 3,
        })
        self.assertIn("ColorModel=Gray", cmd_gray)

    @patch("cups_adapter.subprocess.run")
    def test_print_pdf_waits_for_ipp_completed_state(self, mock_run):
        mock_run.side_effect = [
            cp(0, "request id is HP_LaserJet-42 (1 file(s))\n"),  # lp
            cp(0, "job-state (enum) = processing\n"),  # ipptool processing
            cp(0, "printer HP_LaserJet is printing.\n"),  # get_status
            cp(0, "job-state (enum) = completed\n"),  # ipptool completed
        ]
        progress_calls = []
        jid = self.adapter.print_pdf("/tmp/doc.pdf", self.job, on_progress=lambda p, t: progress_calls.append((p, t)))
        self.assertEqual(jid, "HP_LaserJet-42")
        self.assertEqual(progress_calls[-1], (6, 6))

    @patch("cups_adapter.subprocess.run")
    def test_print_pdf_fails_on_canceled_and_aborted_ipp_states(self, mock_run):
        for bad_state in ("canceled", "aborted"):
            mock_run.side_effect = [
                cp(0, "request id is HP_LaserJet-43 (1 file(s))\n"),
                cp(0, f"job-state (enum) = {bad_state}\n"),
            ]
            with self.assertRaisesRegex(RuntimeError, bad_state):
                self.adapter.print_pdf("/tmp/doc.pdf", self.job)

    @patch("cups_adapter.subprocess.run")
    def test_print_pdf_detects_paper_jam(self, mock_run):
        mock_run.side_effect = [
            cp(0, "request id is HP_LaserJet-44 (1 file(s))\n"),
            cp(0, "job-state (enum) = processing\n"),
            cp(0, "printer HP_LaserJet disabled - Paper jam detected\n"),
        ]
        with self.assertRaisesRegex(RuntimeError, "Paper jam"):
            self.adapter.print_pdf("/tmp/doc.pdf", self.job)

    @patch("cups_adapter.subprocess.run")
    def test_print_pdf_times_out_when_stuck(self, mock_run):
        mock_run.side_effect = [
            cp(0, "request id is HP_LaserJet-45 (1 file(s))\n"),
        ] + [cp(0, "job-state (enum) = processing\n"), cp(0, "printer HP_LaserJet is printing.\n")] * 10

        with self.assertRaises(TimeoutError):
            self.adapter.print_pdf("/tmp/doc.pdf", self.job, timeout_seconds=0.02)

    @patch("cups_adapter.subprocess.run")
    def test_get_capabilities_parses_lpoptions(self, mock_run):
        mock_run.return_value = cp(0, "ColorModel/Color Mode: *Gray RGB\nDuplex/2-Sided: *None DuplexNoTumble\nPageSize/Media Size: *A4 Letter\n")
        caps = self.adapter.get_capabilities()
        self.assertTrue(caps["supports_color"])
        self.assertTrue(caps["supports_duplex"])
        self.assertEqual(caps["supported_paper_sizes"], ["A4", "Letter"])

    @patch("cups_adapter.subprocess.run")
    def test_exact_job_id_never_matches_substring(self, mock_run):
        # HP_LaserJet-42 is completed, but HP_LaserJet-4 is still processing (must NOT substring-match 42!)
        lpstat_out = (
            "HP_LaserJet-42 user 1024 ...\n"
            "\tStatus: completed\n"
            "HP_LaserJet-4 user 1024 ...\n"
            "\tStatus: processing\n"
        )
        mock_run.side_effect = [FileNotFoundError(), cp(0, lpstat_out)]
        state = self.adapter.get_ipp_job_state("HP_LaserJet-4")
        self.assertEqual(state, "processing")

        self.assertTrue(CupsPrinterAdapter.exact_job_id_in_line("HP_LaserJet-4 user 1024", "HP_LaserJet-4"))
        self.assertFalse(CupsPrinterAdapter.exact_job_id_in_line("HP_LaserJet-42 user 1024", "HP_LaserJet-4"))


if __name__ == "__main__":
    unittest.main()
