#!/usr/bin/env python3
"""Trace the heating curve chart in the HPCU360iCMP technical instructions (section 11.12, p.20)
into lib/manual-curves.json. Dev tool only (needs Pillow); the dashboard reads the JSON.

    pdfimages -f 20 -l 20 -png HPCU360iCMP-technical-instructions-ENG.pdf img   # chart is img-002.png
    python3 scripts/trace-manual-curves.py img-002.png > lib/manual-curves.json

The chart is a 535x422 raster. Calibration comes from its own grid lines: outdoor +20 °C at
x=40 down to -25 °C at x=445 (45 px per 5 °C), flow 20 °C at y=388 up to 90 °C at y=72. Every
line starts at the bottom-left corner (outdoor 20 °C, flow 20 °C). Each line is followed column
by column from where it leaves the chart (right edge or top edge) back towards that corner.
"""
import json
import sys
from PIL import Image

X0, X25 = 40, 445            # x pixel of +20 °C and -25 °C
Y20, Y90 = 388, 72           # y pixel of 20 °C and 90 °C flow
PX_PER_C_X = (X25 - X0) / 45.0
PX_PER_C_Y = (Y20 - Y90) / 70.0
RIGHT_X = 487                # last column inside the plot (about -29.9 °C)
TOP_Y = Y90                  # flow 90 °C

def outdoor(x): return round(20 - (x - X0) / PX_PER_C_X, 2)
def flow(y): return round(20 + (Y20 - y) / PX_PER_C_Y, 2)

def main(path):
    im = Image.open(path).convert('RGB')
    px = im.load()
    W, H = im.size

    def dark(x, y):
        r, g, b = px[x, y]
        if r > 150 and g < 120 and b < 140:   # the manual's red example dots sit on the 1.0 line
            return True
        return (r + g + b) / 3 < 110

    def runs(x, y_lo=Y90 - 2, y_hi=Y20 - 2):
        out, cur = [], None
        for y in range(y_lo, y_hi):
            d = dark(x, y)
            if d and cur is None: cur = y
            if not d and cur is not None: out.append(((cur + y - 1) / 2, y - cur)); cur = None
        return [c for c, w in out if w >= 3]   # line strokes are 3-10 px; grid lines are 1-2 px

    # Starting points: right edge for curves 0.2-1.4, top edge for 1.6-3.4.
    right = runs(RIGHT_X)
    top_cols = []
    cur = None
    for x in range(X0 + 5, RIGHT_X):
        d = dark(x, TOP_Y + 6)
        if d and cur is None: cur = x
        if not d and cur is not None:
            if x - cur >= 2: top_cols.append((cur + x - 1) / 2)
            cur = None
    starts = [(RIGHT_X, y) for y in sorted(right, reverse=True)]          # 0.2 first (lowest)
    starts += [(x, TOP_Y + 6) for x in sorted(top_cols, reverse=True)]   # then 1.6 ... 3.4
    ks = [round(0.2 * (i + 1), 1) for i in range(len(starts))]

    lines = []
    for k, (sx, sy) in zip(ks, starts):
        pts = [(sx, sy)]
        x, y = sx, sy
        slope = (Y20 - sy) / (sx - X0)           # px down per px left, towards the corner
        while x > X0 + 25:
            x -= 1
            pred = y + slope
            cand = runs(x)
            if not cand: continue
            best = min(cand, key=lambda c: abs(c - pred))
            if abs(best - pred) > 2.5:           # a neighbouring line or a label: follow the prediction
                y = pred
                continue
            slope = 0.8 * slope + 0.2 * (best - y)
            y = best
            pts.append((x, y))
        # Thin the trace to every ~1 °C of outdoor, and finish at the common corner.
        thinned, last = [], None
        for x, y in pts:
            if last is None or abs(outdoor(x) - outdoor(last)) >= 1:
                thinned.append((outdoor(x), flow(y))); last = x
        thinned.append((20.0, 20.0))
        lines.append({'k': k, 'points': sorted(thinned, key=lambda p: -p[0])})

    # Every line in the chart rises in proportion to its curve number: (flow - 20) / k is the same
    # for all of them at a given outdoor temperature. So the chart is one shape, g(outdoor), scaled
    # by k. g is the median of (flow - 20) / k over the traced lines at each whole degree, which
    # ignores the spots where a trace slipped onto a neighbouring line where the lines bunch up.
    def at(pts, T):
        for (t1, f1), (t2, f2) in zip(pts, pts[1:]):
            if (t1 - T) * (t2 - T) <= 0 and t1 != t2:
                return f1 + (f2 - f1) * (T - t1) / (t2 - t1)
        return None
    shape = []
    for T in range(19, -31, -1):
        ratios = sorted((f - 20) / l['k'] for l in lines for f in [at(l['points'], T)] if f is not None and 2 < f - 20 and f < 89)
        if len(ratios) >= 3:
            shape.append([T, round(ratios[len(ratios) // 2], 2)])
    shape.append([20, 0.0])
    shape.sort(key=lambda p: -p[0])
    # Smooth over 3 degrees: tracing a small raster leaves 0.1-0.3 °C of jitter per degree, which
    # the steep lines multiply into visible kinks. Well within the ~1 °C tracing accuracy.
    gs = [g for _, g in shape]
    smooth = [gs[0]] + [round((gs[i - 1] + gs[i] + gs[i + 1]) / 3, 2) for i in range(1, len(gs) - 1)] + [gs[-1]]
    shape = [[t, g] for (t, _), g in zip(shape, smooth)]
    # How far each traced line is from k * g, for the record (stderr).
    gmap = dict((t, g) for t, g in shape)
    for l in lines:
        errs = [abs(f - (20 + l['k'] * gmap[T])) for T in gmap for f in [at(l['points'], T)] if f is not None and f < 89 and T < 18]
        errs.sort()
        if errs:
            sys.stderr.write(f"k={l['k']}: median {errs[len(errs)//2]:.2f} °C, 90% within {errs[int(len(errs)*0.9)]:.2f} °C ({len(errs)} points)\n")

    # The manual marks four example points on its 1.0 line in red. Their centres are kept as an
    # independent check of the traced shape (test/curve.test.js).
    reds = [(x, y) for x in range(W) for y in range(H) if (lambda r, g, b: r > 150 and g < 120 and b < 140)(*px[x, y])]
    blobs = []
    for x, y in reds:
        for blob in blobs:
            if abs(blob[0][0] - x) <= 10 and abs(blob[0][1] - y) <= 10:
                blob.append((x, y)); break
        else:
            blobs.append([(x, y)])
    checks = sorted(
        ([outdoor(sum(p[0] for p in b) / len(b)), flow(sum(p[1] for p in b) / len(b))] for b in blobs if len(b) >= 8),
        key=lambda p: -p[0])

    print(json.dumps({
        'source': 'HPCU360iCMP technical instructions, section 11.12 "Weather control settings", p.20, heating curves chart',
        'method': 'traced from the 535x422 raster chart by scripts/trace-manual-curves.py. Every line is flow = 20 + k * g(outdoor); g is the median over all traced lines at each degree. Accuracy about 1 °C.',
        'axes': {'outdoor': [20, -30], 'flow': [20, 90]},
        'curves': [round(0.2 * i, 1) for i in range(1, 18)],
        'shape': shape,
        'check': {'curve': 1.0, 'points': checks, 'note': 'centres of the red example dots the manual draws on its 1.0 line'},
    }, indent=1))

if __name__ == '__main__':
    main(sys.argv[1])
