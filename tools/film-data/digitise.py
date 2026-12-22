#!/usr/bin/env python3
"""Read a film datasheet's published curves out of the vector paths of its PDF.

The datasheets belong to their makers and are not in this repository. What this writes, the plotted
numbers, is in curves.json beside it, with where each came from.
Usage: digitise.py <folder of PDFs> <curves.json>; needs pymupdf and numpy.
"""
import json
import sys
from pathlib import Path

import numpy as np
import pymupdf


class Page:
    def __init__(self, folder, name, number):
        self.page = pymupdf.open(Path(folder) / f"{name}.pdf")[number]
        self.drawings = self.page.get_drawings()

    def points(self, index):
        """A path's points in page coordinates, its Bezier segments sampled."""
        out = []
        for item in self.drawings[index]["items"]:
            if item[0] == "l":
                out += [tuple(item[1]), tuple(item[2])]
            elif item[0] == "c":
                p = np.array([tuple(v) for v in item[1:5]])
                t = np.linspace(0, 1, 12)[:, None]
                out += [tuple(v) for v in (1 - t) ** 3 * p[0] + 3 * (1 - t) ** 2 * t * p[1]
                        + 3 * (1 - t) * t ** 2 * p[2] + t ** 3 * p[3]]
        return np.array(out)

    def curve(self, index, frame, xs, ys):
        """The path as (x, y) on a plot whose frame is [left, top, right, bottom] and axes run xs, ys."""
        p = self.points(index)
        l, t, r, b = frame
        x = xs[0] + (p[:, 0] - l) / (r - l) * (xs[1] - xs[0])
        y = ys[0] + (b - p[:, 1]) / (b - t) * (ys[1] - ys[0])
        order = np.argsort(x, kind="stable")
        x, y = x[order], y[order]
        keep = np.r_[True, np.diff(x) > 1e-6]
        return x[keep], y[keep]


WAVELENGTHS = np.arange(380, 781, 5.0)


def _band(points):
    x, y = np.array(points, float).T
    w = np.where((WAVELENGTHS >= x[0]) & (WAVELENGTHS <= x[-1]), 10 ** (np.interp(WAVELENGTHS, x, y) - 5), 0)
    return w / w.sum()


# ISO 5-3 Status M log spectral products, as film-engine/src/assets/spectral.cpp has them.
STATUS_M = np.array([
    _band([(620, 2.109), (630, 4.479), (640, 5.0), (650, 4.899), (660, 4.578), (670, 4.252), (680, 3.875),
           (690, 3.491), (700, 3.099), (710, 2.687), (720, 2.269), (730, 1.859), (740, 1.449), (750, 1.054),
           (760, 0.654), (770, 0.254)]),
    _band([(470, 1.152), (480, 2.207), (490, 3.156), (500, 3.804), (510, 4.272), (520, 4.626), (530, 4.872),
           (540, 5.0), (550, 4.995), (560, 4.818), (570, 4.458), (580, 3.915), (590, 3.172), (600, 2.239),
           (610, 1.070)]),
    _band([(410, 2.103), (420, 4.111), (430, 4.632), (440, 4.871), (450, 5.0), (460, 4.955), (470, 4.743),
           (480, 4.343), (490, 3.743), (500, 2.990), (510, 1.852)]),
])


def status_m(spectral_density):
    """Status M densities of spectral densities [..., 81]."""
    return -np.log10((10 ** -np.asarray(spectral_density)) @ STATUS_M.T)


# Tungsten light at 2850 K, which Ilford's wedge spectrograms were exposed by: relative energy, log10.
def _tungsten(nm):
    w = np.asarray(nm, float) * 1e-9
    e = w ** -5 / (np.exp(0.014388 / (w * 2850.0)) - 1)
    r = (550e-9) ** -5 / (np.exp(0.014388 / (550e-9 * 2850.0)) - 1)
    return np.log10(e / r)


