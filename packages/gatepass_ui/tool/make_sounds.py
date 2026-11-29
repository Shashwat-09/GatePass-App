"""Makes the GatePass feedback sounds (assets/sounds/*.wav).

    python packages/gatepass_ui/tool/make_sounds.py

Pure Python, no dependencies, same output every run. 44.1 kHz, mono, 16-bit.
Every sound starts within a millisecond (no leading silence: that is heard as
lag after a tap), fades to exact zero (no click at the end) and has no DC
offset. Loudness is set here once; the app plays them at full volume except
the tap, which Delight turns down.

The sounds are short and soft on purpose: they sit under whatever the phone is
already playing and are heard hundreds of times a day.
"""
import math
import os
import random
import struct
import wave

SR = 44100
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'assets', 'sounds')


def silence(sec):
    return [0.0] * int(SR * sec)


def mix(dst, src, at_sec=0.0, gain=1.0):
    """Adds [src] into [dst] starting at [at_sec], growing dst if needed."""
    start = int(SR * at_sec)
    if len(dst) < start + len(src):
        dst.extend([0.0] * (start + len(src) - len(dst)))
    for i, v in enumerate(src):
        dst[start + i] += v * gain
    return dst


def note(freq, sec, partials, decay, attack=0.003, bend=0.0):
    """A struck tone: sine partials [(ratio, level, decay_scale)], exponential decay.

    Higher partials die sooner (decay_scale < 1), which is what makes a struck
    bar or bell sound struck rather than like a beep. [bend] glides the pitch
    by that fraction over the note (a tiny upward bend reads as "lighter").
    """
    n = int(SR * sec)
    out = [0.0] * n
    phases = [0.0] * len(partials)
    for i in range(n):
        t = i / SR
        a = min(1.0, t / attack)
        a = a * a * (3 - 2 * a)  # smooth attack: no click
        f = freq * (1.0 + bend * (t / sec))
        v = 0.0
        for k, (ratio, level, dscale) in enumerate(partials):
            phases[k] += 2 * math.pi * f * ratio / SR
            v += level * math.exp(-t / (decay * dscale)) * math.sin(phases[k])
        out[i] = a * v
    return out


def sweep(f0, f1, sec, level=1.0):
    """A sine gliding from f0 to f1 under a raised-cosine envelope (a soft "whoo")."""
    n = int(SR * sec)
    out = [0.0] * n
    ph = 0.0
    for i in range(n):
        x = i / n
        f = f0 * (f1 / f0) ** x  # exponential glide sounds even to the ear
        ph += 2 * math.pi * f / SR
        env = math.sin(math.pi * x) ** 2
        out[i] = level * env * math.sin(ph)
    return out


def air(sec, level, lo, hi, seed, rise=True):
    """Band-limited noise ("air") that brightens as it goes: the body of a whoosh."""
    rnd = random.Random(seed)
    n = int(SR * sec)
    out = [0.0] * n
    lp = hp = 0.0
    for i in range(n):
        x = i / n
        cut = lo + (hi - lo) * (x if rise else 1 - x)
        k = 1 - math.exp(-2 * math.pi * cut / SR)
        w = rnd.uniform(-1, 1)
        lp += k * (w - lp)          # low-pass at the moving cutoff
        hp += 0.02 * (lp - hp)      # remove rumble below ~140 Hz
        env = math.sin(math.pi * x) ** 2
        out[i] = level * env * (lp - hp)
    return out


def finish(samples, peak, tail=0.006):
    """Removes DC, fades the last few ms to exact zero and scales to [peak]."""
    n = len(samples)
    dc = sum(samples) / n
    s = [v - dc for v in samples]
    t = int(SR * tail)
    for i in range(t):
        s[n - 1 - i] *= i / t
    s[0] = 0.0
    top = max(abs(v) for v in s) or 1.0
    return [v * peak / top for v in s]


