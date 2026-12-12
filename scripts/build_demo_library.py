"""Process the demo Bollywood songs into ./library from audio files you already have.

Put each song's audio in sources/<slug>.mp3 (or .wav, .m4a, .flac); both sources/ and
library/ stay on this computer and are never committed.

Extra songs that stay on this computer only can be listed in sources/local_songs.json
([{"slug", "title", "artist", "group"}, ...]; "group" names their own section in the song list): they get a LOCAL marker, appear in library/songs-local.js
instead of songs.js, and their folders are added to .git/info/exclude, so git never sees them.

Usage: uv run python scripts/build_demo_library.py [slug ...]
"""
import json
import sys

from surtaal.pipeline import LIBRARY, ROOT, process

SOURCES = ROOT / "sources"


def find_audio(slug, kind=""):
    """sources/<slug>.mp3, or with kind=".karaoke" an optional karaoke version, sources/<slug>.karaoke.mp3
    (same timeline as the original, no lead vocal): it helps tell the singer from instruments."""
    for ext in (".mp3", ".m4a", ".wav", ".flac", ".ogg"):
        f = SOURCES / f"{slug}{kind}{ext}"
        if f.exists():
            return f
    return None

SONGS = [
    dict(slug="kabira", title="Kabira", artist="Tochi Raina, Rekha Bhardwaj", film="Yeh Jawaani Hai Deewani"),
    dict(slug="tum-hi-ho", title="Tum Hi Ho", artist="Arijit Singh", film="Aashiqui 2"),
    dict(slug="channa-mereya", title="Channa Mereya", artist="Arijit Singh", film="Ae Dil Hai Mushkil"),
    dict(slug="apna-bana-le", title="Apna Bana Le", artist="Arijit Singh", film="Bhediya"),
    dict(slug="hawayein-arijit-singh", title="Hawayein", artist="Arijit Singh", film="Jab Harry Met Sejal"),
    dict(slug="agar-tum-saath-ho", title="Agar Tum Saath Ho", artist="Arijit Singh, Alka Yagnik", film="Tamasha"),
    # classics
    dict(slug="lag-jaa-gale", title="Lag Jaa Gale", artist="Lata Mangeshkar", film="Woh Kaun Thi"),
    dict(slug="chura-liya-hai-tumne", title="Chura Liya Hai Tumne", artist="Asha Bhosle, Mohammed Rafi", film="Yaadon Ki Baaraat"),
    dict(slug="yeh-shaam-mastani", title="Yeh Shaam Mastani", artist="Kishore Kumar", film="Kati Patang"),
    dict(slug="mere-sapnon-ki-rani", title="Mere Sapnon Ki Rani", artist="Kishore Kumar", film="Aradhana"),
    dict(slug="pal-pal-dil-ke-paas", title="Pal Pal Dil Ke Paas", artist="Kishore Kumar", film="Blackmail"),
    dict(slug="ajeeb-dastan-hai-yeh", title="Ajeeb Dastan Hai Yeh", artist="Lata Mangeshkar", film="Dil Apna Aur Preet Parai"),
    # 90s
    dict(slug="ek-ladki-ko-dekha", title="Ek Ladki Ko Dekha", artist="Kumar Sanu", film="1942: A Love Story"),
    dict(slug="pehla-nasha", title="Pehla Nasha", artist="Udit Narayan, Sadhana Sargam", film="Jo Jeeta Wohi Sikandar"),
    dict(slug="tujhe-dekha-to", title="Tujhe Dekha To", artist="Lata Mangeshkar, Kumar Sanu", film="Dilwale Dulhania Le Jayenge"),
    dict(slug="kuch-kuch-hota-hai", title="Kuch Kuch Hota Hai", artist="Udit Narayan, Alka Yagnik", film="Kuch Kuch Hota Hai"),
    # 2000s
    dict(slug="kal-ho-naa-ho", title="Kal Ho Naa Ho", artist="Sonu Nigam", film="Kal Ho Naa Ho"),
    dict(slug="tum-se-hi", title="Tum Se Hi", artist="Mohit Chauhan", film="Jab We Met"),
    dict(slug="tujh-mein-rab-dikhta-hai", title="Tujh Mein Rab Dikhta Hai", artist="Roop Kumar Rathod", film="Rab Ne Bana Di Jodi"),
    dict(slug="kun-faya-kun", title="Kun Faya Kun", artist="A. R. Rahman, Javed Ali, Mohit Chauhan", film="Rockstar"),
    # modern
    dict(slug="raabta", title="Raabta", artist="Arijit Singh", film="Agent Vinod"),
    dict(slug="gerua", title="Gerua", artist="Arijit Singh, Antara Mitra", film="Dilwale"),
    dict(slug="ae-dil-hai-mushkil", title="Ae Dil Hai Mushkil", artist="Arijit Singh", film="Ae Dil Hai Mushkil"),
    dict(slug="shayad", title="Shayad", artist="Arijit Singh", film="Love Aaj Kal"),
    dict(slug="tera-ban-jaunga", title="Tera Ban Jaunga", artist="Akhil Sachdeva, Tulsi Kumar", film="Kabir Singh"),
    dict(slug="raataan-lambiyan", title="Raataan Lambiyan", artist="Jubin Nautiyal, Asees Kaur", film="Shershaah"),
    # female voices
    dict(slug="barso-re", title="Barso Re", artist="Shreya Ghoshal", film="Guru"),
    dict(slug="agar-tum-mil-jao", title="Agar Tum Mil Jao", artist="Shreya Ghoshal", film="Zeher"),
    dict(slug="deewani-mastani", title="Deewani Mastani", artist="Shreya Ghoshal", film="Bajirao Mastani"),
    dict(slug="yeh-ishq-hai", title="Ye Ishq Hai", artist="Shreya Ghoshal", film="Jab We Met"),
    dict(slug="ghar-more-pardesiya", title="Ghar More Pardesiya", artist="Shreya Ghoshal, Vaishali Mhade", film="Kalank"),
    dict(slug="kaun-tujhe", title="Kaun Tujhe", artist="Palak Muchhal", film="M.S. Dhoni: The Untold Story"),
    dict(slug="moh-moh-ke-dhaage-female", title="Moh Moh Ke Dhaage (Female)", artist="Monali Thakur", film="Dum Laga Ke Haisha"),
    dict(slug="piya-tose-naina-lage-re", title="Piya Tose Naina Lage Re", artist="Lata Mangeshkar", film="Guide"),
    dict(slug="chalte-chalte-pakeezah", title="Chalte Chalte", artist="Lata Mangeshkar", film="Pakeezah"),
    dict(slug="in-aankhon-ki-masti", title="In Aankhon Ki Masti", artist="Asha Bhosle", film="Umrao Jaan"),
    dict(slug="kamli", title="Kamli", artist="Sunidhi Chauhan", film="Dhoom 3"),
    dict(slug="sheila-ki-jawani", title="Sheila Ki Jawani", artist="Sunidhi Chauhan, Vishal Dadlani", film="Tees Maar Khan"),
    # English
    dict(slug="you-belong-with-me", title="You Belong With Me", artist="Taylor Swift", group="English"),
    dict(slug="breaking-free", title="Breaking Free", artist="Zac Efron", film="High School Musical", group="English"),
    dict(slug="rewrite-the-stars", title="Rewrite the Stars", artist="Zac Efron", film="The Greatest Showman", group="English"),
    dict(slug="this-is-me", title="This Is Me", artist="Demi Lovato", film="The Greatest Showman", group="English"),
    dict(slug="love-is-an-open-door", title="Love Is an Open Door", artist="Kristen Bell", film="Frozen", group="English"),
    dict(slug="brand-new-chanels", title="Brand New Chanels", artist="Slayyyter", group="English"),
    dict(slug="all-i-want-for-christmas-is-you", title="All I Want for Christmas Is You", artist="Mariah Carey", group="English"),
    # Hindi classics
    dict(slug="tu-shayar-hai-main-teri-shayari", title="Tu Shayar Hai Main Teri Shayari", artist="Alka Yagnik", film="Saajan"),
    dict(slug="rahe-na-rahe-hum", title="Rahe Na Rahe Hum", artist="Lata Mangeshkar", film="Mamta"),
    dict(slug="yeh-dil-tum-bin-kahin-lagta-nahin", title="Yeh Dil Tum Bin Kahin Lagta Nahin", artist="Lata Mangeshkar", film="Izzat"),
    dict(slug="mere-naseeb-mein-tu-hai-ki-nahin", title="Mere Naseeb Mein Tu Hai Ki Nahin", artist="Lata Mangeshkar"),
    dict(slug="raat-kali-ek-khwab-mein-aayi", title="Raat Kali Ek Khwab Mein Aayi", artist="Kishore Kumar", film="Buddha Mil Gaya"),
    dict(slug="rimjhim-gire-sawan", title="Rimjhim Gire Sawan", artist="Kishore Kumar", film="Manzil"),
    dict(slug="naam-gum-jayega", title="Naam Gum Jayega", artist="Lata Mangeshkar", film="Kinara"),
    dict(slug="hume-tumse-pyar-kitna", title="Hume Tumse Pyar Kitna", artist="Kishore Kumar", film="Kudrat"),
    dict(slug="sayonara-sayonara", title="Sayonara Sayonara", artist="Lata Mangeshkar", film="Love in Tokyo"),
    dict(slug="lute-koi-man-ka-nagar", title="Lute Koi Man Ka Nagar", artist="Lata Mangeshkar", film="Abhimaan"),
    dict(slug="mere-mehboob-qayamat-hogi", title="Mere Mehboob Qayamat Hogi", artist="Kishore Kumar", film="Mr. X in Bombay"),
    dict(slug="jaise-radha-ne-mala-japi", title="Jaise Radha Ne Mala Japi", artist="Lata Mangeshkar", film="Tere Mere Sapne"),
    dict(slug="ye-kahan-aa-gaye-hum", title="Ye Kahan Aa Gaye Hum", artist="Lata Mangeshkar, Amitabh Bachchan", film="Silsila"),
    dict(slug="khaike-paan-banaraswala", title="Khaike Paan Banaraswala", artist="Kishore Kumar", film="Don"),
    dict(slug="kabhi-kabhi-mere-dil-mein", title="Kabhi Kabhi Mere Dil Mein", artist="Mukesh", film="Kabhi Kabhie"),
    dict(slug="mera-joota-hai-japani", title="Mera Joota Hai Japani", artist="Mukesh", film="Shree 420"),
    dict(slug="mere-mehboob-tujhe-meri-mohabbat-ki-kasam", title="Mere Mehboob Tujhe Meri Mohabbat Ki Kasam", artist="Mohammed Rafi", film="Mere Mehboob"),
    dict(slug="o-paalanhaare", title="O Paalanhaare", artist="Lata Mangeshkar, Udit Narayan", film="Lagaan"),
    dict(slug="pal-pal-har-pal", title="Pal Pal Har Pal", artist="Sonu Nigam, Shreya Ghoshal", film="Lage Raho Munna Bhai"),
    dict(slug="meri-maa-ke-barabar-koi-nahi", title="Meri Maa Ke Barabar Koi Nahi", artist="Jubin Nautiyal"),
]

