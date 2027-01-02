import Foundation
import Network
import Darwin

/// 手机端局域网 HTTP 流中继（零云服务器流量）：
/// 电视 DLNA 无法携带网盘所需的 Cookie / User-Agent / Referer，
/// 由 iOS 本地监听局域网随机端口，携带自定义请求头直连网盘 CDN 并透传 Range 给电视。
final class LocalStreamProxy {
    private let queue = DispatchQueue(label: "com.libretv.local-stream-proxy", qos: .userInitiated)
    private var listener: NWListener?
    private var port: UInt16 = 0
    private var relayPath: String = ""
    private var targetUrl: URL?
    private var fallbackContentType: String = "video/mp4"
    private var upstreamHeaders: [String: String] = [:]
    private var activeWorkers: [ObjectIdentifier: RelayWorker] = [:]
    private let maxConcurrentWorkers = 16

    func start(url: String, contentType: String, headers: [String: String]) async throws -> String {
        stop()
        guard let parsed = URL(string: url) else {
            throw DlnaError.unsupported("无效的上游媒体地址")
        }
        guard let lanIp = Self.getWiFiIPv4(), !lanIp.isEmpty else {
            throw DlnaError.unsupported("未获取到手机局域网 IP，请确认已连接 Wi-Fi")
        }

        let token = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        let ext: String
        let lowerCt = contentType.lowercased()
        if lowerCt.contains("matroska") {
            ext = ".mkv"
        } else if lowerCt.contains("mp2t") || lowerCt.contains("mpeg") {
            ext = ".ts"
        } else if lowerCt.contains("mpegurl") {
            ext = ".m3u8"
        } else {
            ext = ".mp4"
        }

        let newPath = "/r/\(token)\(ext)"
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true

        let nwListener = try NWListener(using: params, on: .any)
        let boundPort: UInt16 = try await withCheckedThrowingContinuation { cont in
            var resumed = false
            nwListener.stateUpdateHandler = { state in
                guard !resumed else { return }
                switch state {
                case .ready:
                    if let p = nwListener.port?.rawValue, p > 0 {
                        resumed = true
                        cont.resume(returning: p)
                    } else {
                        resumed = true
                        cont.resume(throwing: DlnaError.unsupported("本地中继监听端口无效"))
                    }
                case .failed(let err):
                    resumed = true
                    cont.resume(throwing: err)
                case .cancelled:
                    resumed = true
                    cont.resume(throwing: DlnaError.unsupported("本地中继启动已取消"))
                default:
                    break
                }
            }
            nwListener.newConnectionHandler = { [weak self] conn in
                self?.accept(connection: conn)
            }
            nwListener.start(queue: self.queue)
        }

        queue.sync {
            self.listener = nwListener
            self.port = boundPort
            self.relayPath = newPath
            self.targetUrl = parsed
            self.fallbackContentType = contentType.isEmpty ? "video/mp4" : contentType
            self.upstreamHeaders = headers
        }

        return "http://\(lanIp):\(boundPort)\(newPath)"
    }

    func stop() {
        queue.sync {
            self.listener?.cancel()
            self.listener = nil
            self.port = 0
            self.relayPath = ""
            self.targetUrl = nil
            self.upstreamHeaders = [:]
            let workers = Array(self.activeWorkers.values)
            self.activeWorkers.removeAll()
            for w in workers {
                w.cancel()
            }
        }
    }

    private func accept(connection: NWConnection) {
        guard let target = targetUrl, activeWorkers.count < maxConcurrentWorkers else {
            connection.cancel()
            return
        }
        let worker = RelayWorker(
            connection: connection,
            expectedPath: relayPath,
            targetUrl: target,
            fallbackContentType: fallbackContentType,
            upstreamHeaders: upstreamHeaders,
            queue: queue
        ) { [weak self] finished in
            self?.activeWorkers.removeValue(forKey: ObjectIdentifier(finished))
        }
        activeWorkers[ObjectIdentifier(worker)] = worker
        worker.start()
    }

    /// 读取手机 Wi-Fi（en0）的局域网 IPv4 地址；判空 ifa_addr 并跳过蜂窝/VPN 虚拟网卡（M7）
    static func getWiFiIPv4() -> String? {
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return nil }
        defer { freeifaddrs(ifaddr) }

