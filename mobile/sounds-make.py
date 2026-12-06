# Growpefy notification sounds, synthesized (no samples): 3 for new orders, 3 for deliveries, 3 for alerts.
import numpy as np, wave, os, subprocess, sys

SR = 44100
rng = np.random.default_rng(7)
OUT = sys.argv[1] if len(sys.argv) > 1 else "out"
os.makedirs(OUT, exist_ok=True)

def t(d): return np.arange(int(SR * d)) / SR

def env(n, a=0.004, d=0.6, curve=6.0):
    x = np.arange(n) / SR
    e = np.minimum(1, x / a) * np.exp(-x * curve / max(d, 1e-3))
    return e

def bell(f, d=1.2, amp=1.0, partials=((1, 1), (2.76, .45), (5.4, .25), (8.93, .12)), bright=1.0):
    x = t(d); s = np.zeros_like(x)
    for r, a in partials:
        s += a * np.sin(2 * np.pi * f * r * x) * np.exp(-x * (3 + r * 1.2 * bright) / d)
    return amp * s * np.minimum(1, x / 0.003)

def mix(total, parts):
    out = np.zeros(int(SR * total))
    for start, sig in parts:
        i = int(SR * start); j = min(len(out), i + len(sig))
        out[i:j] += sig[: j - i]
    return out

def reverb(x, wet=0.25, size=0.06):
    out = x.copy()
    for k, g in enumerate([0.6, 0.45, 0.33, 0.25, 0.18, 0.12], 1):
        dly = int(SR * size * k * (1 + 0.13 * k))
        out[dly:] += wet * g * x[:-dly]
    return out

def finish(x, name, peak=0.92):
    x = reverb(x)
    fade = int(SR * 0.04); x[-fade:] *= np.linspace(1, 0, fade)
    x = x / (np.max(np.abs(x)) + 1e-9) * peak
    pcm = (x * 32767).astype(np.int16)
    path = f"{OUT}/{name}.wav"
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR); w.writeframes(pcm.tobytes())
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", path, "-c:a", "libvorbis", "-q:a", "5", f"{OUT}/{name}.ogg"], check=True)
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", path, "-c:a", "libmp3lame", "-b:a", "128k", f"{OUT}/{name}.mp3"], check=True)
    os.remove(path)

# ---------- coin clink (inharmonic metal, very short) ----------
def coin(f0, d=0.45, amp=1.0):
    ratios = (1, 1.53, 2.18, 2.9, 3.71)
    x = t(d); s = np.zeros_like(x)
    for i, r in enumerate(ratios):
        s += (0.9 ** i) * np.sin(2 * np.pi * f0 * r * x + rng.uniform(0, 6.28)) * np.exp(-x * (9 + 6 * i))
    click = rng.normal(0, 1, len(x)) * np.exp(-x * 900) * 0.5
    return amp * (s + click)

# ================= NEW ORDER =================
# 1. "Chime": bright three-note rising bell (pleasant, clearly "something new")
o1 = mix(1.6, [(0.00, bell(1046.5, 1.1, .8)), (0.11, bell(1318.5, 1.1, .8)), (0.22, bell(1568.0, 1.4, 1.0)), (0.22, bell(2093.0, 1.2, .35))])
finish(o1, "order_chime")
# 2. "Pop": two bubbly marimba notes, up a fifth
def marimba(f, d=0.5, amp=1):
    x = t(d); return amp * (np.sin(2*np.pi*f*x) + .3*np.sin(2*np.pi*f*4*x)*np.exp(-x*40)) * np.exp(-x*9) * np.minimum(1, x/0.002)
o2 = mix(0.9, [(0.0, marimba(880, .5)), (0.12, marimba(1318.5, .6)), (0.24, marimba(1760, .6, .7))])
finish(o2, "order_pop")
# 3. "Bell": one rich hotel-desk bell, ding-ding
o3 = mix(1.8, [(0.0, bell(1760, 1.3, 1, bright=.6)), (0.32, bell(1760, 1.5, .9, bright=.6))])
finish(o3, "order_bell")

# ================= DELIVERED =================
# 1. "Coins": a handful of coins dropping into a pile, then one bright ring
parts = []; tm = 0.0
for i in range(14):
    tm += rng.uniform(0.025, 0.075) * (1 + i * 0.06)
    parts.append((tm, coin(rng.uniform(2600, 4200), 0.45, rng.uniform(.45, 1.0))))
parts.append((tm + 0.08, bell(2637, 1.0, .9, partials=((1, 1), (2.4, .5), (4.1, .3)))))
finish(mix(tm + 1.2, parts), "delivered_coins")
# 2. "Ka-ching": cash-register drawer clunk + bright double bell
def clunk(d=0.12):
    x = t(d); return (rng.normal(0, 1, len(x)) * np.exp(-x * 60) * .8 + np.sin(2*np.pi*140*x) * np.exp(-x*30))
d2 = mix(1.6, [(0.0, clunk()), (0.05, coin(3200, .3, .6)), (0.09, coin(3900, .3, .5)), (0.16, bell(2349, 1.3, 1, partials=((1,1),(2.0,.5),(3.0,.3),(4.2,.15)))), (0.16, bell(3136, 1.2, .6, partials=((1,1),(2.0,.4))))])
finish(d2, "delivered_kaching")
# 3. "Celebrate": quick rising fanfare arpeggio + sparkle
notes = [523.25, 659.25, 783.99, 1046.5, 1318.5]
parts = [(i * 0.075, marimba(f, .5, .9)) for i, f in enumerate(notes)]
parts += [(0.4 + i * 0.04, coin(rng.uniform(4000, 6000), .3, .35)) for i in range(8)]
parts.append((0.38, bell(1046.5, 1.4, .8)))
finish(mix(1.9, parts), "delivered_celebrate")

# ================= ALERT =================
# 1. "Siren": two wails up and down (emergency style)
x = t(2.4)
f = 700 + 600 * (0.5 - 0.5 * np.cos(2 * np.pi * x / 1.2))
ph = 2 * np.pi * np.cumsum(f) / SR
s = np.sign(np.sin(ph)) * .35 + np.sin(ph) * .65 + .25 * np.sin(2 * ph)
finish(s * np.minimum(1, x / 0.02), "alert_siren", peak=.85)
# 2. "Alarm": fast urgent triple beeps, twice
def beep(fq, d=0.09):
    x = t(d); return (np.sign(np.sin(2*np.pi*fq*x))*.4 + np.sin(2*np.pi*fq*x)*.6) * np.minimum(1, x/0.003) * np.minimum(1, (d - x)/0.006)
parts = []
for g in range(2):
    for k in range(3): parts.append((g * 0.55 + k * 0.13, beep(2100)))
finish(mix(1.3, parts), "alert_alarm", peak=.85)
# 3. "Horn": two-tone warning (hi-lo), like an ambulance in Europe
parts = []
for k in range(4):
    fq = 960 if k % 2 == 0 else 720
    xx = t(0.38); sig = (np.sin(2*np.pi*fq*xx) + .4*np.sin(4*np.pi*fq*xx) + .2*np.sign(np.sin(2*np.pi*fq*xx))) * np.minimum(1, xx/0.01) * np.minimum(1, (0.38-xx)/0.02)
    parts.append((k * 0.4, sig))
finish(mix(1.65, parts), "alert_horn", peak=.85)
print("ok")
