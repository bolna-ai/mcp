import sys, json
from PIL import Image
src, out, rows = sys.argv[1], sys.argv[2], int(sys.argv[3])
im = Image.open(src).convert("RGBA")
bg = Image.new("RGBA", im.size, (255,255,255,255)); bg.alpha_composite(im)
g = bg.convert("L")
W, H = g.size
px = g.load()
ink = [[1 - px[x, y]/255.0 for x in range(W)] for y in range(H)]
rowsI = [y for y in range(H) if max(ink[y]) > 0.5]
colsI = [x for x in range(W) if max(ink[y][x] for y in range(H)) > 0.5]
y0, y1, x0, x1 = rowsI[0], rowsI[-1]+1, colsI[0], colsI[-1]+1
a = [r[x0:x1] for r in ink[y0:y1]]
h, w = len(a), len(a[0])
cols = int(round(rows * 2 * w / h))   # monospace cell is ~2x taller than wide
ch, cw = h/rows, w/cols
ramp = " .,:;ilxtcoa0O#@"             # letter-heavy density ramp, same style as before
COLOR = sys.argv[4] if len(sys.argv) > 4 else "#111111"   # wordmark (and mark if no 5th arg)
MARK = sys.argv[5] if len(sys.argv) > 5 else COLOR        # faded colour for the logo mark
# split mark from wordmark at the first fully empty source column
colink = [max(a[y][x] for y in range(h)) for x in range(w)]
x = 0
while colink[x] > 0.05: x += 1
split_col = int(x / cw) + 1
grid = []
for r in range(rows):
    row = []
    for c in range(cols):
        ya, yb = int(r*ch), max(int(r*ch)+1, int((r+1)*ch))
        xa, xb = int(c*cw), max(int(c*cw)+1, int((c+1)*cw))
        blk = [v for rr in a[ya:yb] for v in rr[xa:xb]]
        cov = sum(blk)/len(blk)
        i = min(len(ramp)-1, int(cov*len(ramp)*1.0))
        row.append(None if i == 0 else [ramp[i], MARK if c < split_col else COLOR])
    grid.append(row)
hdr = """// ASCII rendering of Bolna's full logo (mark + wordmark), generated from assets/logo-full.png
// (see scripts/gen-mascot.py). One flat brand-blue colour, shaded only by character
// density, so there is no colour banding. Each cell is [character, color] or
// null for blank.
export const MASCOT_GRID: Array<Array<[string, string] | null>> = [
"""
with open(out, "w") as f:
    f.write(hdr)
    for row in grid: f.write("  " + json.dumps(row, separators=(",",":")) + ",\n")
    f.write("];\n")
print(cols, rows)
for row in grid: print("".join(c[0] if c else " " for c in row))