        var fallbackIp: String?
        var ptr: UnsafeMutablePointer<ifaddrs>? = first
        while let current = ptr {
            let iface = current.pointee
            ptr = iface.ifa_next
            guard let addr = iface.ifa_addr else { continue }
            guard addr.pointee.sa_family == UInt8(AF_INET) else { continue }

            let name = String(cString: iface.ifa_name)
            if name.hasPrefix("pdp_ip") || name.hasPrefix("utun") || name.hasPrefix("awdl") || name.hasPrefix("llw") || name.hasPrefix("lo") {
                continue
            }

            var hostname = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(
                addr,
                socklen_t(addr.pointee.sa_len),
                &hostname,
                socklen_t(hostname.count),
                nil,
                0,
                NI_NUMERICHOST
            ) == 0 {
                let ip = String(cString: hostname)
                if ip != "127.0.0.1" && !ip.hasPrefix("169.254.") {
                    if name == "en0" {
                        return ip
                    }
                    if fallbackIp == nil {
                        fallbackIp = ip
                    }
                }
            }
        }
        return fallbackIp
    }
}

/// 单个电视 TCP 连接的流式转发器（URLSessionDataDelegate 边收边发，低内存占用）
private final class RelayWorker: NSObject, URLSessionDataDelegate {
    private let connection: NWConnection
    private let expectedPath: String
    private let targetUrl: URL
    private let fallbackContentType: String
    private let upstreamHeaders: [String: String]
    private let queue: DispatchQueue
    private let onFinish: (RelayWorker) -> Void

    private var requestBuffer = Data()
    private var session: URLSession?
    private var task: URLSessionDataTask?
    private var isHeadOnly = false
    private var closed = false
    private var isSuspended = false
    private var pendingBytes = 0
    private let highWatermark = 4 * 1024 * 1024
    private let lowWatermark = 1 * 1024 * 1024
    private let maxPendingBytes = 32 * 1024 * 1024

    init(
        connection: NWConnection,
        expectedPath: String,
        targetUrl: URL,
        fallbackContentType: String,
        upstreamHeaders: [String: String],
        queue: DispatchQueue,
        onFinish: @escaping (RelayWorker) -> Void
    ) {
        self.connection = connection
        self.expectedPath = expectedPath
        self.targetUrl = targetUrl
        self.fallbackContentType = fallbackContentType
        self.upstreamHeaders = upstreamHeaders
        self.queue = queue
        self.onFinish = onFinish
    }

    func start() {
        connection.stateUpdateHandler = { [weak self] state in
            if case .failed = state {
                self?.cancel()
            } else if case .cancelled = state {
                self?.cancel()
            }
        }
        connection.start(queue: queue)
        receiveHeader()
    }

    func cancel() {
        if closed { return }
        closed = true
        task?.cancel()
        task = nil
        session?.invalidateAndCancel()
        session = nil
        connection.cancel()
        onFinish(self)
    }

