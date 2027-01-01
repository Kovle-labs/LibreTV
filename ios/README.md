# LibreTV iOS 客户端

基于 SwiftUI + `WKWebView` 的 LibreTV iOS 客户端，支持沉浸式状态栏、明暗主题同步、全屏播放、以及**无需付费开发者账号（免组播权限）的局域网 DLNA 电视投屏与遥控**。

## 安装到 iPhone（免费 Apple ID 即可）

1. 用 Xcode 打开 `ios/LibreTV.xcodeproj`
2. 选中左侧 **LibreTV** 工程 → **Signing & Capabilities**：
   - 勾选 **Automatically manage signing**
   - **Team** 选择你的个人 Apple ID（如 `xxx (Personal Team)`）
   - 将 **Bundle Identifier** 改为你自己的唯一标识（例如 `com.你的名字.libretv`）
3. 连接 iPhone（首次使用需在手机「设置 → 隐私与安全性 → 开发者模式」中开启开发者模式）
4. 顶部目标设备选择你的 iPhone，按 **`⌘R`** 编译安装
5. 首次在手机上打开前，前往「设置 → 通用 → VPN 与设备管理」信任你的开发者证书

> 免费 Apple ID 签名的 App 有效期为 **7 天**，到期后重新用 Xcode 跑一次 `⌘R`（或配合 AltStore / SideStore 自动续签）即可；你的服务器地址与登录状态会保留。

## 投屏与设置说明

- **免组播自动发现**：免费账号无法申请苹果 UDP 组播权限，客户端会自动对同一 Wi-Fi 网段执行 **UDP 单播 SSDP 扫描**（只需在首次弹窗允许「本地网络」权限），绝大多数 DLNA 电视都能直接被发现并缓存记住。
- **手动添加电视 / 切换服务器**：进入页面后，**长按顶部状态栏空白处 0.8 秒**即可打开设置面板，修改服务器地址或手动输入电视 IP / 描述 XML 地址。
- **进度同步与遥控**：复用 LibreTV 网页端投屏遥控面板，默认「电视直连」，支持续播起投、暂停/继续、拖动进度、调节电视音量和换集自动续投。
