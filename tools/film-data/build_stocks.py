#!/usr/bin/env python3
"""Build the film profiles this fork adds, from published curves and the nearest existing profile.

What a film's maker publishes comes from curves.json: characteristic curves, spectral sensitivity, base
density and, where printed, MTF. What nobody publishes (inter-layer coupling, halation, crystal shape) is
carried over from the named sister film. Dyes start as the sister's and are then trimmed until together they
give the gray this film's own sheet prints; a negative's Status M curves are turned into amounts of those dyes,
on this film's own base, so that reading them back gives the printed curves. masks.py sets how much the orange mask corrects.
Usage: build_stocks.py [--check]; needs numpy and scipy.
"""
import copy
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
from scipy.optimize import least_squares

sys.path.insert(0, str(Path(__file__).parent))
from digitise import STATUS_M, WAVELENGTHS, status_m  # noqa: E402,F401

ROOT = Path(__file__).resolve().parents[2]
STOCKS = ROOT / "Sources/FotufilmCore/Stocks"
HERE = Path(__file__).parent
CURVES = json.loads((HERE / "curves.json").read_text())
GRID = np.r_[-12.0, np.arange(-6, 6.0001, 0.025), 12.0]


def sister(name):
    return json.loads((STOCKS / f"{name}.json").read_text())


def smooth(y, n=5):
    pad = np.r_[np.full(n, y[0]), y, np.full(n, y[-1])]
    k = np.hanning(2 * n + 1)
    return np.convolve(pad, k / k.sum(), "same")[n:-n]


def extend(x, q, ceiling):
    """Amounts over GRID: zero before the data, and past it an exponential shoulder towards the ceiling."""
    x, q = np.asarray(x), np.maximum.accumulate(np.asarray(q))
    q = q - q[0]
    y = np.interp(GRID, x, q)
    inside = (GRID >= x[0]) & (GRID <= x[-1])
    y[inside] = smooth(y[inside], 2)
    slope = max(np.polyfit(x[x > x[-1] - 0.25], q[x > x[-1] - 0.25], 1)[0], 1e-3)
    room = max(ceiling - q[-1], 0.15)
    past = GRID > x[-1]
    y[past] = q[-1] + room * (1 - np.exp(-slope * (GRID[past] - x[-1]) / room))
    return np.maximum.accumulate(np.maximum(y, 0))


def curve_record(template, density, dmin):
    c = {k: copy.deepcopy(v) for k, v in template.items() if k != "secondary"}
    c["dMin"] = round(float(dmin), 6)
    c["sampled"] = {"logExposure": [round(float(v), 4) for v in GRID],
                    "density": [round(float(dmin + v), 6) for v in density]}
    # The four-number form, used only where a sampled curve is not.
    slope = np.gradient(density, GRID)
    k = int(np.argmax(np.where(np.abs(GRID) < 2.5, slope, 0)))
    c["gamma"] = round(float(slope[k]), 6)
    c["toe"] = round(float(GRID[k] - density[k] / slope[k]), 6)
    c["shoulder"] = round(float(c["toe"] + density.max() / slope[k]), 6)
    c.setdefault("shoulderWidth", 0.15)
    c.setdefault("toeWidth", 0.15)
    return c


def sampled(template):
    s = template.get("sampled")
    if s:
        return np.interp(GRID, s["logExposure"], s["density"]) - template["dMin"]
    def ramp(g, a, wa, b, wb):
        f = lambda t, w: w * np.logaddexp(0, t / w)
        return g * (f(GRID - a, wa) - f(GRID - b, wb))
    y = ramp(template["gamma"], template["toe"], template["toeWidth"], template["shoulder"], template["shoulderWidth"])
    if "secondary" in template:
        t = template["secondary"]
        y = y + ramp(t["gamma"], t["toe"], t["toeWidth"], t["shoulder"], t["shoulderWidth"])
    return y


