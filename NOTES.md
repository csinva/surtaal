# Surtaal

Surtaal (सुरताल, "melody and rhythm") is a karaoke app and vocal coach that runs in the browser. Pick a song, sing along to a karaoke track with synced lyrics, watch your pitch on a scrolling sargam lane, get scored live, and get specific coaching feedback at the end.

## Quick start

```bash
uv sync
uv run python -m scripts.build_demo_library   # processes the audio in sources/ (about 90 s per song on Apple silicon)
uv run surtaal                                 # then open http://localhost:8765
uv run surtaal --lan                           # or: https for phones on the same Wi-Fi (see below)
```

**No server needed:** double-click `Surtaal.html` at the top of the folder. The site is fully
static: `uv run surtaal` or any static file server at the top of the folder works, as long as the
key file `audio-key.js` is in that same folder (see "Audio is encrypted" below); `--lan` is how
phones get in. Opened straight from disk the page and song list load, but the audio does not
(it is fetched as binary files, which a page from disk may not do).

The page loads everything through `<script>` tags, since pages opened from disk may not use
ES modules or `fetch`: the game's modules are bundled into `web/js/surtaal.js`
(`uv run python -m scripts.bundle_web` after changing anything in `web/js`), and each data
file is a script calling `surtaalData(name, value)`. The audio is the exception (see below).

