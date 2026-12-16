//! RDP 主机设置（显示 / 体验 / 网络）与 IronRDP / EGFX 客户端配置构造。

use ironrdp_connector::{BitmapConfig, Config, Credentials, DesktopSize};
use ironrdp_dvc::DrdynvcClient;
use ironrdp_egfx::client::{GraphicsPipelineClient, GraphicsPipelineHandler};
use ironrdp_pdu::gcc;
use ironrdp_pdu::rdp::capability_sets::{self, MajorPlatformType};
use ironrdp_pdu::rdp::client_info::{PerformanceFlags, TimezoneInfo};
use ironrdp_svc::StaticChannelSet;

/// 远程桌面配置(对标 mstsc 的「显示」「体验」「网络」三页)。
///
/// 全部来自主机 JSON 的 `rdpDisplay` / `rdpExperience` / `rdpNetwork` 三段,
/// 缺省即 mstsc 的默认体验:字体平滑 + 桌面合成,帧率 30,跟随窗口分辨率。
#[derive(Debug, Clone)]
pub struct RdpSettings {
    /// `None` = 自适应（跟着链路实测吞吐升降）；`Some(0)` = 不限
    pub frame_rate: Option<u64>,
    pub resolution: Option<(u16, u16)>,
    pub scale_factor: u32,
    pub color_depth: u32,
    /// 前端画布的像素上限（超过按比例缩远端分辨率）
    pub pixel_budget: u32,
    /// 0 = 不限带宽
    pub bandwidth_bps: u64,
    pub egfx: bool,
    pub compress: bool,
    pub performance_flags: PerformanceFlags,
    /// 连接时启动的程序（mstsc「程序」页）。空 = 正常桌面。
    pub program: String,
    pub working_dir: String,
    /// 本机 ↔ 远端文本剪贴板共享（mstsc「本地资源」→ 剪贴板）
    pub clipboard: bool,
}

impl Default for RdpSettings {
    fn default() -> Self {
        Self {
            frame_rate: Some(30),
            resolution: None,
            scale_factor: 100,
            color_depth: 32,
            pixel_budget: 1_600_000,
            bandwidth_bps: 0,
            egfx: true,
            compress: true,
            performance_flags: PerformanceFlags::ENABLE_FONT_SMOOTHING
                | PerformanceFlags::ENABLE_DESKTOP_COMPOSITION,
            program: String::new(),
            working_dir: String::new(),
            clipboard: true,
        }
    }
}

