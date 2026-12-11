"""Checks for the lyric clean-up and timing passes. Run: uv run python tests/test_pipeline.py"""
import numpy as np

from surtaal import align
from surtaal.pipeline import tidy_text, trim_held_words


def test_tidy_text():
    assert tidy_text("Silly..Silly...Silly...Boys") == "Silly... Silly... Silly... Boys"
    assert tidy_text("(Oh Oh)(You are so silly!)") == "(Oh Oh) (You are so silly!)"
    assert tidy_text("Mujhe follow-follow kartе hai") == "Mujhe follow-follow karte hai"  # Cyrillic e
    assert tidy_text("♪") == "" and tidy_text("...") == ""  # no letters: a break
    assert tidy_text("Tere liye har roz hain jeete;") == "Tere liye har roz hain jeete"
    assert tidy_text("What's my name?,What's") == "What's my name?, What's"
    assert tidy_text("Kya kahoon? Main kya karoon?") == "Kya kahoon? Main kya karoon?"  # untouched


HOP = 0.01


def _voiced(spans):
    v = np.zeros(int(30 / HOP), bool)
    for a, b in spans:
        v[int(a / HOP):int(b / HOP)] = True
    return v


def test_trim_held_word_over_silence():
    ln = {"t0": 1.0, "t1": 20.0, "text": "a b", "words": [{"w": "a", "t0": 1.0, "t1": 2.0}, {"w": "b", "t0": 2.0, "t1": 20.0}]}
    assert trim_held_words([ln], _voiced([(1.0, 4.0)]), HOP) == 1
    assert abs(ln["words"][-1]["t1"] - 4.15) < 0.03 and ln["t1"] == ln["words"][-1]["t1"]


def test_long_sung_note_is_kept():
    ln = {"t0": 1.0, "t1": 9.0, "text": "a b", "words": [{"w": "a", "t0": 1.0, "t1": 2.0}, {"w": "b", "t0": 2.0, "t1": 9.0}]}
    assert trim_held_words([ln], _voiced([(1.0, 9.0)]), HOP) == 0 and ln["words"][-1]["t1"] == 9.0


def test_stranded_first_word_moves_to_the_singing():
    ln = {"t0": 2.0, "t1": 22.0, "text": "a b c", "words": [{"w": "a", "t0": 2.0, "t1": 20.0},
          {"w": "b", "t0": 20.0, "t1": 21.0}, {"w": "c", "t0": 21.0, "t1": 22.0}]}
    trim_held_words([ln], _voiced([(2.0, 2.5), (19.0, 19.5), (19.6, 22.0)]), HOP)  # a 0.1 s break
    assert 18.9 <= ln["words"][0]["t0"] <= 19.1 and ln["t0"] == ln["words"][0]["t0"]


def test_windowed_alignment_matches_full_search():
    # like a real acoustic model: mostly "blank", letters where they are sung
    rng = np.random.default_rng(0)
    labels = ["-", "a", "b", "c", "d", "e"]
    x = rng.normal(-5, 0.5, size=(3000, len(labels))).astype(np.float32)
    x[:, 0] = 0
    x[1000:1010, 1] = 3; x[1015:1025, 2] = 3; x[1030:1040, 3] = 3  # "abc" from 20 s
    x[1060:1070, 4] = 3; x[1080:1090, 5] = 3                       # "de" from 21.2 s
    logp = x - np.log(np.exp(x).sum(1, keepdims=True))
    lines = [("abc de", 18.0, 24.0)]
    a = align.align_lyrics(logp, labels, lines)
    b = align._align_lyrics(logp, labels, lines)
    for wa, wb in zip(a[0], b[0]):
        assert wa[0] == wb[0] and abs(wa[1] - wb[1]) < 1e-6 and abs(wa[2] - wb[2]) < 1e-6
    assert 19.95 < a[0][0][1] < 20.1 and 21.15 < a[0][1][1] < 21.3


def test_word_gloss_must_fit_its_line():
    from scripts.build_translations import check_words, is_english
    words = ["Tere", "haath", "kabhi", "na", "aani"]
    assert check_words(words, ["Into your", "hands", "never", "", "will I come"]) == []
    assert check_words(words, ["Into your", "hands", "never", "will I come"])        # one entry short
    assert check_words(words, ["", "hands", "never", "", "will I come"])            # nothing to cover
    assert check_words(words, "Into your hands never will I come")                  # not a list
    assert is_english("My name is Sheila", "My name is Sheila!") and not is_english("Sheila's youth", "Sheila ki jawani")


if __name__ == "__main__":
    for name, f in list(globals().items()):
        if name.startswith("test_"):
            f()
            print("ok", name)
