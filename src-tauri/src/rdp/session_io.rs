//! 会话主循环的 I/O 辅助：输出写出与帧推送、Deactivation-Reactivation 与剪贴板同步。

use std::time::Duration;

use ironrdp_cliprdr::pdu::{ClipboardFormat, ClipboardFormatId};
use ironrdp_cliprdr::CliprdrClient;
use ironrdp_connector::connection_activation::{
    ConnectionActivationFactory, ConnectionActivationState,
};
use ironrdp_connector::{DesktopSize, Sequence as _};
use ironrdp_core::WriteBuf;
use ironrdp_session::{ActiveStage, ActiveStageOutput};
use ironrdp_tokio::FramedWrite;
use tokio::io::{AsyncReadExt as _, ReadHalf, WriteHalf};
use tokio::sync::watch;

use crate::rdp_clipboard::{build_format_data_response, write_local_clipboard, SharedClip};

use super::{wait_cancelled, FrameOut, PointerMode, PointerState, RdpTlsStream};

const REACTIVATION_TIMEOUT: Duration = Duration::from_secs(30);

/// 一帧输出的后续动作。
pub(super) enum Flow {
    Continue,
    DeactivateAll,
    Terminate(String),
}

/// 写出 ActiveStage 输出，并把脏矩形合成一帧推给前端。
///
/// 按值消费输出：`ActiveStageOutput` 不是 `Sync`，按引用遍历会让整条会话未来
/// 失去 `Send`（表现是 `tokio::spawn` 处的 higher-ranked lifetime 报错）。
pub(super) async fn write_outputs(
    writer: &mut ironrdp_tokio::TokioFramed<WriteHalf<RdpTlsStream>>,
    image: &ironrdp_session::image::DecodedImage,
    outs: Vec<ActiveStageOutput>,
    frames: &mut FrameOut,
    pointer: &mut PointerState,
) -> Flow {
    let mut flow = Flow::Continue;

    for out in outs {
        match out {
            ActiveStageOutput::ResponseFrame(frame) => {
                if !frame.is_empty() && Box::pin(writer.write_all(&frame)).await.is_err() {
                    return Flow::Terminate("发送响应帧失败".to_string());
                }
            }
            ActiveStageOutput::GraphicsUpdate(rect) => frames.merge(&rect),
            // 指针状态：画面里有没有那把箭头，决定本地光标该不该出现
            ActiveStageOutput::PointerBitmap(bitmap) => {
                pointer.mode = PointerMode::Remote;
                pointer.shape = Some(bitmap);
            }
            ActiveStageOutput::PointerPosition { .. } => pointer.mode = PointerMode::Remote,
            ActiveStageOutput::PointerDefault => pointer.mode = PointerMode::Default,
            ActiveStageOutput::PointerHidden => pointer.mode = PointerMode::Hidden,
            ActiveStageOutput::DeactivateAll => flow = Flow::DeactivateAll,
            ActiveStageOutput::Terminate(reason) => {
                frames.flush(image, true);
                return Flow::Terminate(format!("服务端结束会话: {}", reason.description()));
            }
            _ => {}
        }
    }

    frames.flush(image, false);

    flow
}

/// 按激活序列的提示读一帧。
///
/// 不用 ironrdp 的 `read_by_hint`：那个 `async fn` 会把 `&dyn PduHint` 跨 await 持有，
/// rustc 无法证明其未来是 `Send`，整条帧泵就 spawn 不出去。这里把提示的作用范围
/// 压在同步块里（只取长度），等待读操作时不持有任何 trait object 借用。
async fn read_activation_frame(
    reader: &mut ironrdp_tokio::TokioFramed<ReadHalf<RdpTlsStream>>,
    sequence: &ironrdp_connector::connection_activation::ConnectionActivationSequence,
) -> Result<Vec<u8>, String> {
    loop {
        let decision = {
            let hint = match sequence.next_pdu_hint() {
                Some(hint) => hint,
                None => return Err("激活序列已结束".to_string()),
            };
            hint.find_size(reader.peek())
                .map_err(|e| format!("激活帧长度解析失败: {e}"))?
        };

        match decision {
            Some((true, len)) => {
                let (_, buf) = reader.get_inner_mut();
                return Ok(buf.split_to(len).to_vec());
            }
            Some((false, len)) => {
                let (_, buf) = reader.get_inner_mut();
                let _ = buf.split_to(len);
            }
            None => {
                let (stream, buf) = reader.get_inner_mut();
                buf.reserve(4096);
                let read = stream
                    .read_buf(buf)
                    .await
                    .map_err(|e| format!("重激活读取失败: {e}"))?;
                if read == 0 {
                    return Err("重激活期间连接被关闭".to_string());
                }
            }
        }
    }
}

pub(super) struct Reactivated {
    pub(super) desktop_size: DesktopSize,
    pub(super) share_id: u32,
    pub(super) static_channel_chunk_size: usize,
    pub(super) enable_server_pointer: bool,
    pub(super) pointer_software_rendering: bool,
}

