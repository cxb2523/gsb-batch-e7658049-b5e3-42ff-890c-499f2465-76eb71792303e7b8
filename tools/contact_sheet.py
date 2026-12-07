# sheet2.py <stillsDir> <cols> <tileW> [startIdx] [endIdx] -> contact sheets sheetN.jpg beside the stills (labelled from filenames)
import sys, glob, os
from PIL import Image, ImageDraw, ImageFont
d, cols, tw = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
a = int(sys.argv[4]) if len(sys.argv) > 4 else 0
b = int(sys.argv[5]) if len(sys.argv) > 5 else 10**9
files = sorted(glob.glob(os.path.join(d, '[0-9]*.jpg')))[a:b]
th = tw * 9 // 16
font = ImageFont.truetype('/System/Library/Fonts/Helvetica.ttc', 15)
per = cols * int(os.environ.get("ROWS", 4))
for n, i in enumerate(range(0, len(files), per)):
    chunk = files[i:i + per]
    rows = (len(chunk) + cols - 1) // cols
    im = Image.new('RGB', (cols * tw, rows * (th + 20)), (24, 24, 24))
    dr = ImageDraw.Draw(im)
    for k, f in enumerate(chunk):
        t = Image.open(f).convert('RGB').resize((tw, th), Image.LANCZOS)
        x, y = (k % cols) * tw, (k // cols) * (th + 20)
        im.paste(t, (x, y + 20))
        dr.text((x + 4, y + 2), os.path.basename(f)[:-4], fill=(255, 220, 120), font=font)
    p = os.path.join(d, f'sheet{a}_{n}.jpg'); im.save(p, quality=85); print(p, im.size)
