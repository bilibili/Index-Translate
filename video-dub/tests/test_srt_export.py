import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from index_dub.subtitles import write_bilingual_srt, write_srt


class SubtitleExportTest(unittest.TestCase):
    def test_blank_lines_do_not_split_a_translation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "translated.srt"
            write_srt(path, [(0, 1.25), (1.5, 2)], ["one\r\n\r\ntwo", "three"])
            self.assertEqual(path.read_text(encoding="utf-8"), (
                "1\n00:00:00,000 --> 00:00:01,250\none\ntwo\n\n"
                "2\n00:00:01,500 --> 00:00:02,000\nthree\n\n"
            ))

    def test_bilingual_lines_stay_in_the_same_cue(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "bilingual.srt"
            write_bilingual_srt(path, [(0, 2)], ["一\n  \n二"], ["one\n\ntwo"])
            self.assertEqual(path.read_text(encoding="utf-8"), (
                "1\n00:00:00,000 --> 00:00:02,000\n一\n二\none\ntwo\n\n"
            ))