def sensitivities(curves, floor=1.3):
    out = []
    for x, y in curves:
        x, y = np.array(x), np.array(y)
        lead = np.polyfit(x[:12], y[:12], 1)[0]
        tail = np.polyfit(x[-12:], y[-12:], 1)[0]
        v = np.interp(WAVELENGTHS, x, y)
        v = np.where(WAVELENGTHS < x[0], y[0] - np.maximum(abs(lead), 0.01) * (x[0] - WAVELENGTHS), v)
        v = np.where(WAVELENGTHS > x[-1], y[-1] - np.maximum(abs(tail), 0.03) * (WAVELENGTHS - x[-1]), v)
        s = 10 ** v
        s[v < y.max() - floor - 2.5] = 0
        out.append(s)
    out = np.array(out)
    return [[round(float(v), 6) for v in row / out.max()] for row in out]


def spectrum(curve):
    x, y = np.array(curve)
    return np.interp(WAVELENGTHS, x, y)


def dye_amounts(characteristic, base, dyes, reference):
    """Dye amounts q(x) whose Status M densities over the base are the printed curves, less a fixed offset."""
    x0 = max(c[0][0] for c in characteristic)
    x1 = min(c[0][-1] for c in characteristic)
    logh = np.linspace(x0, x1, 180)
    d = np.array([np.interp(logh, *c) for c in characteristic]).T
    dbase = status_m(base)
    offset = d[0] - dbase
    target = d - offset
    q = np.zeros((len(logh), 3))
    guess = np.zeros(3)
    for i, t in enumerate(target):
        fit = least_squares(lambda v: status_m(v @ dyes + base) - t, guess, bounds=(-0.05, 5))
        guess = q[i] = fit.x
    residual = np.abs(status_m(q @ dyes + base) - target).max()
    return logh - reference, q, offset, residual


def matched_dyes(dyes, base, gray):
    """The dyes, each scaled alike at every wavelength so that their sum is the sheet's gray less its base."""
    target = np.maximum(gray - base, 0)
    seen = (WAVELENGTHS >= 410) & (WAVELENGTHS <= 690)
    amounts = least_squares(lambda v: (v @ dyes - target)[seen], np.ones(3) * 0.5, bounds=(0, 5)).x
    ratio = np.clip(target / np.maximum(amounts @ dyes, 0.05), 0.8, 1.25)
    ratio[~seen] = np.interp(WAVELENGTHS[~seen], WAVELENGTHS[seen], ratio[seen])
    before = np.sqrt((((amounts @ dyes) - target)[seen] ** 2).mean())
    trimmed = dyes * smooth(ratio, 2)
    after = np.sqrt((((amounts @ trimmed) - target)[seen] ** 2).mean())
    return trimmed, f"gray off its sheet by {before:.3f} D rms with the sister's dyes, {after:.3f} with its own"


def mtf_fit(curves):
    """Two Gaussian spreads and their share per layer, from the printed MTF below its adjacency hump."""
    out = [[], [], []]
    for f, m in curves:
        f, m = np.array(f), np.array(m) / 100
        keep = f > 10
        g = lambda p: (p[2] * np.exp(-2 * (np.pi * p[0] * f[keep]) ** 2)
                       + (1 - p[2]) * np.exp(-2 * (np.pi * p[1] * f[keep]) ** 2))
        fit = least_squares(lambda p: p[3] * g(p) - m[keep], [0.009, 0.0025, 0.5, 1],
                            bounds=([0.003, 0.0008, 0.1, 0.95], [0.03, 0.006, 0.9, 1.25]))
        for k in range(3):
            out[k].append(round(float(fit.x[k]), 6))
    return out


def rename(stock, sister_id, stock_id, name, subtitle):
    text = json.dumps(stock).replace(f"{sister_id}-inferred", f"{stock_id}-inferred")
    stock = json.loads(text)
    stock.update(id=stock_id, name=name, subtitle=subtitle)
    stock.pop("edgePrinting", None)  # these mark the sister's rebate, not this film's
    return stock


def transferred_push(stock, base_q, donor, labels, basis_stock):
    """The change the sister film shows on longer development, added to this film's curves."""
    conditions = []
    for condition in donor["development"]["conditions"]:
        if condition["stops"] not in labels:
            continue
        curves = []
        for c in range(3):
            delta = sampled(condition["curves"][c]) - sampled(donor["curves"][c])
            fog = condition["curves"][c]["dMin"] - donor["curves"][c]["dMin"]
            q = np.maximum.accumulate(np.maximum(base_q[c] + delta, 0))
            curves.append(curve_record(donor["curves"][c], q, stock["curves"][c]["dMin"] + fog))
        entry = {k: v for k, v in condition.items() if k not in ("curves", "basis", "basisStock")}
        ei, label = labels[condition["stops"]]
        entry.update(basis="transferred", basisStock=basis_stock, curves=curves, exposureIndex=ei, label=label)
        conditions.append(entry)
    return conditions