# Colour curves are listed red, green, blue.
# file, page, frame [left, top, right, bottom], x range, y range, {name: path index}
PLOTS = {
    "portra400": {
        "document": "KODAK PROFESSIONAL PORTRA 400 Film, E-4050",
        "characteristic": ("portra400", 3, [81.4, 102.1, 266, 286.6], (-4, 1), (0, 4), (36, 35, 34)),
        "sensitivity": ("portra400", 3, [76.2, 343.1, 276.7, 494.6], (250, 750), (0, 4), (53, 54, 52)),
        "base": ("portra400", 3, [357.1, 103.7, 541.8, 288.1], (400, 700), (0, 2.5), (69,)),
        "midscale": ("portra400", 3, [357.1, 103.7, 541.8, 288.1], (400, 700), (0, 2.5), (68,)),
        "mtf": ("portra400", 3, [348.4, 345.4, 551.7, 511.2], (1, 600), (1, 200), (117, 116, 115)),
    },
    "portra160": {
        "document": "KODAK PROFESSIONAL PORTRA 160 Film, E-4051",
        "characteristic": ("portra160", 3, [81.4, 102.1, 266, 286.6], (-4, 1), (0, 4), (33, 32, 31)),
        "sensitivity": ("portra160", 3, [73.8, 348, 274.2, 499.6], (250, 750), (-1, 3), (51, 50, 49)),
        "base": ("portra160", 3, [355.1, 101.2, 539.5, 285.5], (400, 700), (0, 2.5), (66,)),
        "midscale": ("portra160", 3, [355.1, 101.2, 539.5, 285.5], (400, 700), (0, 2.5), (65,)),
        "mtf": ("portra160", 3, [349, 350.4, 551.4, 503.5], (1, 600), (1, 200), (112, 111, 110)),
    },
    "portra800": {
        "document": "KODAK PROFESSIONAL PORTRA 800 Film, E-4040",
        "characteristic": ("portra800", 3, [81.6, 74.5, 266.2, 258.9], (-4, 1), (0, 4), (13, 12, 11)),
        "push1": ("portra800", 3, [81.1, 314.1, 265.6, 498.5], (-4, 1), (0, 4), (25, 24, 23)),
        "sensitivity": ("portra800", 3, [350.2, 313.7, 550.9, 465.4], (250, 750), (0, 4), (57, 56, 55)),
        "base": ("portra800", 4, [81.1, 101.8, 265.4, 286.1], (400, 700), (0, 2.5), (35,)),
        "midscale": ("portra800", 4, [81.1, 101.8, 265.4, 286.1], (400, 700), (0, 2.5), (36,)),
    },
    "vision50d": {
        "document": "KODAK VISION3 50D Color Negative Film 5203/7203, H-1-5203",
        "characteristic": ("v50d", 3, [356.1, 122.3, 540.6, 306.8], (-3.03, 2.006), (0, 3), (74, 75, 76)),
        "sensitivity": ("v50d", 3, [352.7, 514.3, 553.2, 665.7], (250, 750), (0, 4), (92, 91, 93)),
        "dyeplot": ("v50d", 4, [81.4, 172.9, 265.8, 357.2], (400, 800), (-0.2, 1.8), (29, 30, 31, 32, 33)),
    },
    "vision200t": {
        "document": "KODAK VISION3 200T Color Negative Film 5213/7213, H-1-5213",
        "characteristic": ("v200t_es", 3, [357.5, 132.4, 542.1, 316.9], (-3.684, 1.116), (0, 3), (62, 63, 64)),
        "sensitivity": ("v200t_es", 3, [350.7, 536.8, 551.2, 688.2], (250, 750), (0, 4), (102, 100, 101)),
        "dyeplot": ("v200t_es", 4, [89.9, 123.9, 274.2, 308.3], (400, 800), (-0.2, 1.8), (20, 21, 22, 23, 24)),
    },
    "velvia100": {
        "document": "Fujichrome Velvia 100 Professional [RVP100], AF3-202E",
        "characteristic": ("velvia100", 7, [86, 174.2, 281.9, 347.5], (-3.5, 1), (0, 4), (143, 142, 144)),
    },
    "tmax400": {
        "document": "KODAK PROFESSIONAL T-MAX 400 Film, F-4043",
        "characteristic": ("tmax400b", 7, [83.9, 56.5, 268.3, 241], (-4, 1), (0, 4), (12,)),
        "push2": ("tmax400b", 7, [83.9, 56.5, 268.3, 241], (-4, 1), (0, 4), (13,)),
        "sensitivity": ("tmax400b", 6, [361.6, 469.9, 562.1, 621.7], (250, 750), (0, 4), (106,)),
    },
    "tmaxp3200": {
        "document": "KODAK PROFESSIONAL T-MAX P3200 Film, F-4001",
        "characteristic": ("p3200", 7, [355.8, 50.1, 540.3, 234.5], (-4, 1), (0, 3), (70,)),
        "pull1": ("p3200", 7, [355.8, 50.1, 540.3, 234.5], (-4, 1), (0, 3), (69,)),
        "sensitivity": ("p3200", 6, [365.6, 318.2, 557.8, 463.4], (250, 750), (-2, 2), (82,)),
    },
    "delta400": {
        "document": "ILFORD DELTA 400 PROFESSIONAL technical information",
        "characteristic": ("delta400", 5, [72.1, 315.1, 256.4, 436.6], (0, 4.5), (0, 3), (64,)),
        "wedge": ("delta400", 0, [313.2, 299.5, 496.4, 378.5], None, None, (4,)),
    },
    "panf50": {
        "document": "ILFORD PAN F PLUS technical information",
        "characteristic": ("panf", 3, [326.3, 299.7, 510.7, 424.6], (0, 4.5), (0, 3), (220,)),
        "wedge": ("panf", 0, [326.8, 230.1, 510.5, 307.9], None, None, (3,)),
    },
    "delta100": {
        "document": "ILFORD DELTA 100 PROFESSIONAL technical information",
        "wedge": ("id108", 0, [321.7, 292.1, 505.4, 369.8], None, None, (33,)),
    },
}


