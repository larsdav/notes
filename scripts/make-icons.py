# Generates the plain "notepad" icons in public/icons/ (run once; PNGs are committed).
from PIL import Image, ImageDraw
S = 1024
def draw(full_bleed):
    im = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    bg = (63, 127, 116, 255)
    if full_bleed: d.rectangle([0, 0, S, S], fill=bg)
    else: d.rounded_rectangle([0, 0, S - 1, S - 1], radius=220, fill=bg)
    k = 0.76 if full_bleed else 1.0
    c = S / 2
    def b(x0, y0, x1, y1): return [c + (x0 - c) * k, c + (y0 - c) * k, c + (x1 - c) * k, c + (y1 - c) * k]
    d.rounded_rectangle(b(262, 212, 762, 812), radius=int(56 * k), fill=(250, 248, 242, 255))
    for y in (372, 482, 592):
        d.rounded_rectangle(b(342, y, 682, y + 40), radius=int(20 * k), fill=(173, 201, 194, 255))
    d.rounded_rectangle(b(342, 702, 552, 742), radius=int(20 * k), fill=(173, 201, 194, 255))
    return im
base, mask = draw(False), draw(True)
mask.resize((180, 180), Image.LANCZOS).convert('RGB').save('public/icons/apple-touch-icon.png')
for n in (192, 512): base.resize((n, n), Image.LANCZOS).save(f'public/icons/icon-{n}.png')
mask.resize((512, 512), Image.LANCZOS).save('public/icons/maskable-512.png')
base.resize((32, 32), Image.LANCZOS).save('public/icons/favicon-32.png')