LOCAL_LIST = SOURCES / "local_songs.json"
LOCAL = json.loads(LOCAL_LIST.read_text()) if LOCAL_LIST.exists() else []


def keep_local(slug, group=""):
    """Mark a song as this-computer-only and hide its folder (and the local list) from git.
    The marker holds the song's group (its section in the song list), if it has one."""
    (LIBRARY / slug).mkdir(parents=True, exist_ok=True)
    (LIBRARY / slug / "LOCAL").write_text(group)
    ex = ROOT / ".git" / "info" / "exclude"
    if ex.parent.exists():
        lines = ex.read_text().splitlines() if ex.exists() else []
        add = [x for x in ("library/songs-local.js", f"library/{slug}/") if x not in lines]
        if add:
            ex.write_text("\n".join(lines + add) + "\n")


if __name__ == "__main__":
    want = set(sys.argv[1:])
    for s in SONGS + [dict(x, local=True) for x in LOCAL]:
        s = dict(s); local = s.pop("local", False); group = s.pop("group", "")
        if want and s["slug"] not in want:
            continue
        if not want and (LIBRARY / s["slug"] / "song.json").exists():
            print("skip (exists)", s["slug"]); continue
        audio = find_audio(s["slug"])
        if audio is None:
            print("skip (no audio in sources/)", s["slug"]); continue
        if local:
            keep_local(s["slug"], group)
        try:
            kar = find_audio(s["slug"], ".karaoke")
            process(audio_file=str(audio), karaoke_file=str(kar) if kar else None, **s)
        except Exception as e:
            print("FAILED", s["slug"], e)
            continue
        if group and not local:   # its own section in the song list (and the language its words are heard in)
            f = LIBRARY / s["slug"] / "song.json"
            m = json.loads(f.read_text()); m["group"] = group; f.write_text(json.dumps(m, ensure_ascii=False))
        try:
            from surtaal.artwork import fetch as fetch_art
            fetch_art(s["slug"])
        except Exception as e:
            print("ARTWORK skipped", s["slug"], e)
        # check the lyric timing against the audio straight away
        try:
            from surtaal.audit import audit_song, summary_line
            print("AUDIT", summary_line(audit_song(s["slug"])), flush=True)
            # the audit leaves a transcript in the song's language: redo the lyrics with it once
            # (it corrects offsets beyond the usual search and lines the word aligner misplaced)
            from surtaal.pipeline import transcript_words, reanalyse
            if transcript_words(s["slug"]):
                f = LIBRARY / s["slug"] / "song.json"
                src = json.loads(f.read_text()).get("lyrics_source")
                reanalyse(s["slug"])
                m = json.loads(f.read_text())
                if src and m.get("lyrics_source") != src:
                    m["lyrics_source"] = src; f.write_text(json.dumps(m, ensure_ascii=False))
                print("AUDIT (with transcript)", summary_line(audit_song(s["slug"])), flush=True)
        except Exception as e:
            print("AUDIT skipped", s["slug"], e)