def delta100_characteristic(folder):
    """Ilford prints this curve as a picture: the thick stroke's centre, column by column."""
    page = pymupdf.open(Path(folder) / "id108.pdf")[3]
    px = page.get_pixmap(matrix=pymupdf.Matrix(5, 5), clip=pymupdf.Rect(285, 290, 515, 450), colorspace=pymupdf.csGRAY)
    dark = np.frombuffer(px.samples, np.uint8).reshape(px.height, px.stride)[:, :px.width] < 128
    x, y = [], []
    for column in range(94, 906, 3):
        edges = np.flatnonzero(np.diff(np.r_[0, dark[62:660, column].astype(int), 0]))
        runs = [(b - a, (a + b) / 2 + 62) for a, b in zip(edges[::2], edges[1::2])]
        runs = [r for r in runs if 6 <= r[0] <= 24]
        if len(runs) == 1 and (not y or abs((665 - runs[0][1]) / 203 - y[-1]) < 0.05):
            x.append(round(1 + (column - 291) / 206.3, 4))
            y.append(round((665 - runs[0][1]) / 203, 4))
    return [[x, np.maximum.accumulate(y).tolist()]]


def read(folder):
    out = {}
    for stock, plots in PLOTS.items():
        entry = out[stock] = {"document": plots["document"]}
        for name, plot in plots.items():
            if name == "document":
                continue
            file, number, frame, xs, ys, paths = plot
            page = Page(folder, file, number)
            curves = []
            for path in paths:
                if name == "wedge":  # 26.1 points to 50 nm and 51.6 points to one log unit
                    x, y = page.curve(path, [0, 0, 1, 1], (0, 1), (0, 1))
                    nm = 400 + (x - (frame[0] + 26.4)) / 26.15 * 50
                    y = (y - y.max()) / 51.6 - _tungsten(nm)
                    x = nm
                elif name == "mtf":
                    x, y = page.curve(path, frame, tuple(np.log10(xs)), tuple(np.log10(ys)))
                    x, y = 10 ** x, 10 ** y
                else:
                    x, y = page.curve(path, frame, xs, ys)
                curves.append([np.round(x, 4).tolist(), np.round(y, 4).tolist()])
            entry[name] = curves
    out["delta100"]["characteristic"] = delta100_characteristic(folder)
    return out


if __name__ == "__main__":
    folder, target = sys.argv[1:3]
    Path(target).write_text(json.dumps(read(folder), separators=(",", ":")) + "\n")