impl RdpSettings {
    /// 从主机配置解析。非法值一律回落到默认档,不把保存卡死。
    pub fn from_host(host: &serde_json::Value) -> Self {
        let display = host.get("rdpDisplay");
        let exp = host.get("rdpExperience");
        let net = host.get("rdpNetwork");

        let flag = |obj: Option<&serde_json::Value>, key: &str, dflt: bool| {
            obj.and_then(|o| o.get(key))
                .and_then(|v| v.as_bool())
                .unwrap_or(dflt)
        };
        let text = |obj: Option<&serde_json::Value>, key: &str| {
            obj.and_then(|o| o.get(key))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        };

        // 画质预设决定「没单独指定」时的体验项默认值
        let preset = text(net, "qualityPreset");
        let (dflt_wallpaper, dflt_anim, dflt_composition) = match preset.as_str() {
            "wan" => (false, false, false),
            "lan" => (true, true, true),
            _ => (true, false, true),
        };

        // 帧率:新字段 rdpDisplay.frameRate,兼容 0.6.34 的 rdpFrameRate
        let frame_rate = match display
            .and_then(|d| d.get("frameRate"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
        {
            "auto" => None,
            _ => display
                .and_then(|d| d.get("frameRate"))
                .and_then(|v| v.as_u64())
                .or_else(|| host.get("rdpFrameRate").and_then(|v| v.as_u64()))
                .filter(|f| matches!(f, 0 | 15 | 24 | 30 | 60 | 90 | 120 | 144))
                .or(Some(30)),
        };

        // 分辨率:"auto" = 跟随窗口
        let resolution = match text(display, "resolution").as_str() {
            "1280x720" => Some((1280, 720)),
            "1600x900" => Some((1600, 900)),
            "1920x1080" => Some((1920, 1080)),
            "2560x1440" => Some((2560, 1440)),
            _ => None,
        };

        let scale_factor = display
            .and_then(|d| d.get("scaleFactor"))
            .and_then(|v| v.as_u64())
            .filter(|v| (100..=500).contains(v))
            .unwrap_or(100) as u32;

        let color_depth = display
            .and_then(|d| d.get("colorDepth"))
            .and_then(|v| v.as_u64())
            .filter(|v| matches!(v, 15 | 16 | 32))
            .unwrap_or(32) as u32;

        let pixel_budget = display
            .and_then(|d| d.get("pixelBudget"))
            .and_then(|v| v.as_u64())
            .filter(|v| (200_000..=16_000_000).contains(v))
            .unwrap_or(1_600_000) as u32;

        let bandwidth_bps = net
            .and_then(|n| n.get("bandwidthKbps"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
            .saturating_mul(1024);

        let mut flags = PerformanceFlags::empty();
        if flag(exp, "fontSmoothing", true) {
            flags |= PerformanceFlags::ENABLE_FONT_SMOOTHING;
        }
        if flag(exp, "desktopComposition", dflt_composition) {
            flags |= PerformanceFlags::ENABLE_DESKTOP_COMPOSITION;
        }
        if !flag(exp, "wallpaper", dflt_wallpaper) {
            flags |= PerformanceFlags::DISABLE_WALLPAPER;
        }
        if !flag(exp, "showWindowContents", dflt_anim) {
            flags |= PerformanceFlags::DISABLE_FULLWINDOWDRAG;
        }
        if !flag(exp, "menuAnimations", dflt_anim) {
            flags |= PerformanceFlags::DISABLE_MENUANIMATIONS;
        }
        if !flag(exp, "theming", true) {
            flags |= PerformanceFlags::DISABLE_THEMING;
        }
        if !flag(exp, "cursorShadow", true) {
            flags |= PerformanceFlags::DISABLE_CURSOR_SHADOW;
        }

        let launch = host.get("rdpLaunch");
        let text_field = |key: &str| {
            launch
                .and_then(|l| l.get(key))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let program = text_field("program");
        // 没有程序就没有工作目录（mstsc 也是灰的）
        let working_dir = if program.is_empty() {
            String::new()
        } else {
            text_field("workingDir")
        };

        Self {
            frame_rate,
            resolution,
            scale_factor,
            color_depth,
            pixel_budget,
            bandwidth_bps,
            egfx: flag(net, "egfx", true),
            compress: flag(net, "compressFrames", true),
            performance_flags: flags,
            program,
            working_dir,
            clipboard: flag(exp, "clipboard", true),
        }
    }
}

/// 组装连接参数（尺寸已规整）。
pub fn build_client_config(
    username: String,
    password: String,
    domain: Option<String>,
    width: u16,
    height: u16,
    settings: &RdpSettings,
) -> Config {
    Config {
        desktop_size: DesktopSize { width, height },
        monitor_layout: None,
        desktop_scale_factor: settings.scale_factor,
        desktop_physical_size: None,
        desktop_orientation: None,
        device_scale_factor: Some(settings.scale_factor),
        monitor_extended_layout: None,
        relative_mouse_input: false,
        enable_tls: true,
        enable_credssp: true,
        enable_standard_rdp_security: false,
        credentials: Credentials::UsernamePassword { username, password },
        domain,
        client_build: 0,
        client_name: "NebulaShell".to_string(),
        keyboard_type: gcc::KeyboardType::IBM_ENHANCED,
        keyboard_subtype: 0,
        keyboard_functional_keys_count: 12,
        keyboard_layout: 0x0409,
        connection_type: gcc::ConnectionType::Lan,
        ime_file_name: String::new(),
        bitmap: Some(BitmapConfig {
            lossy_compression: true,
            color_depth: settings.color_depth,
            codecs: capability_sets::client_codecs_capabilities(&[]).unwrap_or_default(),
        }),
        dig_product_id: String::new(),
        client_dir: "C:\\Windows\\System32\\mstscax.dll".to_string(),
        alternate_shell: settings.program.clone(),
        work_dir: settings.working_dir.clone(),
        remote_application_mode: false,
        rail_support_level: capability_sets::RailSupportLevel::empty(),
        platform: MajorPlatformType::MACINTOSH,
        hardware_id: None,
        request_data: None,
        autologon: true,
        enable_audio_playback: false,
        enable_audio_capture: false,
        performance_flags: settings.performance_flags,
        license_cache: None,
        timezone_info: TimezoneInfo::default(),
        compression_type: None,
        enable_server_pointer: true,
        // 关掉「服务端把光标画进画面」：软件合成会把光标的透明像素写成 (0,0,0,0)，
        // 而我们要把 alpha 一律拉成 255（否则 32bpp 填充位会让整屏透明），
        // 于是光标轮廓变成一圈黑线 —— 鼠标一动就拖一堆细黑线。
        // 改成 Accelerated 目标：光标作为独立的形状交给我们，用 CSS cursor 画。
        pointer_software_rendering: false,
        multitransport_flags: None,
        // 告诉服务端我们支持 Graphics Pipeline（EGFX），否则它只会推未压缩位图
        support_dyn_vc_gfx_protocol: settings.egfx
            && std::env::var_os("NB_RDP_LEGACY_GFX").is_none(),
    }
}

/// EGFX（Graphics Pipeline）只需要默认行为：能力协商、Buffer 管理、帧解码都在
/// `GraphicsPipelineClient` 内部完成，这里只是把它挂到动态通道上。
#[derive(Debug)]
struct DefaultGfxHandler;

impl GraphicsPipelineHandler for DefaultGfxHandler {}

/// 把 EGFX 客户端挂到 Drdynvc 通道上。
///
/// 开了它，服务端不再一帧一帧推未压缩位图，而是用 RFX / Progressive / ClearCodec
/// 编码整帧（典型压缩比 20:1 以上），IPC 数据量直接掉一个数量级 —— 这是「能操作但
/// 卡顿」这类问题的根因解。
///
/// `NB_RDP_LEGACY_GFX=1` 可退回纯位图模式（老服务端或 EGFX 兼容问题时用）。
pub(super) fn attach_graphics_pipeline(
    static_channels: &mut StaticChannelSet,
    allow: bool,
) -> bool {
    if !allow || std::env::var_os("NB_RDP_LEGACY_GFX").is_some() {
        return false;
    }
    let Some(channel) = static_channels.get_by_type_mut::<DrdynvcClient>() else {
        return false;
    };
    let Some(drdynvc) = channel.channel_processor_downcast_mut::<DrdynvcClient>() else {
        return false;
    };
    if drdynvc.has_registered_dvc::<GraphicsPipelineClient>() {
        return true;
    }
    drdynvc.attach_dynamic_channel(GraphicsPipelineClient::new(
        Box::new(DefaultGfxHandler),
        None,
    ));
    true
}
