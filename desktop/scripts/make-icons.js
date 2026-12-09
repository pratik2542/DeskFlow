'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const assetsDir = path.resolve(__dirname, '..', 'assets');
const serverPublicDir = path.resolve(__dirname, '..', '..', 'server', 'public');
fs.mkdirSync(assetsDir, { recursive: true });
fs.mkdirSync(serverPublicDir, { recursive: true });

function createIcoFromPngs(pngBuffers) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const entries = [];
  let offset = 6 + count * 16;
  for (const { size, buf } of pngBuffers) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(buf.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += buf.length;
  }
  return Buffer.concat([header, ...entries, ...pngBuffers.map((p) => p.buf)]);
}

function createIcnsFromPngs(chunks) {
  // Apple ICNS container with PNG-compressed icon chunks (icp4..ic10)
  const body = [];
  for (const { type, buf } of chunks) {
    const hdr = Buffer.alloc(8);
    hdr.write(type, 0, 4, 'ascii');
    hdr.writeUInt32BE(8 + buf.length, 4);
    body.push(hdr, buf);
  }
  const totalLen = 8 + body.reduce((acc, b) => acc + b.length, 0);
  const fileHdr = Buffer.alloc(8);
  fileHdr.write('icns', 0, 4, 'ascii');
  fileHdr.writeUInt32BE(totalLen, 4);
  return Buffer.concat([fileHdr, ...body]);
}

if (process.platform === 'darwin') {
  const swiftScript = `
import AppKit
import CoreGraphics

let outDir = CommandLine.arguments[1]
let sizes = [16, 32, 48, 128, 256, 512, 1024]

for px in sizes {
  let s = CGFloat(px)
  let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px,
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
  )!
  NSGraphicsContext.saveGraphicsState()
  let ctx = NSGraphicsContext(bitmapImageRep: rep)!
  NSGraphicsContext.current = ctx
  let cg = ctx.cgContext
  cg.scaleBy(x: s / 1024.0, y: s / 1024.0)

  let rect = CGRect(x: 32, y: 32, width: 960, height: 960)
  let bgPath = CGPath(roundedRect: rect, cornerWidth: 215, cornerHeight: 215, transform: nil)
  cg.saveGState()
  cg.addPath(bgPath)
  cg.clip()
  let cs = CGColorSpaceCreateDeviceRGB()
  let colors = [
    CGColor(red: 0.96, green: 0.25, blue: 0.37, alpha: 1.0),
    CGColor(red: 0.72, green: 0.07, blue: 0.24, alpha: 1.0)
  ] as CFArray
  let grad = CGGradient(colorsSpace: cs, colors: colors, locations: [0.0, 1.0])!
  cg.drawLinearGradient(grad, start: CGPoint(x: 0, y: 1024), end: CGPoint(x: 1024, y: 0), options: [])
  cg.restoreGState()

  cg.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
  cg.setLineWidth(52)
  cg.setLineCap(.round)
  cg.setLineJoin(.round)
  let monRect = CGRect(x: 184, y: 352, width: 656, height: 436)
  let monPath = CGPath(roundedRect: monRect, cornerWidth: 56, cornerHeight: 56, transform: nil)
  cg.addPath(monPath)
  cg.strokePath()

  cg.move(to: CGPoint(x: 512, y: 352))
  cg.addLine(to: CGPoint(x: 512, y: 240))
  cg.move(to: CGPoint(x: 368, y: 240))
  cg.addLine(to: CGPoint(x: 656, y: 240))
  cg.strokePath()

  cg.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
  cg.move(to: CGPoint(x: 444, y: 660))
  cg.addLine(to: CGPoint(x: 632, y: 570))
  cg.addLine(to: CGPoint(x: 444, y: 480))
  cg.closePath()
  cg.fillPath()

  NSGraphicsContext.restoreGraphicsState()
  let png = rep.representation(using: .png, properties: [:])!
  try png.write(to: URL(fileURLWithPath: "\\(outDir)/icon-\\(px).png"))
}
`;

  const tmpDir = '/tmp/deskflow-icons';
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmpSwift = path.join(tmpDir, 'render.swift');
  fs.writeFileSync(tmpSwift, swiftScript);
  execFileSync('swift', ['-module-cache-path', '/tmp/deskflow-swift-cache', tmpSwift, tmpDir], {
    stdio: 'inherit',
  });

  const readPx = (px) => fs.readFileSync(path.join(tmpDir, `icon-${px}.png`));
  fs.writeFileSync(path.join(assetsDir, 'icon.png'), readPx(1024));

  // Create icon.icns
  const icns = createIcnsFromPngs([
    { type: 'icp4', buf: readPx(16) },
    { type: 'icp5', buf: readPx(32) },
    { type: 'ic07', buf: readPx(128) },
    { type: 'ic08', buf: readPx(256) },
    { type: 'ic09', buf: readPx(512) },
    { type: 'ic10', buf: readPx(1024) },
  ]);
  fs.writeFileSync(path.join(assetsDir, 'icon.icns'), icns);

  // Create icon.ico
  const ico = createIcoFromPngs([
    { size: 16, buf: readPx(16) },
    { size: 32, buf: readPx(32) },
    { size: 48, buf: readPx(48) },
    { size: 256, buf: readPx(256) },
  ]);
  fs.writeFileSync(path.join(assetsDir, 'icon.ico'), ico);

  // Create PWA icons (192x192 & 512x512)
  const pwa192 = '/tmp/deskflow-icons/icon-192.png';
  execFileSync('sips', ['-z', '192', '192', path.join(assetsDir, 'icon.png'), '--out', pwa192], { stdio: 'ignore' });
  fs.copyFileSync(pwa192, path.join(serverPublicDir, 'icon-192.png'));
  fs.writeFileSync(path.join(serverPublicDir, 'icon-512.png'), readPx(512));

  console.log('[DeskFlow] Generated icon.png, icon.icns, icon.ico, and PWA icons');
}
