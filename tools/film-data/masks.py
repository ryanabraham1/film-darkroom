#!/usr/bin/env python3
"""Sets how much the orange mask of Kodak's color negative films corrects their colors, from measured film.

The couplers that make a negative orange lose their color where dye forms, which takes away from the other two records.
Data sheets show what the three layers do together on a gray, not what each does alone. Kodak did publish that, as the
"gamma ratio" of a layer: its Status M gamma when it alone is exposed, over its gamma when all three are. Of the films
made for optical printing in US 6,210,870 (table III, samples 002 and 102) and US 6,696,232 (table XIX, sample 101 in
two tests, and sample 105, which is Kodak Advantix 400):

    red 1.49 1.15 1.34/1.41 1.36     green 1.64 1.42 1.80/1.77 2.18     blue 1.50 1.29 1.45/1.44 1.44

Sample 101 of the first, with the emulsions of 102 but no masking couplers, has 1.00 1.02 0.98. None of them is a film
simulated here, so a film's own value stays unknown: films sold for natural color are brought up to the lowest, films
sold for strong color to the median. A layer already above that is left alone, and a mask is taken to act on both other
layers alike. The coupler matrix, which the profiles size from published sharpness, stays as it is.

A gray keeps its total graininess within about a sixth, some of it moving from lightness to color, so grain is left as it is.

What changes is only how a gray's density is shared among the layers: dyes T·D in amounts q·T^-1 are the same gray.

    python3 masks.py [--write]     then build_stocks.py, whose Portras start from Portra 400
"""
import json
import sys
from pathlib import Path

import numpy as np

from build_stocks import GRID, curve_record, sampled
from digitise import status_m

STOCKS = Path(__file__).resolve().parents[2] / 'Sources/FotufilmCore/Stocks'
NATURAL, STRONG = np.array([1.15, 1.42, 1.29]), np.array([1.37, 1.71, 1.44])
FILMS = {'portra400': NATURAL, 'portra160': NATURAL, 'portra800': NATURAL,
         'ektar100': STRONG, 'gold200': STRONG, 'kodacolor100': STRONG, 'ultramax400': STRONG}
BUILT = {'portra160', 'portra800'}     # build_stocks.py masks these itself
APART = 2.5     # how far a color filter keeps the other two layers back, in log exposure
X = np.arange(-3.5, 2.6, 0.05)


def develop(stock, amounts, h):
    """Dye amounts for log exposures h [n, 3], worked out as the engine does: a layer shifts by how much more or less
    inhibitor reaches it than on a gray of its own exposure, since the data sheet's gray already has the couplers in."""
    inhibition = np.array(stock['couplerInhibition'], float)
    kappa = np.array(stock.get('couplerReleaseKappa') or [1] * 3, float)
    power = np.array(stock.get('couplerReleaseGamma') or [1] * 3, float)
    curve = lambda h: np.array([np.interp(h[:, c], GRID, amounts[c]) for c in range(3)]).T

    def released(h):
        a = np.clip(curve(h) / amounts.max(1), 0, 1)
        return a ** power / (a ** power + kappa * (1 - a) ** power + 1e-9)

    gray = np.array([released(np.repeat(h[:, c:c + 1], 3, 1)) @ inhibition[c] for c in range(3)]).T
    return curve(h - released(h) @ inhibition.T + gray)


def gamma(density):
    """The steepest slope across two steps of a 0.2 step tablet, from where the density is 0.15 over the clear film to
    0.9 further in log exposure."""
    d = density - density[0]
    low = np.interp(0.15, d, X) + np.linspace(0, 0.5, 21)
    return ((np.interp(low + 0.4, X, d) - np.interp(low, X, d)) / 0.4).max()


def gamma_ratios(stock, dyes, amounts):
    clear = np.array(stock['spectral']['minimumDensity'], float)
    gray = status_m(develop(stock, amounts, np.repeat(X[:, None], 3, 1)) @ dyes + clear)
    ratios = []
    for c in range(3):
        h = np.repeat(X[:, None] - APART, 3, 1)
        h[:, c] = X
        ratios.append(gamma(status_m(develop(stock, amounts, h) @ dyes + clear)[:, c]) / gamma(gray[:, c]))
    return np.array(ratios)


def sharing(dyes, clear, strength):
    """T: each dye less the share `strength[c]` of every other record c that its mask takes away."""
    own = np.array([(status_m(0.1 * dyes[c] + clear) - status_m(clear))[c] for c in range(3)])
    return np.array([[1.0 if c == j else -strength[c] * own[j] / own[c] for c in range(3)] for j in range(3)])


def set_masks(stock):
    """Fits a film in place; what changed, in words."""
    dyes = np.array(stock['spectral']['imageDyeDensity'], float)
    clear = np.array(stock['spectral']['minimumDensity'], float)
    amounts = np.array([sampled(c) for c in stock['curves']])
    before = gamma_ratios(stock, dyes, amounts)
    target = np.maximum(FILMS[stock['id']], before)

    def masked(strength):
        t = sharing(dyes, clear, strength)
        return t @ dyes, np.linalg.inv(t).T @ amounts

    strength = np.zeros(3)
    for _ in range(40):
        off = target - gamma_ratios(stock, *masked(strength))
        off[(target <= before + 0.005) & (strength <= 0)] = 0
        if np.abs(off).max() < 0.003:
            break
        strength = np.clip(strength + 0.35 * off, 0, 0.45)
    if not strength.any():
        return f"{stock['id']}: gamma ratios {before.round(2)}, left alone"
    after = gamma_ratios(stock, *masked(strength))
    turn = np.linalg.inv(sharing(dyes, clear, strength)).T
    gray = np.abs(turn @ amounts - np.maximum.accumulate(turn @ amounts, 1)).max()
    for curves in [stock['curves'], *(c['curves'] for c in (stock.get('development') or {}).get('conditions') or [])]:
        shared = turn @ np.array([sampled(c) for c in curves])
        curves[:] = [curve_record(c, np.maximum(q, 0), c['dMin']) for c, q in zip(curves, shared)]
    stock['spectral']['imageDyeDensity'] = [[round(float(v), 6) for v in row] for row in masked(strength)[0]]
    return (f"{stock['id']}: gamma ratios {before.round(2)} -> {after.round(2)}, mask takes {strength.round(3)}, "
            f"curves fall back by {gray:.4f} at most")


def main():
    for name in FILMS:
        if name in BUILT:
            continue
        path = STOCKS / f'{name}.json'
        stock = json.loads(path.read_text())
        print(set_masks(stock), flush=True)
        if '--write' in sys.argv:
            path.write_text(json.dumps(stock, indent=2, sort_keys=True, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()
