import SwiftUI

struct ContentView: View {
    @AppStorage("libretv_server_url") private var serverUrl: String = ""
    @StateObject private var castController = CastController()

    @State private var inputUrl: String = ""
    @State private var errorMsg: String = ""
    @State private var isDarkTheme: Bool = true
    @State private var loadProgress: Double = 0
    @State private var isLoading: Bool = false
    @State private var launchToken: Int = Int(Date().timeIntervalSince1970 * 1000)

    // 手动添加电视兜底（针对禁用单播 SSDP 的少数电视）
    @State private var showSettingsSheet: Bool = false
    @State private var manualTvInput: String = ""
    @State private var manualTvStatus: String = ""
    @State private var probingManualTv: Bool = false

    private var headerBgColor: Color {
        isDarkTheme ? Color(red: 20 / 255, green: 28 / 255, blue: 41 / 255) : Color.white
    }

    private var pageBgColor: Color {
        isDarkTheme ? Color(red: 11 / 255, green: 16 / 255, blue: 26 / 255) : Color(red: 246 / 255, green: 247 / 255, blue: 249 / 255)
    }

    private var accentColor: Color {
        isDarkTheme ? Color(red: 0, green: 184 / 255, blue: 230 / 255) : Color(red: 37 / 255, green: 99 / 255, blue: 235 / 255)
    }

    var body: some View {
        ZStack {
            pageBgColor
                .ignoresSafeArea()

            if serverUrl.isEmpty {
                setupView
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
            } else {
                GeometryReader { geo in
                    VStack(spacing: 0) {
                        // 沉浸式顶部状态栏安全区（长按 0.8 秒可打开服务器与手动电视设置）
                        headerBgColor
                            .frame(height: geo.safeAreaInsets.top)
                            .onLongPressGesture(minimumDuration: 0.8) {
                                inputUrl = serverUrl
                                manualTvStatus = ""
                                showSettingsSheet = true
                            }

                        ZStack(alignment: .topLeading) {
                            WebViewContainer(
                                serverUrl: serverUrl,
                                launchToken: launchToken,
                                castController: castController,
                                isDarkTheme: $isDarkTheme,
                                loadProgress: $loadProgress,
                                isLoading: $isLoading
                            )

                            if isLoading || loadProgress < 1.0 {
                                Rectangle()
                                    .fill(accentColor)
                                    .frame(width: geo.size.width * max(0.05, min(1.0, loadProgress)), height: 2)
                                    .opacity(isLoading ? 1 : 0)
                                    .animation(.easeOut(duration: 0.18), value: loadProgress)
                                    .animation(.easeOut(duration: 0.2), value: isLoading)
                            }
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)

                        // 底部安全区
                        pageBgColor
                            .frame(height: geo.safeAreaInsets.bottom)
                    }
                    .ignoresSafeArea()
                }
                .transition(.opacity)
            }
        }
        .preferredColorScheme(isDarkTheme ? .dark : .light)
        .animation(.easeInOut(duration: 0.22), value: isDarkTheme)
        .animation(.easeOut(duration: 0.22), value: serverUrl.isEmpty)
        .onAppear {
            if inputUrl.isEmpty {
                inputUrl = serverUrl
            }
        }
        .sheet(isPresented: $showSettingsSheet) {
            settingsSheet
        }
    }

    private var setupView: some View {
        VStack(spacing: 16) {
            Spacer()

            Text("LibreTV")
                .font(.system(size: 32, weight: .bold))
                .foregroundStyle(
                    LinearGradient(
                        colors: [Color(red: 0, green: 204 / 255, blue: 1), Color(red: 1, green: 60 / 255, blue: 120 / 255)],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                )

            Text("输入你的 LibreTV 服务器地址")
                .font(.subheadline)
                .foregroundStyle(.secondary)

            TextField("https://tv.example.com", text: $inputUrl)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled(true)
                .keyboardType(.URL)
                .padding(.horizontal, 14)
                .frame(height: 48)
                .background(isDarkTheme ? Color(red: 22 / 255, green: 32 / 255, blue: 46 / 255) : Color.white)
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .overlay(
                    RoundedRectangle(cornerRadius: 10)
                        .stroke(Color.gray.opacity(0.28), lineWidth: 1)
                )

            if !errorMsg.isEmpty {
                Text(errorMsg)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            Button {
                saveServerUrl()
            } label: {
                Text("进入 LibreTV")
                    .font(.headline)
                    .foregroundStyle(isDarkTheme ? Color(red: 8 / 255, green: 19 / 255, blue: 31 / 255) : .white)
                    .frame(maxWidth: .infinity)
                    .frame(height: 48)
                    .background(accentColor)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
            }

            Text("需与电视连接同一 Wi-Fi；支持 DLNA 电视直连投屏\n进入后长按顶部状态栏可随时切换服务器或手动添加电视")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.top, 6)

            Spacer()
        }
        .padding(.horizontal, 24)
    }

    private var settingsSheet: some View {
        NavigationStack {
            Form {
                Section("服务器地址") {
                    TextField("https://tv.example.com", text: $inputUrl)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled(true)
                        .keyboardType(.URL)
                    Button("保存并重新加载") {
                        if saveServerUrl() {
                            showSettingsSheet = false
                        }
                    }
                }

                Section {
                    TextField("电视 IP（如 192.168.0.108）或描述 XML 地址", text: $manualTvInput)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled(true)
                    Button {
                        probeManualTv()
                    } label: {
                        HStack {
                            Text(probingManualTv ? "正在探测电视…" : "手动添加 DLNA 电视")
                            if probingManualTv {
                                Spacer()
                                ProgressView()
                            }
                        }
                    }
                    .disabled(probingManualTv || manualTvInput.trimmingCharacters(in: .whitespaces).isEmpty)

                    if !manualTvStatus.isEmpty {
                        Text(manualTvStatus)
                            .font(.caption)
                            .foregroundStyle(manualTvStatus.hasPrefix("已添加") ? .green : .red)
                    }
                } header: {
                    Text("投屏设备兜底（可选）")
                } footer: {
                    Text("默认会自动扫描同 Wi-Fi 下的 DLNA 电视；若个别电视禁用了单播 SSDP 响应，可在此手动添加并永久记住。")
                }
            }
            .navigationTitle("客户端设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { showSettingsSheet = false }
                }
            }
        }
    }

    @discardableResult
    private func saveServerUrl() -> Bool {
        let normalized = normalizeServerUrl(inputUrl)
        guard !normalized.isEmpty else {
            errorMsg = "请输入合法的 http:// 或 https:// 地址"
            return false
        }
        errorMsg = ""
        inputUrl = normalized
        launchToken = Int(Date().timeIntervalSince1970 * 1000)
        serverUrl = normalized
        return true
    }

    private func probeManualTv() {
        probingManualTv = true
        manualTvStatus = ""
        let target = manualTvInput
        Task {
            let device = await DlnaDiscovery.probeManualTarget(target)
            await MainActor.run {
                probingManualTv = false
                if let device {
                    manualTvStatus = "已添加：\(device.name)"
                    manualTvInput = ""
                } else {
                    manualTvStatus = "未检测到 DLNA 服务，请确认电视已开机且在同一 Wi-Fi"
                }
            }
        }
    }

    private func normalizeServerUrl(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = comps.host?.lowercased(), !host.isEmpty else {
            return ""
        }
        var result = "\(scheme)://\(host)"
        if let port = comps.port {
            let isDefault = (scheme == "http" && port == 80) || (scheme == "https" && port == 443)
            if !isDefault {
                result += ":\(port)"
            }
        }
        return result
    }
}
