import os
import tempfile
import unittest
from unittest.mock import MagicMock, patch

import main as agent_main


class TestAgentRecovery(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.state_file = os.path.join(self.tmp_dir.name, "agent_state.json")

    def tearDown(self):
        self.tmp_dir.cleanup()

    @patch("main.post_with_retry")
    def test_recover_cancels_in_flight_cups_job_and_flags_review(self, mock_post):
        agent_main.save_state({
            "active_job": {
                "job_id": "job-99",
                "order_code": "SP-99",
                "lease_token": "lease_99",
                "cups_job_id": "HP_LaserJet-99",
                "total_pages": 5,
            },
            "pending_status_queue": [
                {"url": "http://localhost:3001/api/agent/jobs/job-98/status", "body": {"status": "COMPLETED"}}
            ],
        }, self.state_file)

        adapter = MagicMock()
        adapter.get_ipp_job_state.return_value = "processing"

        new_state = agent_main.recover_on_startup(adapter, self.state_file)

        # Pending queue flushed first, old CUPS job cancelled, job-99 reported REVIEW_REQUIRED
        self.assertEqual(mock_post.call_count, 2)
        self.assertEqual(mock_post.call_args_list[0].args[1]["status"], "COMPLETED")
        adapter.cancel_job.assert_called_once_with("HP_LaserJet-99")
        self.assertEqual(mock_post.call_args_list[1].args[1]["status"], "REVIEW_REQUIRED")
        self.assertIsNone(new_state["active_job"])
        self.assertEqual(new_state["pending_status_queue"], [])

    @patch("main.post_with_retry")
    def test_recover_marks_completed_when_cups_finished_before_restart(self, mock_post):
        agent_main.save_state({
            "active_job": {
                "job_id": "job-100",
                "order_code": "SP-100",
                "lease_token": "lease_100",
                "cups_job_id": "HP_LaserJet-100",
                "total_pages": 4,
            },
            "pending_status_queue": [],
        }, self.state_file)

        adapter = MagicMock()
        adapter.get_ipp_job_state.return_value = "completed"

        new_state = agent_main.recover_on_startup(adapter, self.state_file)

        adapter.cancel_job.assert_not_called()
        self.assertEqual(mock_post.call_args_list[0].args[1]["status"], "COMPLETED")
        self.assertEqual(mock_post.call_args_list[0].args[1]["pagesPrinted"], 4)
        self.assertIsNone(new_state["active_job"])

    def test_cups_mode_exits_and_fails_when_printer_name_empty(self):
        with patch.object(agent_main, "DRIVER_MODE", "cups"), \
             patch.object(agent_main, "AGENT_TOKEN", "secret-token"), \
             patch.object(agent_main, "CUPS_PRINTER_NAME", "   "):
            with self.assertRaises(ValueError):
                agent_main.build_adapter()
            with self.assertRaises(SystemExit) as ctx:
                agent_main.main()
            self.assertEqual(ctx.exception.code, 1)


if __name__ == "__main__":
    unittest.main()
