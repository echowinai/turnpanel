"""Soprano 80M on ONNX Runtime, speaking a line while its words are still arriving.

Soprano conditions on a whole prompt, so text cannot be fed word by word the
way Trelis takes it. Instead the line is cut into sentences or long clauses as
they complete, each is generated on its own, and its audio is decoded in
sliding windows while the tokens are still being generated.
"""

import queue
import re
import unicodedata

import numpy as np
import onnxruntime as ort
from scipy.signal import firwin, lfilter
from tokenizers import Tokenizer

from speech_guard import UnsafeSpeech
from trelis.en_spoken_normalizer import spoken

# One generated token is 2048 samples at 32 kHz, or 64 ms.
TOKEN = 2048
# Tokens of context the decoder needs on each side before a sample is final.
FIELD = 4
# Inspect 16 predictions before the first decode. The approval cue loops
# at prediction 12, so five identical tokens are visible before any PCM.
# Decode the safe prefix once instead of computing and holding smaller batches.
STEPS = (16 - 1 - FIELD, 12)
FRAME = 1920  # 80 ms at 24 kHz, the same frame Trelis emits.

# A sentence shorter than this is joined to the next one when that is already
# here: Soprano is unsteady on very short prompts.
MIN_UNIT = 30
# A clause may be spoken on its own once it is this long.
MIN_CLAUSE = 40
# Without any punctuation, cut at a space rather than wait for the whole line.
LONG = 120
# Keeps the prompt and its audio inside the model's 512 positions.
MAX_UNIT = 240

SENTENCE = re.compile(r"[.?!]+[\"')\]]*(?=\s|$)")
CLAUSE = re.compile(r"[,;:](?=\s)")
ABBREVIATIONS = {"mr", "mrs", "ms", "dr", "st", "vs", "etc", "e.g", "i.e", "approx"}


def take(text, final):
    """Split off the next piece that can be spoken now.

    Returns (piece, rest). The piece is None when the text should wait for
    more words. A final text is always used up.
    """
    text = text.strip()
    if not text:
        return None, ""
    cut = 0
    for match in SENTENCE.finditer(text):
        word = (text[: match.start()].rsplit(None, 1)[-1:] or [""])[0]
        word = word.lower().lstrip("(\"'")
        if match.group()[0] == "." and (
            word in ABBREVIATIONS or len(word) == 1 and word.isalpha()
        ):
            continue
        if cut and match.end() > MAX_UNIT:
            break
        cut = match.end()
        if cut >= MIN_UNIT:
            # A short final sentence can loop in isolation. Keep its context
            # when the complete line already fits in one short prompt. Never
            # wait for another part or retry a rejected generation.
            if final and len(text) <= LONG and len(text[cut:].strip()) <= MIN_CLAUSE:
                cut = len(text)
            break
    if not cut and not final:
        for match in CLAUSE.finditer(text):
            if match.end() >= MIN_CLAUSE:
                cut = match.end()
                break
        if not cut and len(text) > LONG:
            cut = text.rfind(" ", 0, LONG)
        if cut <= 0:
            return None, text
    if not cut:
        cut = len(text)
    if cut > MAX_UNIT:
        head = text[:MAX_UNIT]
        clause = max(head.rfind(", "), head.rfind("; "), head.rfind(": ")) + 1
        space = head.rfind(" ")
        cut = clause if clause > MIN_CLAUSE else space if space > 0 else MAX_UNIT
    return text[:cut].strip(), text[cut:].strip()


def normalize(text):
    text = (
        unicodedata.normalize("NFKD", spoken(text.replace("’", "'")).lower())
        .encode("ascii", "ignore")
        .decode()
    )
    return " ".join(re.sub(r"[^a-z ,.?!:;'-]", " ", text).split())


def check_tokens(tokens):
    """Reject a stuck token or a short repeating cycle before decoding it."""
    for period in range(1, 5):
        repeats = 5 if period == 1 else 4
        size = period * repeats
        if len(tokens) >= size and tokens[-size:] == tokens[-period:] * repeats:
            raise UnsafeSpeech("token-loop")


class To24k:
    """Resamples 32 kHz pieces to 24 kHz with no seam between pieces."""

    def __init__(self):
        self.taps = firwin(95, 0.24) * 3
        self.memory = np.zeros(94)
        self.phase = 0

    def __call__(self, samples):
        wide = np.zeros(3 * len(samples))
        wide[::3] = samples
        wide, self.memory = lfilter(self.taps, 1.0, wide, zi=self.memory)
        out = wide[self.phase :: 4]
        self.phase = (self.phase - len(wide)) % 4
        return out


