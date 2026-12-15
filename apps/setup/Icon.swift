import AppKit

let dir = URL(fileURLWithPath: CommandLine.arguments[1])
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = size * scale
        let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)!
        let ratio = CGFloat(pixels) / 1024
        NSGraphicsContext.current!.cgContext.scaleBy(x: ratio, y: ratio)
        let tile = NSBezierPath(roundedRect: CGRect(x: 96,y: 96,width: 832,height: 832), xRadius: 188, yRadius: 188)
        let top = NSColor(srgbRed: 0.44, green: 0.46, blue: 1, alpha: 1)
        let base = NSColor(srgbRed: 0.21, green: 0.11, blue: 0.63, alpha: 1)
        NSGradient(starting: base, ending: top)!.draw(in: tile, angle: 75)
        let block = NSBezierPath(roundedRect: CGRect(x: 0,y: 0,width: 214,height: 214), xRadius: 44, yRadius: 44)
        for (x,y) in [(264,264),(264,517),(517,264),(550,550)] {
            NSGraphicsContext.saveGraphicsState()
            let context = NSGraphicsContext.current!.cgContext
            context.translateBy(x: CGFloat(x+107),y: CGFloat(y+107))
            if x == 550 { context.rotate(by: -.pi/14) }
            context.translateBy(x: -107,y: -107)
            (x == 550 ? NSColor(srgbRed: 0.47,green: 1,blue: 0.86,alpha: 1) : NSColor.white).setFill()
            block.fill()
            NSGraphicsContext.restoreGraphicsState()
        }
        NSGraphicsContext.restoreGraphicsState()
        let name = "icon_\(size)x\(size)" + (scale == 1 ? "" : "@2x") + ".png"
        try bitmap.representation(using: .png, properties: [:])!.write(to: dir.appendingPathComponent(name))
    }
}
