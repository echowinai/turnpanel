"""Offline input checks. Run with .venv/bin/python -B -m unittest test_speech_detector."""

import unittest
from unittest.mock import Mock

import numpy as np

from speech_detector import completed_transcript


class SpeechInputTest(unittest.TestCase):
    def test_unfinished_decode_never_exposes_a_prefix(self):
        tok = Mock()
        tok.token_to_id.return_value = 3
        for ids in ([], [42], [42, 3, 42], [42] * 506):
            self.assertEqual(completed_transcript(tok, np.array(ids)), "")
        tok.decode.assert_not_called()
        tok.decode.return_value = " Go, go! "
        self.assertEqual(completed_transcript(tok, np.array([42, 42, 3])), "Go, go!")
        tok.token_to_id.assert_called_with("<|endoftext|>")