class Soprano:
    def __init__(self, root, options):
        def load(name):
            return ort.InferenceSession(
                str(root / "onnx" / name), options, providers=["CPUExecutionProvider"]
            )

        self.model = load("soprano_backbone_kv.onnx")
        self.decoder = load("soprano_decoder.onnx")
        self.keys = [i.name for i in self.model.get_inputs()[3:]]
        self.tokenizer = Tokenizer.from_file(str(root / "soprano/tokenizer.json"))
        self.stop_id = self.tokenizer.token_to_id("[STOP]")

    def states(self, text, stop):
        """Yields one decoder input per generated token for a normalized text."""
        prompt = self.tokenizer.encode(
            f"[STOP][TEXT]{text}[START]", add_special_tokens=False
        )
        ids = np.array([prompt.ids], dtype=np.int64)
        cache = [np.empty((1, 1, 0, 128), dtype=np.float32)] * len(self.keys)
        offset = 0
        tokens = []
        # About one token per character is normal. Stop a runaway generation.
        for _ in range(min(500 - len(prompt.ids), 40 + 3 * len(text))):
            if stop():
                return
            end = offset + ids.shape[1]
            logits, *cache, hidden = self.model.run(
                None,
                dict(
                    zip(self.keys, cache),
                    input_ids=ids,
                    attention_mask=np.ones((1, end), dtype=np.int64),
                    position_ids=np.arange(offset, end, dtype=np.int64)[None, :],
                ),
            )
            token = int(logits[0, -1].argmax())
            if token != self.stop_id:
                tokens.append(token)
                check_tokens(tokens)
            yield hidden[0, -1].copy()
            if token == self.stop_id:
                return
            offset = end
            ids = np.array([[token]], dtype=np.int64)
        raise UnsafeSpeech("token-limit")

    def decode(self, states):
        hidden = np.stack(states, axis=1)[None]
        return self.decoder.run(None, {"hidden_states": hidden})[0].reshape(-1)

    def audio(self, text, stop):
        """Yields 32 kHz pieces of one text while its tokens are generated.

        The pieces join into the same waveform as one decode of every token:
        a sample is released once FIELD tokens follow it, and each decode
        starts FIELD tokens before the first sample still owed.
        """
        states = []
        sent = 0  # Tokens of audio already released.
        step = 0
        for state in self.states(text, stop):
            states.append(state)
            ready = len(states) - 1 - FIELD
            if ready - sent >= STEPS[min(step, len(STEPS) - 1)]:
                start = max(0, sent - FIELD)
                samples = self.decode(states[start:])
                yield samples[(sent - start) * TOKEN : (ready - start) * TOKEN]
                sent = ready
                step += 1
        if stop() or len(states) - 1 <= sent:
            return
        start = max(0, sent - FIELD)
        yield self.decode(states[start:])[(sent - start) * TOKEN :]

    def render(self, parts, stopped):
        """Yields 24 kHz PCM frames for one line.

        parts is the worker's queue for the line: {text, more} items, then
        None on cancel. A piece is spoken as soon as take() releases it, so
        audio starts before the line is complete.
        """
        text = ""
        more = True
        resample = To24k()
        held = np.zeros(0)

        def frames(samples, last=False):
            nonlocal held
            if not np.isfinite(samples).all():
                raise UnsafeSpeech("invalid")
            held = np.concatenate([held, resample(samples)])
            size = len(held) if last else len(held) - len(held) % FRAME
            pcm = (np.clip(held[:size], -1, 1) * 32767).astype("<i2")
            held = held[size:]
            for offset in range(0, len(pcm), FRAME):
                if stopped.is_set():
                    return
                block = pcm[offset : offset + FRAME]
                yield block.tobytes()

        spoke = False
        while not stopped.is_set():
            while more:
                # Wait only when there is nothing to say yet.
                try:
                    part = parts.get(block=take(text, False)[0] is None)
                except queue.Empty:
                    break
                if part is None:
                    return
                text = " ".join(filter(None, [text, part["text"].strip()]))
                more = part.get("more", False)
            piece, text = take(text, not more)
            if piece is None:
                break
            piece = normalize(piece)
            if piece:
                for samples in self.audio(piece, stopped.is_set):
                    spoke = True
                    yield from frames(samples)
        if spoke and not stopped.is_set():
            # Push the resampling filter's tail and the last partial frame out.
            yield from frames(np.zeros(64), last=True)