/// 驱动 Deactivation-Reactivation Sequence（动态分辨率生效后的必经流程）。
pub(super) async fn drive_reactivation(
    reader: &mut ironrdp_tokio::TokioFramed<ReadHalf<RdpTlsStream>>,
    writer: &mut ironrdp_tokio::TokioFramed<WriteHalf<RdpTlsStream>>,
    factory: &ConnectionActivationFactory,
    cancel: &mut watch::Receiver<bool>,
) -> Result<Reactivated, String> {
    let inner = async {
        let mut sequence = factory.create();
        let mut buf = WriteBuf::new();

        loop {
            buf.clear();
            let written = if sequence.next_pdu_hint().is_some() {
                let pdu = Box::pin(read_activation_frame(reader, &sequence)).await?;
                let received_at = reader.last_read_at();
                sequence
                    .step(&pdu, received_at, &mut buf)
                    .map_err(|e| format!("重激活失败: {e}"))?
            } else {
                sequence
                    .step_no_input(&mut buf)
                    .map_err(|e| format!("重激活失败: {e}"))?
            };
            if let Some(len) = written.size() {
                Box::pin(writer.write_all(&buf[..len]))
                    .await
                    .map_err(|e| format!("重激活发送失败: {e}"))?;
            }

            if let ConnectionActivationState::Finalized {
                desktop_size,
                share_id,
                static_channel_chunk_size,
                enable_server_pointer,
                pointer_software_rendering,
                ..
            } = sequence.connection_activation_state()
            {
                return Ok(Reactivated {
                    desktop_size,
                    share_id,
                    static_channel_chunk_size,
                    enable_server_pointer,
                    pointer_software_rendering,
                });
            }
        }
    };

    tokio::select! {
        biased;
        _ = wait_cancelled(cancel) => Err("已手动断开".to_string()),
        res = tokio::time::timeout(REACTIVATION_TIMEOUT, inner) => {
            res.map_err(|_| "重激活超时".to_string())?
        }
    }
}

/// 剪贴板善后：把后端回调记下的「待办」变成真正的 CLIPRDR 报文写出去。
///
/// 后端回调（`CliprdrBackend`）跑在 `stage.process()` 里面，拿不到 writer，
/// 所以只记状态；这里在每轮处理完之后统一结账，顺序是：
/// ① 远端文本落到本机剪贴板 → ② 应答服务端的数据请求 → ③ 拉取远端新内容 → ④ 广告本机新内容。
pub(super) async fn clipboard_tick(
    stage: &mut ActiveStage,
    writer: &mut ironrdp_tokio::TokioFramed<WriteHalf<RdpTlsStream>>,
    shared: &SharedClip,
) {
    // ① 远端 → 本机（pbcopy 交给独立线程，别堵帧泵）
    let incoming = shared
        .lock()
        .ok()
        .and_then(|mut st| st.incoming_text.take());
    if let Some(text) = incoming {
        std::thread::Builder::new()
            .name("rdp-clipboard-write".to_string())
            .spawn(move || write_local_clipboard(&text))
            .ok();
    }

    // ② 服务端索取数据（Windows 侧按了 Ctrl+V）
    let request = shared
        .lock()
        .ok()
        .and_then(|mut st| st.pending_request.take());
    if let Some(format) = request {
        let text = shared
            .lock()
            .map(|st| st.local_text.clone())
            .unwrap_or_default();
        let messages = stage
            .get_svc_processor::<CliprdrClient>()
            .map(|c| c.submit_format_data(build_format_data_response(format, &text)));
        if let Some(Ok(messages)) = messages {
            if let Ok(bytes) = stage.process_svc_processor_messages(messages) {
                let _ = writer.write_all(&bytes).await;
            }
        }
    }

    // ③ 远端剪贴板变了 → 主动拉一次文本
    let wants_paste = shared
        .lock()
        .map(|mut st| std::mem::take(&mut st.pending_paste))
        .unwrap_or(false);
    if wants_paste {
        let messages = stage
            .get_svc_processor_mut::<CliprdrClient>()
            .map(|c| c.initiate_paste(ClipboardFormatId::CF_UNICODETEXT));
        if let Some(Ok(messages)) = messages {
            if let Ok(bytes) = stage.process_svc_processor_messages(messages) {
                let _ = writer.write_all(&bytes).await;
            }
        }
    }

    // ④ 本机剪贴板变了 → 广告出去（服务端据此知道「可以来要文本了」）
    let advertise = shared.lock().ok().and_then(|mut st| {
        (st.ready && st.local_seq != st.advertised_seq && !st.local_text.is_empty()).then(|| {
            st.advertised_seq = st.local_seq;
        })
    });
    if advertise.is_some() {
        let messages = stage
            .get_svc_processor_mut::<CliprdrClient>()
            .map(|c| c.initiate_copy(&[ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)]));
        if let Some(Ok(messages)) = messages {
            if let Ok(bytes) = stage.process_svc_processor_messages(messages) {
                let _ = writer.write_all(&bytes).await;
            }
        }
    }
}