REPORT = []
sys.modules["build_stocks"] = sys.modules[__name__]     # masks.py uses this file's curves
from masks import FILMS, set_masks  # noqa: E402


def negative(stock_id, name, subtitle, sister_id, reference, grain, push=None, base=None, gray=None):
    donor, data = sister(sister_id), CURVES[stock_id]
    stock = rename(copy.deepcopy(donor), sister_id, stock_id, name, subtitle)
    dyes = np.array(donor["spectral"]["imageDyeDensity"])
    base = spectrum(base or data["base"][0])
    dyes, note = matched_dyes(dyes, base, spectrum(gray or data["midscale"][0]))
    REPORT.append(f"{stock_id}: {note}")
    stock["spectral"]["imageDyeDensity"] = [[round(float(v), 6) for v in row] for row in dyes]
    x, q, offset, residual = dye_amounts(data["characteristic"], base, dyes, reference)
    REPORT.append(f"{stock_id}: offsets {np.round(offset, 3).tolist()}, worst refit {residual:.4f} D")
    ceilings = [sampled(c).max() for c in donor["curves"]]
    amounts = [extend(x, q[:, c], ceilings[c]) for c in range(3)]
    dmin = status_m(base)
    stock["curves"] = [curve_record(donor["curves"][c], amounts[c], dmin[c]) for c in range(3)]
    stock["spectral"]["minimumDensity"] = [round(float(v), 6) for v in base]
    stock["spectral"]["layerSensitivity"] = sensitivities(data["sensitivity"])
    stock["grainStrength"] = grain
    if "mtf" in data:
        (stock["emulsionDiffusionMM"], stock["emulsionDiffusionSecondaryMM"],
         stock["emulsionDiffusionPrimaryShare"]) = mtf_fit(data["mtf"])
    if push:
        stock["development"]["conditions"] = transferred_push(stock, amounts, donor, push, donor["name"])
    if "push1" in data:
        x, q, _, residual = dye_amounts(data["push1"], base, dyes, reference)
        REPORT.append(f"{stock_id} push 1: worst refit {residual:.4f} D")
        first = [np.interp(logh, *c) for c, logh in ((data["push1"][k], data["push1"][k][0][0]) for k in range(3))]
        normal = [c[1][0] for c in data["characteristic"]]
        curves = [curve_record(donor["curves"][c], extend(x, q[:, c], ceilings[c] + 0.2),
                               dmin[c] + max(first[c] - normal[c], 0)) for c in range(3)]
        stock["development"]["conditions"] = [{"basis": "measured", "curves": curves, "exposureIndex": 1600,
                                               "label": "Push 1 · EI 1600 · 3:45", "stops": 1, "timeMinutes": 3.75}]
        stock["development"].update(source=data["document"], sourcePage=4)
    REPORT.append(set_masks(stock) if stock_id in FILMS else f"{stock_id}: mask as its sister")
    return stock


def monochrome(stock_id, name, subtitle, sister_id, anchor, grain, size, sensitivity, dev, conditions=(),
               reciprocity=None, diffusion=None, halation=None):
    donor, data = sister(sister_id), CURVES[stock_id]
    stock = rename(copy.deepcopy(donor), sister_id, stock_id, name, subtitle)

    def curve(points, shift):
        x, y = np.array(points)
        if shift is None:
            shift = x[np.argmax(y > y[0] + 0.10)] - anchor
        return extend(x - shift, y, max(y.max() - y[0] + 0.3, 2.2)), y[0], shift

    q, dmin, shift = curve(data["characteristic"][0], None)
    REPORT.append(f"{stock_id}: fog {dmin:.3f}, x = logE - {shift:.3f}")
    stock["curves"] = [curve_record(donor["curves"][0], q, dmin) for _ in range(3)]
    s = sensitivities([sensitivity], 2.0)[0]
    stock["spectral"] = {"kind": "samples", "layerSensitivity": [s] * 3,
                         "imageDyeDensity": [[1 / 3] * 81] * 3}
    w = np.array(s)
    split = np.array([w[WAVELENGTHS >= 590].sum(), w[(WAVELENGTHS >= 490) & (WAVELENGTHS < 590)].sum(),
                      w[WAVELENGTHS < 490].sum()])
    stock["sensitivity"] = [[round(float(v), 4) for v in split / split.sum()]] * 3
    stock["grainStrength"], stock["grainSizeMM"] = grain, size
    records = []
    for key, entry in conditions:
        q, dmin, _ = curve(data[key][0], shift)
        records.append({"basis": "measured", "curves": [curve_record(donor["curves"][0], q, dmin) for _ in range(3)], **entry})
    stock["development"] = {**dev, "conditions": records}
    if not records:
        stock.pop("development")
    if reciprocity:
        stock["reciprocityFailure"] = reciprocity
    if diffusion:
        stock["emulsionDiffusionMM"], stock["emulsionDiffusionSecondaryMM"] = [diffusion[0]] * 3, [diffusion[1]] * 3
        stock["emulsionDiffusionPrimaryShare"] = [diffusion[2]] * 3
    return stock


