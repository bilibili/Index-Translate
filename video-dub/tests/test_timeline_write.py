"""The file writer must match the in-memory mix, including global gain."""
import os
import tempfile
import unittest

import numpy as np
import soundfile as sf

from index_dub import timeline


class TimelineWriterTest(unittest.TestCase):
    def test_pcm_matches_memory_track(self):
        sr = 24000
        with tempfile.TemporaryDirectory() as workdir:
            first = os.path.join(workdir, "first.wav")
            loud = os.path.join(workdir, "loud.wav")
            sf.write(first, np.full((6768, 2), [0.25, 0.125]), sr)
            sf.write(loud, np.full(6768, -1.0), sr)
            # Adjacent spans, a missing segment, a late peak, and trailing silence.
            spans = [(0.0, 0.282), (0.282, 0.564), (0.564, 0.8), (2.0, 2.282)]
            wavs = [first, first, None, loud]
            for duration in (2.1, 3.0):
                with self.subTest(duration=duration):
                    self.compare(spans, wavs, duration, workdir)

    def test_all_silence(self):
        with tempfile.TemporaryDirectory() as workdir:
            self.compare([(0.1, 0.2)], [None], 12.345, workdir)

    def compare(self, spans, wavs, duration, workdir):
        expected = os.path.join(workdir, "reference.wav")
        actual = os.path.join(workdir, "actual.wav")
        track, sr = timeline.build_track(spans, wavs, duration, workdir)
        sf.write(expected, track, sr, subtype="PCM_16")
        timeline.write_track(actual, spans, wavs, duration, workdir)
        self.assertEqual(sf.info(actual).subtype, "PCM_16")
        self.assertEqual(sf.info(actual).samplerate, sr)
        np.testing.assert_array_equal(sf.read(expected, dtype="int16")[0],
                                      sf.read(actual, dtype="int16")[0])
