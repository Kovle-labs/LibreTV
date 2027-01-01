import Foundation
import Darwin

/// 免组播权限的局域网 DLNA 电视发现：
/// - 免费 Apple ID 无法申请 `com.apple.developer.networking.multicast` 权限，
///   iOS 会拦截发往 `239.255.255.250` 的 UDP 组播；
/// - 但 **UDP 单播** 发往同网段每个 IP 的 1900 端口不受组播权限限制（只需本地网络权限），
///   绝大多数 DLNA 电视收到单播 M-SEARCH 都会正常回包 LOCATION；
/// - 同时兼容已申请组播权限的环境（顺带发一次组播，若被系统拒绝静默忽略），
///   并将发现的设备缓存到 UserDefaults，下次秒出列表。
enum DlnaDiscovery {
    private static let cacheKey = "libretv_cached_dlna_devices_v1"

    static func loadCachedDevices() -> [CastDevice] {
        guard let data = UserDefaults.standard.data(forKey: cacheKey),
              let list = try? JSONDecoder().decode([CastDevice].self, from: data) else {
            return []
        }
        return list
    }

    static func saveCachedDevices(_ devices: [CastDevice]) {
        if let data = try? JSONEncoder().encode(devices) {
            UserDefaults.standard.set(data, forKey: cacheKey)
        }
    }

    static func discover(timeoutSeconds: Double = 2.4) async -> [CastDevice] {
        let locations = await scanSsdpLocations(timeoutSeconds: timeoutSeconds)
        var resolved: [CastDevice] = []
        var seenIds = Set<String>()

        await withTaskGroup(of: CastDevice?.self) { group in
            for loc in locations {
                group.addTask {
                    await resolveDevice(location: loc)
                }
            }
            for await device in group {
                if let device, !seenIds.contains(device.id) {
                    seenIds.insert(device.id)
                    resolved.append(device)
                }
            }
        }

        // 合并历史缓存/手动添加的设备（验证依然在线后保留）
        let cached = loadCachedDevices()
        await withTaskGroup(of: CastDevice?.self) { group in
            for old in cached where !seenIds.contains(old.id) {
                group.addTask {
                    await resolveDevice(location: old.location)
                }
            }
            for await device in group {
                if let device, !seenIds.contains(device.id) {
                    seenIds.insert(device.id)
                    resolved.append(device)
                }
            }
        }

        if !resolved.isEmpty {
            saveCachedDevices(resolved)
        }
        return resolved.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    /// 手动添加电视：支持直接填描述 XML 地址（http://ip:port/...）或仅填电视 IP（自动探测常见 UPnP 端口）
    static func probeManualTarget(_ rawInput: String) async -> CastDevice? {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") {
            if let device = await resolveDevice(location: trimmed) {
                var cached = loadCachedDevices().filter { $0.id != device.id }
                cached.insert(device, at: 0)
                saveCachedDevices(cached)
                return device
            }
            return nil
        }

        // 仅输入 IP 时：先向该 IP:1900 发单播 M-SEARCH
        let locs = await scanSsdpLocations(timeoutSeconds: 1.5, singleTargetIP: trimmed)
        for loc in locs {
            if let device = await resolveDevice(location: loc) {
                var cached = loadCachedDevices().filter { $0.id != device.id }
                cached.insert(device, at: 0)
                saveCachedDevices(cached)
                return device
            }
        }
        return nil
    }

    // MARK: - UDP SSDP Scan (Unicast Sweep + Best-Effort Multicast)