def save(name, samples):
    os.makedirs(OUT, exist_ok=True)
    with wave.open(os.path.join(OUT, name + '.wav'), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(b''.join(struct.pack('<h', int(round(max(-1.0, min(1.0, v)) * 32767))) for v in samples))
    print('%-8s %4d ms' % (name, round(len(samples) / SR * 1000)))


# A struck bar (marimba-like): warm, short, no ringing metal.
BAR = [(1.0, 1.0, 1.0), (2.0, 0.28, 0.55), (3.98, 0.10, 0.30)]
# A small bell: the inharmonic upper partials give the sparkle of a chime.
BELL = [(1.0, 1.0, 1.0), (2.0, 0.42, 0.70), (3.01, 0.16, 0.45), (4.17, 0.08, 0.30), (5.43, 0.04, 0.22)]
# A soft low tone with odd partials only (hollow, like a muted wood block).
THUD = [(1.0, 1.0, 1.0), (3.0, 0.16, 0.50), (5.0, 0.05, 0.35)]


def tap():
    """Taps, steppers, tabs: a tiny dry tick. Felt more than heard."""
    s = note(1650, 0.030, [(1.0, 1.0, 1.0), (2.4, 0.22, 0.5)], decay=0.0065, attack=0.0008, bend=-0.18)
    mix(s, air(0.004, 0.25, 6000, 9000, seed=1))
    return finish(s, 0.50, tail=0.004)


def success():
    """Paid, confirmed, admitted: two rising bell notes a fifth apart (C6 to G6)."""
    s = note(1046.5, 0.34, BELL, decay=0.085)
    mix(s, note(1568.0, 0.48, BELL, decay=0.150), at_sec=0.085, gain=0.92)
    return finish(s, 0.70)


def send():
    """Tickets sent: a quick upward whoosh that lands on a soft high note."""
    s = sweep(520, 1500, 0.17, level=0.55)
    mix(s, air(0.17, 1.6, 900, 5200, seed=7))
    mix(s, note(1760.0, 0.24, BAR, decay=0.070), at_sec=0.135, gain=0.85)
    return finish(s, 0.62)


def error():
    """Declined, wrong code, could not save: two muted notes stepping down (A4 to E4)."""
    s = note(440.0, 0.13, THUD, decay=0.050, attack=0.004)
    mix(s, note(329.6, 0.20, THUD, decay=0.075, attack=0.004), at_sec=0.115, gain=1.0)
    return finish(s, 0.66)


# Gate scanner sounds. Louder and brighter than the rest: phone speakers carry
# little below about 500 Hz and a venue is noisy, so these sit between 600 Hz
# and 1.4 kHz. Each has its own rhythm (up-up, knock-knock-knock, low-low) so
# staff can tell the result without looking.
BEEP = [(1.0, 1.0, 1.0), (2.0, 0.50, 0.80), (3.0, 0.22, 0.60)]
BUZZ = [(1.0, 1.0, 1.0), (2.0, 0.60, 0.95), (3.0, 0.45, 0.90), (4.0, 0.30, 0.85), (5.0, 0.20, 0.80)]


def admit():
    """ADMIT: two quick bright notes going up (B5 to E6)."""
    s = note(987.8, 0.10, BEEP, decay=0.060, attack=0.002)
    mix(s, note(1318.5, 0.26, BEEP, decay=0.090, attack=0.002), at_sec=0.085, gain=1.0)
    return finish(s, 0.90)


def caution():
    """ALREADY USED: three even knocks on one note (F#5)."""
    s = note(740.0, 0.07, BEEP, decay=0.028, attack=0.002)
    mix(s, note(740.0, 0.07, BEEP, decay=0.028, attack=0.002), at_sec=0.110)
    mix(s, note(740.0, 0.12, BEEP, decay=0.040, attack=0.002), at_sec=0.220)
    return finish(s, 0.90)


def deny():
    """INVALID: two flat, rough low notes (a buzzer, not a chime)."""
    s = note(620.0, 0.15, BUZZ, decay=0.120, attack=0.003)
    mix(s, note(520.0, 0.24, BUZZ, decay=0.150, attack=0.003), at_sec=0.170)
    return finish(s, 0.90)


if __name__ == '__main__':
    save('tap', tap())
    save('success', success())
    save('send', send())
    save('error', error())
    save('admit', admit())
    save('caution', caution())
    save('deny', deny())
