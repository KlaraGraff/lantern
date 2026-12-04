// Asks the system which icon it shows for each given path and how far apart
// the pictures are. A path is an app bundle (the system's icon for it) or an
// image file (drawn as it is).
//
//   swift system-icon.swift <out-dir> <name>=<path> <name>=<path> ...
//
// Writes <name>-512.png for each, and prints one line per pair:
//   DIFF <a> <b> <mean absolute difference per channel at 512 px, 0-255>
import AppKit

let px = 512
func draw(_ image: NSImage) -> NSBitmapImageRep {
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  image.draw(in: NSRect(x: 0, y: 0, width: px, height: px))
  NSGraphicsContext.restoreGraphicsState()
  return rep
}

let args = CommandLine.arguments
var drawn: [(String, NSBitmapImageRep)] = []
for arg in args.dropFirst(2) {
  let parts = arg.split(separator: "=", maxSplits: 1).map(String.init)
  let image = parts[1].hasSuffix(".app") ? NSWorkspace.shared.icon(forFile: parts[1]) : NSImage(contentsOfFile: parts[1])!
  let rep = draw(image)
  try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: "\(args[1])/\(parts[0])-\(px).png"))
  drawn.append((parts[0], rep))
}
let n = px * px * 4
for i in 0..<drawn.count {
  for j in (i + 1)..<drawn.count {
    var sum = 0
    for k in 0..<n { sum += abs(Int(drawn[i].1.bitmapData![k]) - Int(drawn[j].1.bitmapData![k])) }
    print("DIFF \(drawn[i].0) \(drawn[j].0) \(String(format: "%.2f", Double(sum) / Double(n)))")
  }
}
