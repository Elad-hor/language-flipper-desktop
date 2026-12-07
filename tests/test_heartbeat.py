"""Tests for flipper_daemon/heartbeat.py — stdlib unittest, no network, runs anywhere."""

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from flipper_daemon import heartbeat, storage  # noqa: E402


class HeartbeatTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = Path(self.tmp.name)
        self.patches = [
            mock.patch.object(storage, "_DATA_DIR", d),
            mock.patch.object(storage, "_DATA_FILE", d / "data.json"),
            mock.patch.object(heartbeat, "_LOG", str(d / "lf-ping.log")),
            mock.patch.dict(os.environ, {}, clear=False),
        ]
        for p in self.patches:
            p.start()
        os.environ.pop("LF_NO_PING", None)
        self.sent = []

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def _send(self, payload):
        self.sent.append(payload)
        return True

    def test_first_ping_is_new_then_once_per_day(self):
        self.assertTrue(heartbeat.ping_if_due(send=self._send))
        self.assertFalse(heartbeat.ping_if_due(send=self._send))
        self.assertEqual(len(self.sent), 1)
        self.assertTrue(self.sent[0]["new"])

    def test_next_day_pings_again_not_new(self):
        heartbeat.ping_if_due(send=self._send)
        with mock.patch.object(heartbeat, "_today", return_value="2999-01-01"):
            self.assertTrue(heartbeat.ping_if_due(send=self._send))
        self.assertFalse(self.sent[1]["new"])

    def test_payload_has_no_identifying_fields(self):
        heartbeat.ping_if_due(send=self._send)
        self.assertEqual(set(self.sent[0]), {"os", "v", "pro", "new"})

    def test_pro_reads_cached_licence(self):
        storage.set_license_info({"success": True})
        heartbeat.ping_if_due(send=self._send)
        self.assertTrue(self.sent[0]["pro"])

    def test_failed_send_retries_later(self):
        def boom(_):
            raise OSError("offline")
        self.assertFalse(heartbeat.ping_if_due(send=boom))
        self.assertTrue(heartbeat.ping_if_due(send=self._send))
        self.assertTrue(self.sent[0]["new"])

    def test_rejected_send_is_not_recorded(self):
        self.assertFalse(heartbeat.ping_if_due(send=lambda _: False))
        self.assertIsNone(storage.get_ping_state()["last_ping_day"])

    def test_opt_out_flag(self):
        data = storage._load()
        data["telemetry_off"] = True
        storage._save(data)
        self.assertFalse(heartbeat.ping_if_due(send=self._send))
        self.assertEqual(self.sent, [])

    def test_opt_out_env(self):
        os.environ["LF_NO_PING"] = "1"
        self.assertFalse(heartbeat.ping_if_due(send=self._send))
        self.assertEqual(self.sent, [])

    def test_start_does_nothing_from_source(self):
        with mock.patch.object(heartbeat.threading, "Thread") as t:
            heartbeat.start()
        t.assert_not_called()


if __name__ == "__main__":
    unittest.main()