    private func receiveHeader() {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] data, _, isComplete, error in
            guard let self, !self.closed else { return }
            if let data, !data.isEmpty {
                self.requestBuffer.append(data)
                if let range = self.requestBuffer.range(of: Data("\r\n\r\n".utf8)) {
                    let headData = self.requestBuffer.subdata(in: 0..<range.lowerBound)
                    let text = String(data: headData, encoding: .utf8) ?? ""
                    self.handleHttpRequest(text)
                    return
                }
                if self.requestBuffer.count > 32_768 {
                    self.sendSimple(status: "431 Request Header Fields Too Large", body: "Too large")
                    return
                }
            }
            if isComplete || error != nil {
                self.cancel()
                return
            }
            self.receiveHeader()
        }
    }

    private func handleHttpRequest(_ text: String) {
        let lines = text.components(separatedBy: "\r\n")
        let first = lines.first ?? ""
        let parts = first.split(separator: " ")
        let method = parts.first.map { String($0).uppercased() } ?? "GET"
        var path = parts.count > 1 ? String(parts[1]) : ""
        if let qIdx = path.firstIndex(of: "?") {
            path = String(path[..<qIdx])
        }

        guard method == "GET" || method == "HEAD" else {
            sendSimple(status: "405 Method Not Allowed", body: "Method Not Allowed")
            return
        }
        guard path == expectedPath else {
            sendSimple(status: "404 Not Found", body: "Not Found")
            return
        }

        isHeadOnly = (method == "HEAD")

        var rangeHeader: String?
        for line in lines.dropFirst() {
            if let colon = line.firstIndex(of: ":") {
                let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                if name == "range" {
                    rangeHeader = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                }
            }
        }

        var req = URLRequest(url: targetUrl)
        req.httpMethod = isHeadOnly ? "HEAD" : "GET"
        req.cachePolicy = .reloadIgnoringLocalCacheData
        for (k, v) in upstreamHeaders {
            req.setValue(v, forHTTPHeaderField: k)
        }
        if let rangeHeader, !rangeHeader.isEmpty {
            req.setValue(rangeHeader, forHTTPHeaderField: "Range")
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 15
        cfg.timeoutIntervalForResource = 0
        cfg.httpShouldSetCookies = false
        let opQueue = OperationQueue()
        opQueue.underlyingQueue = queue
        opQueue.maxConcurrentOperationCount = 1
        let s = URLSession(configuration: cfg, delegate: self, delegateQueue: opQueue)
        self.session = s
        let dataTask = s.dataTask(with: req)
        self.task = dataTask
        dataTask.resume()
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        guard !closed, let httpRes = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            cancel()
            return
        }
        let code = httpRes.statusCode
        if code < 200 || code >= 400 {
            completionHandler(.cancel)
            sendSimple(status: "\(code) Upstream Error", body: "Upstream HTTP \(code)")
            return
        }

        let statusText = code == 206 ? "206 Partial Content" : "200 OK"
        let ct = (httpRes.value(forHTTPHeaderField: "Content-Type") ?? "").trimmingCharacters(in: .whitespaces)
        let effectiveCt = ct.isEmpty ? fallbackContentType : ct
        let cl = httpRes.value(forHTTPHeaderField: "Content-Length") ?? ""
        let cr = httpRes.value(forHTTPHeaderField: "Content-Range") ?? ""
        let ar = httpRes.value(forHTTPHeaderField: "Accept-Ranges") ?? (cr.isEmpty ? "bytes" : "bytes")

        var head = "HTTP/1.1 \(statusText)\r\n"
        head += "Content-Type: \(effectiveCt)\r\n"
        if !cr.isEmpty { head += "Content-Range: \(cr)\r\n" }
        if !cl.isEmpty { head += "Content-Length: \(cl)\r\n" }
        if !ar.isEmpty { head += "Accept-Ranges: \(ar)\r\n" }
        head += "transferMode.dlna.org: Streaming\r\n"
        head += "Connection: close\r\n"
        head += "Cache-Control: no-store\r\n\r\n"

        sendChunk(Data(head.utf8), finishAfter: isHeadOnly)
        completionHandler(isHeadOnly ? .cancel : .allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !closed, !isHeadOnly, !data.isEmpty else { return }
        if pendingBytes + data.count > maxPendingBytes {
            cancel()
            return
        }
        sendChunk(data, finishAfter: false)
        // 真实背压限流（H4）：待发数据超过高水位时暂停上游拉取，避免 4K 全速下载打爆缓冲断流
        if !isSuspended && pendingBytes >= highWatermark {
            isSuspended = true
            dataTask.suspend()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard !closed else { return }
        if isHeadOnly { return }
        connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self] _ in
            self?.cancel()
        })
    }

    private func sendChunk(_ data: Data, finishAfter: Bool) {
        pendingBytes += data.count
        let size = data.count
        connection.send(
            content: data,
            contentContext: finishAfter ? .finalMessage : .defaultMessage,
            isComplete: finishAfter,
            completion: .contentProcessed { [weak self] err in
                guard let self else { return }
                self.pendingBytes = max(0, self.pendingBytes - size)
                if err != nil || finishAfter {
                    self.cancel()
                    return
                }
                if self.isSuspended && self.pendingBytes <= self.lowWatermark {
                    self.isSuspended = false
                    self.task?.resume()
                }
            }
        )
    }

    private func sendSimple(status: String, body: String) {
        let payload = "HTTP/1.1 \(status)\r\nContent-Type: text/plain\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
        sendChunk(Data(payload.utf8), finishAfter: true)
    }
}
