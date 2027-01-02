import SwiftUI
import WebKit

private let bridgeBootstrapScript = """
(function() {
  if (window.libretvCast && typeof window.libretvCast.request === 'function') return;
  window.libretvCast = {
    request: function(payload) {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.libretvCast) {
        window.webkit.messageHandlers.libretvCast.postMessage(String(payload));
      }
    }
  };
})();
"""

private let themeObserverScript = """
(function() {
  function report() {
    try {
      var dark = document.documentElement.classList.contains('dark');
      if (window.libretvCast && window.libretvCast.request) {
        window.libretvCast.request(JSON.stringify({ id: 'theme', method: 'setTheme', params: { theme: dark ? 'dark' : 'light' } }));
      }
    } catch (e) {}
  }
  report();
  if (!window.__libretvThemeObserved) {
    window.__libretvThemeObserved = true;
    new MutationObserver(report).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  }
})();
"""

struct WebViewContainer: UIViewRepresentable {
    let serverUrl: String
    let launchToken: Int
    @ObservedObject var castController: CastController
    @Binding var isDarkTheme: Bool
    @Binding var loadProgress: Double
    @Binding var isLoading: Bool

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIView(context: Context) -> WKWebView {
        let contentController = WKUserContentController()
        contentController.add(context.coordinator, name: "libretvCast")
        contentController.addUserScript(
            WKUserScript(source: bridgeBootstrapScript, injectionTime: .atDocumentStart, forMainFrameOnly: false)
        )
        contentController.addUserScript(
            WKUserScript(source: themeObserverScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true)
        )

        let config = WKWebViewConfiguration()
        config.userContentController = contentController
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsAirPlayForMediaPlayback = true
        config.allowsPictureInPictureMediaPlayback = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.contentInsetAdjustmentBehavior = .never

        context.coordinator.attach(webView: webView)

        if let url = URL(string: "\(serverUrl)/?_t=\(launchToken)") {
            webView.load(URLRequest(url: url))
        }
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        context.coordinator.parent = self
    }

    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        coordinator.detach()
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "libretvCast")
    }

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
        var parent: WebViewContainer
        private weak var webView: WKWebView?
        private var progressObs: NSKeyValueObservation?
        private var loadingObs: NSKeyValueObservation?

        init(_ parent: WebViewContainer) {
            self.parent = parent
        }

        func attach(webView: WKWebView) {
            self.webView = webView
            progressObs = webView.observe(\.estimatedProgress, options: [.new]) { [weak self] wv, _ in
                DispatchQueue.main.async {
                    self?.parent.loadProgress = wv.estimatedProgress
                }
            }
            loadingObs = webView.observe(\.isLoading, options: [.new]) { [weak self] wv, _ in
                DispatchQueue.main.async {
                    self?.parent.isLoading = wv.isLoading
                }
            }
        }

        func detach() {
            progressObs?.invalidate()
            loadingObs?.invalidate()
            progressObs = nil
            loadingObs = nil
            let controller = parent.castController
            Task { @MainActor in
                await controller.stop()
            }
        }

        // MARK: - Navigation Guard

        private func isAllowedUrl(_ url: URL) -> Bool {
            let str = url.absoluteString
            if str.hasPrefix("about:") || str.hasPrefix("blob:") {
                return true
            }
            let base = parent.serverUrl
            return str == base ||
                str.hasPrefix(base + "/") ||
                str.hasPrefix(base + "?") ||
                str.hasPrefix(base + "#")
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.allow)
                return
            }
            if isAllowedUrl(url) {
                decisionHandler(.allow)
                return
            }
            if navigationAction.targetFrame?.isMainFrame == true {
                UIApplication.shared.open(url)
            }
            decisionHandler(.cancel)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            webView.evaluateJavaScript(themeObserverScript, completionHandler: nil)
        }

        // MARK: - JS Bridge

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "libretvCast",
                  let raw = message.body as? String,
                  let data = raw.data(using: .utf8),
                  let req = try? JSONDecoder().decode(BridgeRequest.self, from: data) else {
                return
            }
            Task { @MainActor in
                await self.handleBridgeRequest(req)
            }
        }

        @MainActor
        private func handleBridgeRequest(_ req: BridgeRequest) async {
            let controller = parent.castController
            do {
                let payloadJson: String
                switch req.method {
                case "setTheme":
                    let dark = (req.params?.theme ?? "dark") != "light"
                    withAnimation(.easeInOut(duration: 0.22)) {
                        parent.isDarkTheme = dark
                    }
                    payloadJson = "{}"

                case "discover":
                    let list = await controller.discover()
                    payloadJson = encodeJson(DiscoverResult(devices: list))

                case "play":
                    guard let params = req.params,
                          let deviceId = params.deviceId, !deviceId.isEmpty,
                          let url = params.url, !url.isEmpty else {
                        throw DlnaError.unsupported("缺少投屏参数")
                    }
                    let isHttp = url.hasPrefix("http://") || url.hasPrefix("https://")
                    let isCloudCast = url.contains("/api/cast/stream?")
                    let isAllowedPanCdn: Bool = {
                        guard let host = URL(string: url)?.host?.lowercased(), url.hasPrefix("https://") else {
                            return false
                        }
                        return host.hasSuffix(".quark.cn")
                            || host.hasSuffix(".uc.cn")
                            || host.hasSuffix(".ucweb.com")
                            || host.hasSuffix(".115.com")
                            || host.hasSuffix(".115cdn.net")
                            || host.hasSuffix(".115cdn.com")
                    }()
                    guard isHttp, (isCloudCast || isAllowedPanCdn) else {
                        throw DlnaError.unsupported("无效的投屏地址")
                    }
                    let result = try await controller.play(
                        deviceId: deviceId,
                        url: url,
                        title: params.title ?? "LibreTV",
                        contentType: params.contentType ?? "video/mpeg",
                        protocolInfo: params.protocolInfo ?? "http-get:*:video/mpeg:*",
                        mode: params.mode ?? "auto",
                        headers: params.headers
                    )
                    payloadJson = encodeJson(result)

                case "stop":
                    await controller.stop()
                    payloadJson = "{}"

                case "pause":
                    try await controller.pause()
                    payloadJson = "{}"

                case "resume":
                    try await controller.resume()
                    payloadJson = "{}"

                case "seek":
                    try await controller.seek(seconds: Int(req.params?.seconds ?? 0))
                    payloadJson = "{}"

                case "getPosition":
                    let pos = try await controller.getPosition()
                    payloadJson = encodeJson(pos)

                case "getVolume":
                    let vol = try await controller.getVolume()
                    payloadJson = encodeJson(vol)

                case "setVolume":
                    try await controller.setVolume(Int((req.params?.volume ?? 0).rounded()))
                    payloadJson = "{}"

                case "setMute":
                    try await controller.setMute(req.params?.muted ?? false)
                    payloadJson = "{}"

                default:
                    throw DlnaError.unsupported("不支持的投屏操作：\(req.method)")
                }
                respond(id: req.id, ok: true, payload: payloadJson)
            } catch {
                let errJson = encodeJson(BridgeErrorPayload(error: error.localizedDescription))
                respond(id: req.id, ok: false, payload: errJson)
            }
        }

        private func encodeJson<T: Encodable>(_ value: T) -> String {
            guard let data = try? JSONEncoder().encode(value),
                  let str = String(data: data, encoding: .utf8) else {
                return "{}"
            }
            return str
        }

        @MainActor
        private func respond(id: String, ok: Bool, payload: String) {
            guard let webView else { return }
            let idJson = encodeJson(id)
            let payloadJs = encodeJson(payload)
            let script = "window.__libretvCastResponse && window.__libretvCastResponse(\(idJson), \(ok ? "true" : "false"), \(payloadJs));"
            webView.evaluateJavaScript(script, completionHandler: nil)
        }
    }
}
