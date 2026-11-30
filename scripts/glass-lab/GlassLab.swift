import SwiftUI
import WebKit

let args = ProcessInfo.processInfo.arguments
func arg(_ k: String) -> String? {
  args.first { $0.hasPrefix(k + "=") }.map { String($0.dropFirst(k.count + 1)) }
}

@main struct GlassLab: App {
  var body: some Scene { WindowGroup { Root() } }
}

struct Backdrop: View {
  var body: some View {
    let name = arg("scene") ?? "shelf"
    let img = UIImage(contentsOfFile: Bundle.main.path(forResource: name, ofType: "png")!)!
    return GeometryReader { g in
      Image(uiImage: img).resizable().aspectRatio(contentMode: .fill)
        .frame(width: g.size.width, height: g.size.height).clipped()
    }.ignoresSafeArea()
  }
}

struct Web: UIViewRepresentable {
  func makeUIView(context: Context) -> WKWebView {
    let cfg = WKWebViewConfiguration()
    let params = args.filter { $0.contains("=") }.map { a -> String in
      let p = a.split(separator: "=", maxSplits: 1).map(String.init)
      return "\"\(p[0])\":\"\(p[1])\""
    }.joined(separator: ",")
    cfg.userContentController.addUserScript(WKUserScript(
      source: "window.LAB={\(params)};", injectionTime: .atDocumentStart, forMainFrameOnly: true))
    let v = WKWebView(frame: .zero, configuration: cfg)
    v.scrollView.contentInsetAdjustmentBehavior = .never
    v.isOpaque = false
    let dir = Bundle.main.bundleURL
    v.loadFileURL(dir.appendingPathComponent("glass.html"), allowingReadAccessTo: dir)
    return v
  }
  func updateUIView(_ v: WKWebView, context: Context) {}
}

struct Root: View {
  var body: some View {
    if arg("mode") == "web" {
      Web().ignoresSafeArea()
    } else {
      TabView {
        Tab("首页", systemImage: "house") { Backdrop() }
        Tab("学习", systemImage: "rectangle.stack") { Backdrop() }
        Tab("笔记", systemImage: "highlighter") { Backdrop() }
        Tab("问答", systemImage: "bubble.left.and.bubble.right") { Backdrop() }
        Tab(role: .search) { Backdrop() }
      }.tint(Color(red: 0.706, green: 0.337, blue: 0.122))
    }
  }
}
