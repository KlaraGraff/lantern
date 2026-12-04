// Asks the system which icon it shows for an app bundle, and how far that is
// from a plain .icns drawn at the same size.
//
//   swift system-icon.swift <App.app> <icon.icns> <out-dir>
//
// Writes system-<px>.png and icns-<px>.png, and prints one line per size:
//   DIFF <px> <mean absolute difference per channel, 0-255>
import AppKit

func draw(_ image: NSImage, _ px: Int) -> NSBitmapImageRep {
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  image.draw(in: NSRect(x: 0, y: 0, width: px, height: px))
  NSGraphicsContext.restoreGraphicsState()
  return rep
}

let args = CommandLine.arguments
let system = NSWorkspace.shared.icon(forFile: args[1])
let icns = NSImage(contentsOfFile: args[2])!
for px in [512, 128, 32] {
  let a = draw(system, px), b = draw(icns, px)
  try! a.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: "\(args[3])/system-\(px).png"))
  try! b.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: "\(args[3])/icns-\(px).png"))
  var sum = 0
  let n = px * px * 4
  for i in 0..<n { sum += abs(Int(a.bitmapData![i]) - Int(b.bitmapData![i])) }
  print("DIFF \(px) \(String(format: "%.2f", Double(sum) / Double(n)))")
}
