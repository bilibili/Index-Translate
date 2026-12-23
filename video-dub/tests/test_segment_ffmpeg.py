"""Check the fallback VAD without a model or an FFmpeg installation."""
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from index_dub.segment import segment_audio


class SegmentFFmpegTest(unittest.TestCase):
    def segment(self, returncode, stderr):
        result = subprocess.CompletedProcess(["ffmpeg"], returncode, stderr=stderr)
        with patch("subprocess.run", return_value=result), patch(
            "soundfile.read", return_value=(np.zeros(32000), 16000)
        ):
            return segment_audio(Path("speech.wav"), backend="ffmpeg")

    def test_partial_silence_log_from_failed_process_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "filter failed"):
            self.segment(1, "silence_start: 0.5\nsilence_end: 1.5\nfilter failed")

    def test_success_without_silence_keeps_all_speech(self):
        self.assertEqual(self.segment(0, ""), [(0.0, 2.0)])

    def test_success_with_silence_keeps_padded_spans(self):
        log = "silence_start: 0.5\nsilence_end: 1.5"
        self.assertEqual(self.segment(0, log), [(0.0, 0.55), (1.45, 2.0)])