def velvia100():
    """Curves from Fujifilm's sheet. Its spectral plots are one merged path each, so those two come from
    Andrea Volpato's spektrafilm profile of the same film (CC BY-SA 4.0), kept in velvia100-spectral.json."""
    donor, data = sister("velvia50"), CURVES["velvia100"]
    stock = rename(copy.deepcopy(donor), "velvia50", "velvia100", "Velvia 100", donor["subtitle"])
    spectral = json.loads((HERE / "velvia100-spectral.json").read_text())
    log = np.array([[np.nan if v is None else v for v in row] for row in spectral["log_sensitivity"]], float).T
    s = np.where(np.isfinite(log), 10 ** np.nan_to_num(log), 0)
    stock["spectral"]["layerSensitivity"] = [[round(float(v), 6) for v in row / s.max()] for row in s]
    dye = np.array([np.interp(WAVELENGTHS, WAVELENGTHS[np.isfinite(row)], row[np.isfinite(row)])
                    for row in np.array(spectral["channel_density"], float).T])
    scale = np.array(donor["spectral"]["imageDyeDensity"]).max(axis=1)
    stock["spectral"]["imageDyeDensity"] = [[round(float(v), 6) for v in row / row.max() * m] for row, m in zip(dye, scale)]
    amounts = []
    for c in range(3):
        x, y = np.array(data["characteristic"][c])
        formed = y[0] - y  # a slide loses density with light; the profile stores what the light took away
        dmin = float(y.min())
        q = extend(x + 1.0, formed, formed.max())
        q = np.minimum(q, formed.max())
        amounts.append(q)
        stock["curves"][c] = curve_record(donor["curves"][c], q, dmin)
    stock["development"]["conditions"] = transferred_push(stock, amounts, donor, {1: (200, "Push 1 · EI 200 · 8:00")}, "Velvia 50")
    stock["grainStrength"] = 0.008
    stock["reciprocityFailure"] = {"lostStopsPerDecade": 0.33, "statedThroughSeconds": 120, "thresholdSeconds": 60}
    return stock


def cinestill50d(vision):
    """CineStill 50D is Vision3 50D without its anti-halation backing. Halation is a stated stand-in: 400D's."""
    halo = sister("cinestill400d")
    stock = rename(copy.deepcopy(vision), "vision50d", "cinestill50d", "CineStill 50D", "CineStill · daylight negative")
    for key in ("halationStrength", "halationReturnMatrix", "halationLookScale", "estimatedHalationProfile",
                "layeredTransport", "halationProfile"):
        stock.pop(key, None)
        if key in halo:
            stock[key] = json.loads(json.dumps(halo[key]).replace("cinestill400d-inferred", "cinestill50d-inferred"))
    for condition, label in zip(stock["development"]["conditions"], ("Push 1 · EI 100 · 3:45", "Push 2 · EI 200 · 4:15")):
        condition["label"] = label
    return stock


def dye_plot(stock_id):
    """The base density and the gray of a Vision3 dye plot: the lower and higher of its unnormalised, never-zero curves."""
    curves = sorted((c for c in CURVES[stock_id]["dyeplot"] if min(c[1]) > 0.08), key=lambda c: np.mean(c[1]))
    return curves[0], curves[-1]


