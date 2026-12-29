#!/usr/bin/env node
/**
 * Generate Tauri macOS (.icns), Windows (.ico), and PNG app icons from the canonical
 * Logo 01 vector master (`assets/brand/logo.svg`).
 *
 * Uses headless Chromium (via @playwright/test) to rasterize SVG gradients, translucent
 * glass curves, specular highlights, and ambient shadows at 1024x1024 with full fidelity,
 * then uses Pillow to downsample (Lanczos) and package .png / .ico / .icns cleanly.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = resolve(__dirname, '..')
const svgPath = resolve(root, 'assets/brand/logo.svg')
const iconsDir = resolve(root, 'apps/desktop/src-tauri/icons')

const svgSource = readFileSync(svgPath, 'utf8')
const tmpDir = mkdtempSync(join(tmpdir(), 'sagent-icon-gen-'))
const master1024 = join(tmpDir, 'master-1024.png')
const masterFullBleed = join(tmpDir, 'master-fullbleed-512.png')
const systemChrome = [
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((p) => existsSync(p))

try {
  const browser = await chromium.launch(
    systemChrome ? { executablePath: systemChrome } : undefined,
  )
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 1024 }, deviceScaleFactor: 1 })
    await page.setContent(
      `<!doctype html><html><body style="margin:0;padding:0;background:transparent;overflow:hidden;">${svgSource}</body></html>`,
    )
    await page.screenshot({ path: master1024, omitBackground: true })

    // Full-bleed cropped squircle for small 16-32px favicon/ico legibility
    await page.setViewportSize({ width: 512, height: 512 })
    const fullBleedSvg = svgSource
      .replace('viewBox="0 0 1024 1024"', 'viewBox="86 86 852 852"')
      .replace('filter="url(#squircleShadow)"', '')
    await page.setContent(
      `<!doctype html><html><body style="margin:0;padding:0;background:transparent;overflow:hidden;">${fullBleedSvg}</body></html>`,
    )
    await page.screenshot({ path: masterFullBleed, omitBackground: true })
  } finally {
    await browser.close()
  }

  const pyScript = `
import io, os, struct, sys
from PIL import Image

master_path, bleed_path, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
master = Image.open(master_path).convert("RGBA")
bleed = Image.open(bleed_path).convert("RGBA")

def render(sz, mac_padding=True):
    src = master if mac_padding else bleed
    return src.resize((sz, sz), Image.Resampling.LANCZOS)

# 1. PNG targets for Tauri
for fname, sz, mac_pad in [
    ("32x32.png", 32, False),
    ("128x128.png", 128, True),
    ("128x128@2x.png", 256, True),
    ("icon.png", 512, True),
]:
    render(sz, mac_pad).save(os.path.join(out_dir, fname), format="PNG", optimize=True)

# 2. Windows multi-size .ico
render(256, False).save(
    os.path.join(out_dir, "icon.ico"),
    format="ICO",
    sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
)

# 3. macOS .icns with PNG chunks (16..1024)
chunks = []
for ostype, sz in [
    (b"icp4", 16),
    (b"icp5", 32),
    (b"icp6", 64),
    (b"ic07", 128),
    (b"ic08", 256),
    (b"ic09", 512),
    (b"ic10", 1024),
]:
    buf = io.BytesIO()
    render(sz, sz >= 64).save(buf, format="PNG", optimize=True)
    payload = buf.getvalue()
    chunks.append(ostype + struct.pack(">I", 8 + len(payload)) + payload)

body = b"".join(chunks)
with open(os.path.join(out_dir, "icon.icns"), "wb") as f:
    f.write(b"icns" + struct.pack(">I", 8 + len(body)) + body)

print("Generated Logo 01 Tauri icons in", out_dir)
`
  const pyFile = join(tmpDir, 'pack.py')
  writeFileSync(pyFile, pyScript)
  execFileSync('python3', [pyFile, master1024, masterFullBleed, iconsDir], { stdio: 'inherit' })
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}
