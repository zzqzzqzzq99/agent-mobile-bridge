"""Fallback desktop screenshot helper using Pillow ImageGrab.

Reads optional JSON arguments:
  python capture_screen.py <max_width> <quality>
or resizes raw JPEG bytes from stdin when called with:
  python capture_screen.py --resize <max_width> <quality>
Writes JPEG bytes to stdout.
"""
import io
import sys
from PIL import Image, ImageGrab


def main() -> int:
    if len(sys.argv) >= 4 and sys.argv[1] == "--resize":
        max_width = int(sys.argv[2])
        quality = int(sys.argv[3])
        raw = sys.stdin.buffer.read()
        img = Image.open(io.BytesIO(raw)).convert("RGB")
    else:
        max_width = int(sys.argv[1]) if len(sys.argv) >= 2 else 960
        quality = int(sys.argv[2]) if len(sys.argv) >= 3 else 65
        try:
            img = ImageGrab.grab(all_screens=False).convert("RGB")
        except Exception as exc:
            sys.stderr.write(f"ImageGrab failed: {exc}\n")
            return 1

    if max_width > 0 and img.width > max_width:
        ratio = max_width / float(img.width)
        new_height = max(1, int(img.height * ratio))
        img = img.resize((max_width, new_height), Image.Resampling.BILINEAR)

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=max(25, min(92, quality)), optimize=True)
    sys.stdout.buffer.write(buf.getvalue())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
