from pathlib import Path
from PIL import Image, ImageOps, ImageDraw

root = Path(r"D:\Automation-Ecosystem\tmp\pdfs\render")
for prefix in ("journey", "closeout"):
    files = sorted(p for p in root.glob(prefix + "-*.png") if p.stem.rsplit("-", 1)[-1].isdigit())
    thumbs = []
    for path in files:
        image = Image.open(path).convert("RGB")
        image.thumbnail((370, 520))
        tile = Image.new("RGB", (390, 555), "#dce2ec")
        tile.paste(image, ((390-image.width)//2, 8))
        ImageDraw.Draw(tile).text((12, 535), path.stem, fill="#111827")
        thumbs.append(tile)
    cols = 4
    rows = (len(thumbs) + cols - 1) // cols
    sheet = Image.new("RGB", (cols*390, rows*555), "#778399")
    for i, tile in enumerate(thumbs):
        sheet.paste(tile, ((i % cols)*390, (i // cols)*555))
    sheet.save(root / (prefix + "-contact.png"))
    print(prefix, len(files), "pages", sheet.size)
