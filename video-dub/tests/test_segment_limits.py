import contextlib
import io
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import dub_video
from index_dub import segment


class SegmentLimitTest(unittest.TestCase):
    def test_invalid_limit_never_reaches_backend_or_splitter(self):
        for limit in (0.0, -1.0, float("nan"), float("inf"), float("-inf")):
            with self.subTest(limit=limit):
                with patch.object(segment, "segment_ffmpeg") as backend:
                    with self.assertRaisesRegex(ValueError, "max_dur"):
                        segment.segment_audio("unused.wav", backend="ffmpeg", max_dur=limit)
                    backend.assert_not_called()

    def test_nonfinite_limit_at_splitter(self):
        with patch.object(segment, "_energy_quietest_split", side_effect=AssertionError):
            for limit in (float("nan"), float("inf")):
                with self.subTest(limit=limit), self.assertRaisesRegex(ValueError, "max_dur"):
                    segment._enforce_max_dur([(0.0, 1.0)], None, 16000, limit)

    def test_cli_rejects_limit_before_creating_a_workdir(self):
        for limit in ("nan", "inf"):
            argv = ["dub_video", "unused.wav", "--lang", "en", "--max-seg", limit]
            with self.subTest(limit=limit), patch.object(sys, "argv", argv):
                with patch("tempfile.mkdtemp", side_effect=AssertionError):
                    stderr = io.StringIO()
                    with contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as exc:
                        dub_video.main()
                    self.assertEqual(exc.exception.code, 2)
                    self.assertIn("--max-seg", stderr.getvalue())
