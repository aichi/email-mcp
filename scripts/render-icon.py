"""Render our path-only SVG into upload PNG and browser ICO. Requires Pillow.

Run from the repository root: python3 scripts/render-icon.py
The small renderer supports only the M/C paths used by this original icon.
"""
from pathlib import Path
import re
import xml.etree.ElementTree as ET
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parent.parent
assets = root / "hosted" / "public"
svg = ET.parse(assets / "icon.svg").getroot()
ns = {"s": "http://www.w3.org/2000/svg"}
scale = 4
image = Image.new("RGBA", (512 * scale, 512 * scale), (0, 0, 0, 0))
draw = ImageDraw.Draw(image)
rect = svg.find("s:rect", ns)
draw.rounded_rectangle((0, 0, 512 * scale - 1, 512 * scale - 1), radius=int(rect.attrib["rx"]) * scale, fill=rect.attrib["fill"])
group = svg.find("s:g", ns)
for path in group.findall("s:path", ns):
    tokens = re.findall(r"[MC]|-?\d+(?:\.\d+)?", path.attrib["d"])
    points = []
    i = 0
    while i < len(tokens):
        command = tokens[i]
        i += 1
        if command == "M":
            points.append((float(tokens[i]), float(tokens[i + 1])))
            i += 2
        elif command == "C":
            p0 = points[-1]
            p1, p2, p3 = [(float(tokens[i + n]), float(tokens[i + n + 1])) for n in (0, 2, 4)]
            for step in range(1, 81):
                t = step / 80
                points.append(tuple((1-t)**3*p0[k] + 3*(1-t)**2*t*p1[k] + 3*(1-t)*t*t*p2[k] + t**3*p3[k] for k in (0, 1)))
            i += 6
        else:
            raise ValueError("Unsupported SVG command")
    width = int(path.attrib["stroke-width"]) * scale
    coords = [(round(x * scale), round(y * scale)) for x, y in points]
    draw.line(coords, fill=group.attrib["stroke"], width=width, joint="curve")
    for x, y in coords:
        r = width / 2
        draw.ellipse((x-r, y-r, x+r, y+r), fill=group.attrib["stroke"])
image = image.resize((512, 512), Image.Resampling.LANCZOS)
image.save(assets / "icon.png", optimize=True)
image.save(assets / "favicon.ico", sizes=[(16, 16), (32, 32), (48, 48), (64, 64)])
print("Rendered icon.png (512x512) and favicon.ico from icon.svg")