Requirements: [uv](https://docs.astral.sh/uv/), and `ffmpeg`. Works on Chrome, Edge, Safari and Firefox, and on iPhone and iPad. Headphones give the best results, but speakers work too (see below).

## Playing on an iPhone or iPad

Surtaal runs in Safari and Chrome on iOS. The phone has to reach this computer over Wi-Fi, and
iOS only shares the microphone with pages served over https, so start the server like this:

```bash
uv run surtaal --lan        # https on every network interface, port 8765
```

It prints an address such as `https://192.168.x.y:8765` and a QR code. Then, on the phone
(same Wi-Fi as the computer):

1. Point the camera at the QR code, or type the address into Safari (include the `https://`).
2. Safari says "This Connection Is Not Private". That is expected: the certificate was made on
   your own computer (it is kept in `.certs/`, never committed). Tap **Show Details**, then
   **visit this website**, then **Visit Website**. In Chrome, tap **Advanced**, then **Proceed**.
3. Allow the microphone when asked (Surtaal asks as soon as the song list opens), then tap a song and **Sing this song**.

Tips: wired headphones or the phone speaker work best. Bluetooth headphones (AirPods) add a
delay (the results screen notices a steady delay and offers to correct for it), and
they switch to call-quality sound while the microphone is on. If the page does not load at
all, check that the Mac firewall allows incoming connections for Python.

Prefer no certificate warning? Anything that gives the server a trusted https address works with
the plain `uv run surtaal`:

```bash
tailscale serve --bg 8765                 # https://<machine>.<tailnet>.ts.net, for your own devices
cloudflared tunnel --url http://localhost:8765   # or ngrok http 8765: a temporary public address
```

`--lan` lets every device on the network use the app, so use it on networks you trust. The default (`uv run surtaal`) stays on localhost only.

On phones the song is decoded in a lighter form (music at 32 kHz, voice at 24 kHz mono), which
uses about 40% less memory. Add `?lite=0` or `?lite=1` to the address to force it either way.

## What it does

- **Real karaoke tracks.** Each song is split into an instrumental and an isolated vocal stem with [Demucs](https://github.com/facebookresearch/demucs) (htdemucs, GPU/MPS accelerated). The instrumental is what you sing over; the vocal stem can be blended back in softly as a guide.
- **Target melody.** pYIN pitch tracking on the vocal stem gives a continuous melody contour, segmented into notes, plus an estimate of the song's tonic (Sa).
- **Synced lyrics in English script.** Time-synced lyrics come from LRCLIB (romanized versions preferred, Devanagari transliterated automatically), then are auto-aligned to the singer's actual vocal activity, with word-level timing.
- **Live scoring in the browser.** The mic is analysed every frame with the McLeod pitch method. Scoring is octave-free (sing in any octave). There is one level for everyone (the Medium pitch window), so a Score means the same thing for every player.
- **Game layer.** A running "Overall score" (the share of the melody so far sung in tune, the same number the results screen ends on), per-line verdicts, star power from golden lines (Space to trigger), and a crowd meter. Each song's best Score is shown on its card.
- **Teaching layer.** Practice mode loops one line with the guide singer turned up. The results screen gives Pitch / Timing / Steadiness / Breath scores, accuracy per sargam note, the lines to practise and why, a voice-vs-melody replay for every line, and coach's notes with concrete exercises.
- **Music dips while you sing.** The instrumental drops about 4.5 dB while your voice is heard and comes back after a short pause.
- **Works without headphones.** Surtaal knows exactly what it is playing, learns how much of it leaks into the mic in each frequency band (during the count-in, and instrumental gaps), subtracts that expected music from the mic, and reads your pitch from what is left. On headphones the leak estimate stays near zero, and the noise floor keeps adapting to the room.
- **Change the key.** The song details have a Key control (up to 6 semitones either way, remembered per song). The backing track and guide vocals are pitch-shifted in the browser when the song loads (`web/js/pitchshift.js`: a WSOLA time stretch, then a resample), and the melody, Sa and drone move with them, so the scoring follows the new key.
- **Demo mode** runs the scorer on the original vocal stem, so you can watch how the original singer moves through the melody (and verify the scoring).

## Layout

```
surtaal/pipeline.py   separation, pitch, lyrics alignment -> library/<slug>/
surtaal/server.py     a static file server (plus https for phones with --lan)
surtaal/catalog.py    writes library/songs.js and each song.js, the data the game reads
surtaal/vault.py      audio encryption (the browser side is web/js/vault.js)
surtaal/translit.py   Devanagari -> Roman transliteration
web/                  the game (vanilla JS modules, canvas, Web Audio), bundled into web/js/surtaal.js
Surtaal.html          double-click to play (opens web/index.html)
scripts/build_demo_library.py   the demo song list
```

`sources/` (the original audio files, one per song as `sources/<slug>.mp3`) stays on this computer. `library/` (the processed songs) is in the repo, with its audio only in encrypted form; the key never is.

## Audio is encrypted

Each song's two tracks are stored encrypted as `library/<slug>/data-1.bin` (instrumental) and
`data-2.bin` (vocals), raw bytes, no bigger than the MP3s; without the key they are noise. (The
older form, base64 inside a script `data-N.js`, was a third larger; it is still read, and
`uv run python -m surtaal.vault` converts it losslessly.) The key is the
file `audio-key.js` at the top of the folder. It is in `.gitignore`, so it never goes to GitHub: copy it by hand to each
computer that plays the songs (AirDrop or a password manager, not plain email). If it is
there, everything works with no prompt; if not, the game says the key is missing. The
browser decrypts each track in memory (`web/js/vault.js`); analysis tools use a temporary
decrypted copy that is deleted straight after (`surtaal/vault.py`).

Whoever can open the site can also fetch `audio-key.js` from it, so serve it only on your own
computer or a network you trust (the same caution as `--lan`).

```
uv run python -m surtaal.vault                 # encrypt any plain MP3s left in the library
uv run python -m surtaal.vault --show-key      # print the key, to keep a copy somewhere safe
uv run python -m surtaal.vault --set-key HEX   # write audio-key.js on another computer
```

Without the key the audio cannot be recovered.

## Karaoke versions help tell the singer from instruments

If a song has a karaoke version on the same timeline (a re-recording is fine), put it next to the
original as `sources/<slug>.karaoke.mp3`. The build separates it too: whatever Demucs calls "vocals"
in the karaoke version is an instrument it mistook for a voice (guitar solos, synth leads), so the
singer is where the original's vocals are clearly louder than the karaoke's. That evidence is saved
as `library/<slug>/karaoke.json` and the voice check uses it for wordless melody (filler lines and
stray notes), which must be at least 3 dB louder in the original. Lyric lines are not affected. If
the two versions do not line up (onset agreement under 0.35) the karaoke file is ignored.

## Songs kept on this computer only

List extra songs in `sources/local_songs.json` (`[{"slug": ..., "title": ..., "artist": ..., "group": ...}]`, where "group" gives them their own section at the bottom of the song list),
put each one's audio in `sources/<slug>.mp3`, and run `uv run python scripts/build_demo_library.py`.
Each gets a `LOCAL` marker in its folder, is listed in `library/songs-local.js` instead of
`library/songs.js`, and is added to `.git/info/exclude`, so git never sees it. The app shows
these songs when it is served from this computer, and simply lacks them anywhere else.

## English translations (optional, off by default)

The song list has a checkbox, "Show English translation" (at the very bottom, under the last song), which is off
unless ticked (and then remembered). It shows a small italic row of English under the lyrics,
scrolling with them. Translations live in `library/<slug>/translation.json`, written by AI, so a few lines are loose:

- `"lines": {"<lyric line>": "<English>"}`: a free translation of each line.
- `"words": {"<lyric line>": ["<English>", ...]}`: a word-by-word gloss, one entry per sung word of
  the line (the line's `words` in `song.json`), in the Hindi order. `""` means the word is covered by
  the entry before it (two or three Hindi words sharing one English phrase, for postpositions and
  phrases that cannot be split). Joined, the entries read as a sentence, for example
  `"Tere haath kabhi na aani"` → `["Into your", "hands", "never", "", "will I come"]`.

When a line has a word gloss, each English phrase sits under the Hindi word it translates and
lights up in sea green while that word is sung, so the English moves with the singing. A line
without one shows its free translation instead. After adding or editing either, build the file
the game loads (and commit both); `--strict` fails if a gloss does not fit its line:

```
uv run python -m scripts.build_translations      # writes library/<slug>/translation.js, reports gaps
```

A song without a translation simply shows no English, even with the box ticked.

## Only the singer is scored

Source separation is not perfect: a flute, violin or synth can leak into the vocal stem and look
like singing to the pitch tracker. After each song is analysed, `surtaal/voice.py` checks every
stretch of melody that is not part of a lyric line (wordless "aa aa" lines and stray notes) with a
small pretrained audio classifier ([AST](https://huggingface.co/MIT/ast-finetuned-audioset-10-10-0.4593),
trained on AudioSet), in pieces of up to 8 s. Lyric lines are classified too, but there the lyrics and
their word timing (aligned to the singer) are stronger evidence than the classifier, which can
miss a voice under dense music: a note inside a lyric line is removed only when its piece is not
a voice and the note falls between words. A piece is kept only if the classifier hears singing,
humming, chanting or speech, and not clearly an instrument; everything else is removed from the
lines, the notes and the drawn melody. Wordless melody (the "aa aa" lines and stray notes) must
also pass two stricter tests, because a leaked instrument is exactly what ends up there: it must
not sound more like an instrument than a voice, and it must be within 8 dB of how loud the singer
is in the rest of the song. A filler line with less than 1.2 s of voice left is removed. If the
classifier is unavailable, a signal check stands in (leaked instruments are quieter than the
singer and stronger in the instrumental stem).

```
uv run python -m surtaal.voice              # re-check every song in the library
```

Lyrics supplied by hand (for a song whose online lyric file is wrong, late, or partly in a script
we cannot transliterate) are saved as `library/<slug>/lyrics.lrc` and reused when the song is
analysed again.

## Checking lyric timing automatically

`surtaal/audit.py` checks every song's lyric and melody timing against the vocal audio,
with no human in the loop. It runs automatically after each song is built,
and you can run it any time:

```
uv sync --extra audit                                  # optional: small speech model for the word check (Apple silicon)
uv run python -m surtaal.audit                         # every song, PASS / WARN / FAIL each
uv run python -m surtaal.audit --report reports/alignment_audit.md
```

Checks: data integrity (including any character that is not an English letter); line
starts vs the moment the voice comes in; words inside a line after a short pause vs the
voice coming back; words shown over silence; singing with no lyrics; lyric vs note start;
and, with the extra installed, word times vs an independent speech recogniser (overruled
where a line starts exactly where the voice comes in). Exit code 1 if any song fails.

The song list is grouped by how closely each song's lyrics follow the singer, from the
audit (`song_tier` in `surtaal/audit.py`), shown as "High-quality checks" (nearly every line
placed word by word, line starts on the voice, the speech model agrees, nothing hidden),
"Medium-quality checks", and "Low-quality checks" (the audit fails, several lines are
hidden, or most lines could only be timed roughly). Re-running the audit moves songs between groups.

### Fixing a song's lyrics by hand

When the automatic timing goes wrong (a recording with a different arrangement from the
synced lyrics, or a chorus repeated a different number of times), write
`library/<slug>/lyrics.lrc` with each line at the time it is heard (the speech model's words
in `asr.json` are a good guide) and put a `[re:heard-times]` line at the top. For such a
file the pipeline skips the offset search and the word aligner (which can move a repeated
line onto the wrong repeat); each line starts on the nearest sung note within half a second.
Then `uv run python -c "from surtaal.pipeline import reanalyse; reanalyse('<slug>')"`,
and `surtaal.catalog`.

A recording that opens with someone talking (an advert, an announcement) gets
`"speech_until": <seconds>` in its `song.json`: nothing before it is treated as melody, so
no "aa aa" line or note appears over the talking.

Tests for the lyric clean-up and timing passes:

```
uv run python tests/test_pipeline.py
```

The live pitch detector (FFT autocorrelation) is checked against the direct method it replaced, with timings:

```
deno run --allow-read tests/test_pitch.js
```

