#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = resolve(__dirname, '..')
const iconsDir = resolve(root, 'apps/desktop/src-tauri/icons')

// Render supersampled (4x) Swiss-minimalist Design D icons via Pillow so curves are razor-sharp.
const pyScript = `
import io, os, struct, sys
from PIL import Image, ImageDraw, ImageFilter

out_dir = sys.argv[1]

def render_icon(size, mac_padding=True):
    scale = 4
    s = size * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))

    if mac_padding:
        pad = round(s * 0.09)
        box_size = s - pad * 2
        radius = round(box_size * 0.225)
        # Subtle ambient shadow under macOS squircle
        shadow = Image.new("RGBA", (s, s), (0, 0, 0, 0))
        sd = ImageDraw.Draw(shadow)
        sd.rounded_rectangle(
            [pad, pad + round(s * 0.014), pad + box_size, pad + box_size + round(s * 0.014)],
            radius=radius,
            fill=(0, 0, 0, 56),
        )
        shadow = shadow.filter(ImageFilter.GaussianBlur(radius=max(1, round(s * 0.018))))
        img = Image.alpha_composite(img, shadow)
    else:
        pad = round(s * 0.03)
        box_size = s - pad * 2
        radius = round(box_size * 0.24)

    base = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(base)
    # Matte carbon-black surface (#0E0F12) with subtle opaque inner rim for dark dock legibility
    d.rounded_rectangle([pad, pad, pad + box_size, pad + box_size], radius=radius, fill=(14, 15, 18, 255))
    if size >= 64:
        rim_inset = max(2, round(s * 0.005))
        rim_w = max(1, round(s * 0.003))
        d.rounded_rectangle(
            [pad + rim_inset, pad + rim_inset, pad + box_size - rim_inset, pad + box_size - rim_inset],
            radius=max(1, radius - rim_inset),
            outline=(38, 40, 48, 255),
            width=rim_w,
        )

    # Design D glyph mapped from 24x24 canonical grid into centered 74% of squircle
    glyph_span = box_size * 0.74
    origin = pad + (box_size - glyph_span) / 2.0
    u = glyph_span / 24.0
    fg = (245, 245, 245, 255)

    def rect_pill(x, y, w, h):
        x0 = origin + x * u
        y0 = origin + y * u
        x1 = origin + (x + w) * u
        y1 = origin + (y + h) * u
        r = (h * u) / 2.0
        d.rounded_rectangle([x0, y0, x1, y1], radius=r, fill=fg)

    # Upper offset capsule
    rect_pill(3.4, 9.8, 12.6, 3.6)
    # Lower offset capsule
    rect_pill(7.8, 15.4, 12.6, 3.6)
    # Upper-right circular focal dot
    cx = origin + 18.6 * u
    cy = origin + 6.8 * u
    cr = 1.9 * u
    d.ellipse([cx - cr, cy - cr, cx + cr, cy + cr], fill=fg)

    img = Image.alpha_composite(img, base)
    return img.resize((size, size), Image.Resampling.LANCZOS)

# 1. PNG targets for Tauri
png_targets = [
    ("32x32.png", 32, False),
    ("128x128.png", 128, True),
    ("128x128@2x.png", 256, True),
    ("icon.png", 512, True),
]
for fname, sz, mac_pad in png_targets:
    im = render_icon(sz, mac_padding=mac_pad)
    im.save(os.path.join(out_dir, fname), format="PNG", optimize=True)

# 2. Windows multi-size .ico (full-bleed squircle for crisp small sizes)
ico_base = render_icon(256, mac_padding=False)
ico_base.save(
    os.path.join(out_dir, "icon.ico"),
    format="ICO",
    sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
)

# 3. macOS .icns with standard PNG-encoded chunks (16..1024)
icns_entries = [
    (b"icp4", 16),
    (b"icp5", 32),
    (b"icp6", 64),
    (b"ic07", 128),
    (b"ic08", 256),
    (b"ic09", 512),
    (b"ic10", 1024),
]
chunks = []
for ostype, sz in icns_entries:
    buf = io.BytesIO()
    render_icon(sz, mac_padding=(sz >= 64)).save(buf, format="PNG", optimize=True)
    payload = buf.getvalue()
    chunks.append(ostype + struct.pack(">I", 8 + len(payload)) + payload)

body = b"".join(chunks)
icns_bytes = b"icns" + struct.pack(">I", 8 + len(body)) + body
with open(os.path.join(out_dir, "icon.icns"), "wb") as f:
    f.write(icns_bytes)

print("Generated Tauri icons in", out_dir)
`

execFileSync('python3', ['-c', pyScript, iconsDir], { stdio: 'inherit' })