def build():
    s = {}
    push = {1: (320, "Push 1 · EI 320 · 3:45"), 2: (640, "Push 2 · EI 640 · 4:15")}
    s["portra160"] = negative("portra160", "Portra 160", "Kodak · color negative", "portra400", -1.051, 0.0075, push)
    s["portra800"] = negative("portra800", "Portra 800", "Kodak · color negative", "portra400", -1.74, 0.0115)
    push = {-1: (25, "Pull 1 · EI 25 · 2:30"), 1: (100, "Push 1 · EI 100 · 3:40"), 2: (200, "Push 2 · EI 200 · 4:40")}
    s["vision50d"] = negative("vision50d", "Vision3 50D", "Kodak · motion picture", "vision250d", np.log10(14.4 / 50), 0.0045,
                              push, *dye_plot("vision50d"))
    push = {-1: (100, "Pull 1 · EI 100 · 2:30"), 1: (400, "Push 1 · EI 400 · 3:40"), 2: (800, "Push 2 · EI 800 · 4:40")}
    s["vision200t"] = negative("vision200t", "Vision3 200T", "Kodak · motion picture", "vision500t", np.log10(14.4 / 200), 0.0058,
                               push, *dye_plot("vision200t"))
    pushes = copy.deepcopy(s["vision50d"])
    pushes["development"]["conditions"] = [c for c in pushes["development"]["conditions"] if c["stops"] > 0]
    s["cinestill50d"] = cinestill50d(pushes)
    s["velvia100"] = velvia100()
    kodak = {"agitation": "small tank, agitation at 30-second intervals", "temperatureC": 20}
    s["tmax400"] = monochrome(
        "tmax400", "T-MAX 400", "Kodak · B&W negative", "tmax100", -1.03, 0.010, 0.006, CURVES["tmax400"]["sensitivity"][0],
        {**kodak, "developer": "KODAK Developer D-76", "source": CURVES["tmax400"]["document"], "sourcePage": 8},
        [("push2", {"exposureIndex": 1600, "label": "Push 2 · EI 1600 · 11 min", "stops": 2, "timeMinutes": 11})],
        diffusion=(0.0042, 0.0016, 0.5))
    s["tmaxp3200"] = monochrome(
        "tmaxp3200", "T-MAX P3200", "Kodak · B&W negative", "trix400", -0.592, 0.018, 0.008, CURVES["tmaxp3200"]["sensitivity"][0],
        {**kodak, "developer": "KODAK T-MAX Developer", "source": CURVES["tmaxp3200"]["document"], "sourcePage": 8},
        [("pull1", {"exposureIndex": 1600, "label": "Pull 1 · EI 1600 · 10 min", "stops": -1, "timeMinutes": 10})])
    s["delta400"] = monochrome("delta400", "Delta 400 Professional", "Ilford · B&W negative", "hp5plus400", -1.097, 0.013, 0.007,
                               CURVES["delta400"]["wedge"][0], {}, reciprocity={"lostStopsPerDecade": 1.0, "thresholdSeconds": 1},
                               diffusion=(0.0066, 0.0024, 0.5))
    s["delta100"] = monochrome("delta100", "Delta 100 Professional", "Ilford · B&W negative", "fp4plus125", -1.097, 0.008, 0.005,
                               CURVES["delta100"]["wedge"][0], {}, reciprocity={"lostStopsPerDecade": 0.79, "thresholdSeconds": 1},
                               diffusion=(0.0044, 0.0017, 0.4))
    s["panf50"] = monochrome("panf50", "Pan F Plus 50", "Ilford · B&W negative", "fp4plus125", -1.097, 0.007, 0.004,
                             CURVES["panf50"]["wedge"][0], {}, reciprocity={"lostStopsPerDecade": 1.08, "thresholdSeconds": 1},
                             diffusion=(0.0040, 0.0016, 0.4))
    return s


if __name__ == "__main__":
    for stock_id, stock in build().items():
        text = json.dumps(stock, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
        target = STOCKS / f"{stock_id}.json"
        if "--check" in sys.argv:
            if target.read_text() != text:
                sys.exit(f"{stock_id}.json is not what build_stocks.py writes")
            continue
        target.write_text(text)
        print(stock_id, hashlib.sha256(text.encode()).hexdigest()[:12])
    print("\n".join(REPORT))