    private static func scanSsdpLocations(timeoutSeconds: Double, singleTargetIP: String? = nil) async -> [String] {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let found = performUdpScan(timeoutSeconds: timeoutSeconds, singleTargetIP: singleTargetIP)
                continuation.resume(returning: found)
            }
        }
    }

    private static func performUdpScan(timeoutSeconds: Double, singleTargetIP: String?) -> [String] {
        let sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard sock >= 0 else { return [] }
        defer { close(sock) }

        var reuse: Int32 = 1
        setsockopt(sock, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))

        // 非阻塞模式 + select 轮询接收
        let flags = fcntl(sock, F_GETFL, 0)
        _ = fcntl(sock, F_SETFL, flags | O_NONBLOCK)

        var bindAddr = sockaddr_in()
        bindAddr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        bindAddr.sin_family = sa_family_t(AF_INET)
        bindAddr.sin_port = 0
        bindAddr.sin_addr.s_addr = INADDR_ANY.bigEndian
        let bindRes = withUnsafePointer(to: &bindAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(sock, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindRes == 0 else { return [] }

        let searchTargets = [
            "urn:schemas-upnp-org:device:MediaRenderer:1",
            "urn:schemas-upnp-org:service:AVTransport:1"
        ]

        let targets: [String]
        if let single = singleTargetIP {
            targets = [single]
        } else {
            var list: [String] = ["239.255.255.250"]
            if let localIP = getWifiIPv4() {
                let parts = localIP.split(separator: ".")
                if parts.count == 4 {
                    let prefix = "\(parts[0]).\(parts[1]).\(parts[2])."
                    for host in 1...254 {
                        let ip = "\(prefix)\(host)"
                        if ip != localIP {
                            list.append(ip)
                        }
                    }
                }
            }
            targets = list
        }

        func sendSweep() {
            for st in searchTargets {
                let payload = [
                    "M-SEARCH * HTTP/1.1",
                    "HOST: 239.255.255.250:1900",
                    "MAN: \"ssdp:discover\"",
                    "MX: 2",
                    "ST: \(st)",
                    "",
                    ""
                ].joined(separator: "\r\n")
                guard let data = payload.data(using: .utf8) else { continue }
                data.withUnsafeBytes { rawBuf in
                    guard let basePtr = rawBuf.baseAddress else { return }
                    for ip in targets {
                        var addr = sockaddr_in()
                        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
                        addr.sin_family = sa_family_t(AF_INET)
                        addr.sin_port = UInt16(1900).bigEndian
                        if inet_pton(AF_INET, ip, &addr.sin_addr) == 1 {
                            _ = withUnsafePointer(to: &addr) {
                                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                                    sendto(sock, basePtr, data.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                                }
                            }
                        }
                    }
                }
            }
        }

        sendSweep()
        var secondSent = false
        let start = Date()
        var locations = Set<String>()
        var recvBuf = [UInt8](repeating: 0, count: 4096)

        while Date().timeIntervalSince(start) < timeoutSeconds {
            if !secondSent && Date().timeIntervalSince(start) > 0.45 {
                secondSent = true
                sendSweep()
            }
            var readSet = fd_set()
            fdZero(&readSet)
            fdSet(sock, &readSet)
            var tv = timeval(tv_sec: 0, tv_usec: 100_000)
            let ready = select(sock + 1, &readSet, nil, nil, &tv)
            if ready > 0 {
                while true {
                    let n = recv(sock, &recvBuf, recvBuf.count, 0)
                    if n <= 0 { break }
                    if let text = String(bytes: recvBuf[0..<n], encoding: .utf8),
                       let loc = parseLocationHeader(text) {
                        locations.insert(loc)
                    }
                }
            }
        }

        return Array(locations)
    }

    private static func fdZero(_ set: inout fd_set) {
        withUnsafeMutablePointer(to: &set) { ptr in
            memset(ptr, 0, MemoryLayout<fd_set>.size)
        }
    }

    private static func fdSet(_ fd: Int32, _ set: inout fd_set) {
        let intOffset = Int(fd / 32)
        let bitOffset = Int(fd % 32)
        let mask = Int32(bitPattern: UInt32(1) << bitOffset)
        withUnsafeMutablePointer(to: &set.fds_bits) { ptr in
            ptr.withMemoryRebound(to: Int32.self, capacity: 32) { bits in
                bits[intOffset] |= mask
            }
        }
    }

    private static func parseLocationHeader(_ text: String) -> String? {
        for line in text.components(separatedBy: .newlines) {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            if key == "location" {
                let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespacesAndNewlines)
                if value.hasPrefix("http://") || value.hasPrefix("https://") {
                    return value
                }
            }
        }
        return nil
    }

    private static func getWifiIPv4() -> String? {
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return nil }
        defer { freeifaddrs(ifaddr) }

        var fallback: String?
        var cursor: UnsafeMutablePointer<ifaddrs>? = first
        while let current = cursor {
            defer { cursor = current.pointee.ifa_next }
            guard let addr = current.pointee.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET) else { continue }
            let name = String(cString: current.pointee.ifa_name)
            var hostname = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(addr, socklen_t(addr.pointee.sa_len), &hostname, socklen_t(hostname.count), nil, 0, NI_NUMERICHOST) == 0 {
                let ip = String(cString: hostname)
                if ip.hasPrefix("127.") || ip.hasPrefix("169.254.") { continue }
                if name == "en0" {
                    return ip
                }
                if fallback == nil && name.hasPrefix("en") {
                    fallback = ip
                }
            }
        }
        return fallback
    }

    // MARK: - Device Description XML

    static func resolveDevice(location: String) async -> CastDevice? {
        guard let url = URL(string: location) else { return nil }
        var req = URLRequest(url: url)
        req.timeoutInterval = 3.5
        req.cachePolicy = .reloadIgnoringLocalCacheData

        do {
            let (data, response) = try await URLSession.shared.data(for: req)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let xml = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1) else {
                return nil
            }
            let urlBase = XmlHelper.extractTag(xml, tag: "URLBase")
            let base = urlBase.isEmpty ? location : urlBase
            let controlUrl = extractServiceControlUrl(xml: xml, urn: "urn:schemas-upnp-org:service:AVTransport", base: base)
            guard !controlUrl.isEmpty else { return nil }

            let renderingUrl = extractServiceControlUrl(xml: xml, urn: "urn:schemas-upnp-org:service:RenderingControl", base: base)
            let friendlyName = XmlHelper.extractTag(xml, tag: "friendlyName")
            let udn = XmlHelper.extractTag(xml, tag: "UDN")
            let id = udn.isEmpty ? location : udn
            let name = friendlyName.isEmpty ? "DLNA 电视" : friendlyName

            return CastDevice(
                id: id,
                name: name,
                controlUrl: controlUrl,
                renderingControlUrl: renderingUrl,
                location: location
            )
        } catch {
            return nil
        }
    }

    private static func extractServiceControlUrl(xml: String, urn: String, base: String) -> String {
        guard let urnRange = xml.range(of: urn) else { return "" }
        let startIdx = xml[..<urnRange.lowerBound].range(of: "<service", options: .backwards)?.lowerBound ?? urnRange.lowerBound
        let endIdx = xml[urnRange.upperBound...].range(of: "</service>")?.upperBound ?? xml.endIndex
        let block = String(xml[startIdx..<endIdx])
        let rawControl = XmlHelper.extractTag(block, tag: "controlURL")
        guard !rawControl.isEmpty else { return "" }
        return resolveRelativeUrl(base: base, relative: rawControl)
    }

    private static func resolveRelativeUrl(base: String, relative: String) -> String {
        if relative.hasPrefix("http://") || relative.hasPrefix("https://") {
            return relative
        }
        guard let baseUrl = URL(string: base),
              let resolved = URL(string: relative, relativeTo: baseUrl)?.absoluteString else {
            return relative
        }
        return resolved
    }
}

enum XmlHelper {
    static func escape(_ value: String) -> String {
        value
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&apos;")
    }

    static func extractTag(_ xml: String, tag: String) -> String {
        let pattern = "<(?:[A-Za-z0-9_.-]+:)?\(NSRegularExpression.escapedPattern(for: tag))(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?\(NSRegularExpression.escapedPattern(for: tag))>"
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
              let match = regex.firstMatch(in: xml, range: NSRange(xml.startIndex..., in: xml)),
              let range = Range(match.range(at: 1), in: xml) else {
            return ""
        }
        return String(xml[range]).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
