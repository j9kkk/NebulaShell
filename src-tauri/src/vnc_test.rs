//! VNC / Apple ARD 后端回归（#11）。
//!
//! 每个协议用例都用 mock RFB 服务端在**服务端侧真解密/真比对**客户端发出的字节：
//! - `RFB 003.889` + 4096-bit DH + AES-128-ECB 凭据块（macOS Screen Sharing / Type 30）
//! - 传统 VNC 密码 DES 挑战（Type 2）
//! 帧通道断言 NBFR 包头、64×64 脏瓦片合帧与 zlib 解压后的 RGB24 像素；
//! 输入侧断言只读拦截、键盘/鼠标逐字节核对与原生剪贴板双向收发。

use std::sync::Arc;
use std::time::Duration;

use aes::cipher::{generic_array::GenericArray, BlockDecrypt, BlockEncrypt, KeyInit};
use aes::Aes128;
use md5::{Digest as _, Md5};
use num_bigint::BigUint;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use vnc::Rect;

use crate::config::Store;
use crate::host_io;
use crate::remote_frame::{
    decode_frame_packet, FramePacket, FrameSink, FRAME_KIND_DIRTY, FRAME_KIND_FULL,
    FRAME_VERSION_RGB24, FRAME_VERSION_RGB24_DEFLATE,
};
use crate::ssh::{BoxStream, SetupHandles, SshService};
use crate::vnc::{
    validate_ard_credentials, FrameBuffer, VncEmitter, VncInputPayload, VncService, VncSettings,
};

const TIMEOUT: Duration = Duration::from_secs(20);
/// macOS 屏幕共享服务端自报的非标准版本串。
const APPLE_VERSION: &[u8; 12] = b"RFB 003.889\n";

/// RFC 3526 §5 的 4096-bit MODP prime（512 字节，与 macOS 15+/26 ARD 的
/// `key_len = 512` 一致）。
const GROUP16_PRIME_HEX: &str = concat!(
    "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74",
    "020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437",
    "4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED",
    "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05",
    "98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB",
    "9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B",
    "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718",
    "3995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33",
    "A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7",
    "ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864",
    "D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E2",
    "08E24FA074E5AB3143DB5BFCE0FD108E4B82D120A92108011A723C12A787E6D7",
    "88719A10BDBA5B2699C327186AF4E23C1A946834B6150BDA2583E9CA2AD44CE8",
    "DBBBC2DB04DE8EF92E8EFC141FBECAA6287C59474E6BC05D99B2964FA090C3A2",
    "233BA186515BE7ED1F612970CEE2D7AFB81BDD762170481CD0069127D5B05AA9",
    "93B4EA988D8FDDC186FFB7DC90A6C08F4DF435C934063199FFFFFFFFFFFFFFFF",
);

fn hex_bytes(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex"))
        .collect()
}

fn fixed_be(value: &BigUint, len: usize) -> Vec<u8> {
    let bytes = value.to_bytes_be();
    assert!(bytes.len() <= len, "DH 值超出协商的 key 长度");
    let mut out = vec![0u8; len];
    out[len - bytes.len()..].copy_from_slice(&bytes);
    out
}

fn md5_key(shared: &[u8]) -> [u8; 16] {
    let mut key = [0u8; 16];
    key.copy_from_slice(&Md5::digest(shared));
    key
}

fn nul_field(field: &[u8]) -> String {
    let end = field.iter().position(|&b| b == 0).unwrap_or(field.len());
    String::from_utf8_lossy(&field[..end]).into_owned()
}

// ───────────────────────── mock RFB 服务端 ─────────────────────────

async fn ard_server_handshake<S>(io: &mut S, user: &str, pass: &str, key_len: usize)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    io.write_all(APPLE_VERSION).await.unwrap();
    let mut version = [0u8; 12];
    io.read_exact(&mut version).await.unwrap();
    assert_eq!(
        &version, b"RFB 003.008\n",
        "ARD 必须回 3.8 握手，服务端才会列出 security type 30"
    );
    io.write_all(&[1, 30]).await.unwrap();
    let mut selected = [0u8; 1];
    io.read_exact(&mut selected).await.unwrap();
    assert_eq!(selected[0], 30);

    let prime = BigUint::from_bytes_be(&hex_bytes(GROUP16_PRIME_HEX));
    assert_eq!(
        prime.to_bytes_be().len(),
        512,
        "RFC 3526 group 16 必须是 4096-bit / 512 字节"
    );
    let generator = BigUint::from(2u8);
    let server_private = BigUint::from_bytes_be(&[0x5a; 32]) + BigUint::from(0x1234_5678u64);
    let server_public = generator.modpow(&server_private, &prime);

    io.write_all(&2u16.to_be_bytes()).await.unwrap();
    io.write_all(&(key_len as u16).to_be_bytes()).await.unwrap();
    io.write_all(&fixed_be(&prime, key_len)).await.unwrap();
    io.write_all(&fixed_be(&server_public, key_len))
        .await
        .unwrap();

    // 客户端先发 128 字节 AES-128-ECB 凭据块，再发 512 字节 DH 公钥（vnc-rs 顺序：
    // 凭据块在 ClientInit 之后？——以实际线上字节为准：先读 128 字节密文）。
    let mut credentials = [0u8; 128];
    io.read_exact(&mut credentials).await.unwrap();
    let mut client_public = vec![0u8; key_len];
    io.read_exact(&mut client_public).await.unwrap();

    let shared = BigUint::from_bytes_be(&client_public).modpow(&server_private, &prime);
    let key = md5_key(&fixed_be(&shared, key_len));
    let cipher = Aes128::new(GenericArray::from_slice(&key));
    let mut block = credentials;
    for chunk in block.as_chunks_mut::<16>().0 {
        cipher.decrypt_block(GenericArray::from_mut_slice(chunk));
    }
    assert_eq!(nul_field(&block[..64]), user, "用户名块解错了");
    assert_eq!(nul_field(&block[64..]), pass, "密码块解错了");

    io.write_all(&0u32.to_be_bytes()).await.unwrap();
}

async fn vnc_password_server_handshake<S>(io: &mut S, password: &str)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    io.write_all(b"RFB 003.008\n").await.unwrap();
    let mut version = [0u8; 12];
    io.read_exact(&mut version).await.unwrap();
    assert_eq!(&version, b"RFB 003.008\n");
    io.write_all(&[1, 2]).await.unwrap(); // 只提供 VNC Auth
    let mut selected = [0u8; 1];
    io.read_exact(&mut selected).await.unwrap();
    assert_eq!(selected[0], 2);

    let challenge = [0x11u8; 16];
    io.write_all(&challenge).await.unwrap();
    let mut response = [0u8; 16];
    io.read_exact(&mut response).await.unwrap();

    // VNC Auth：密码逐字节位反转补零成 8 字节 DES key，ECB 加密 16 字节挑战。
    let mut key = [0u8; 8];
    for (i, slot) in key.iter_mut().enumerate() {
        *slot = password
            .as_bytes()
            .get(i)
            .copied()
            .unwrap_or(0)
            .reverse_bits();
    }
    let cipher = des::Des::new_from_slice(&key).unwrap();
    let mut expected = challenge;
    for chunk in expected.as_chunks_mut::<8>().0 {
        cipher.encrypt_block(GenericArray::from_mut_slice(chunk));
    }
    assert_eq!(response, expected, "VNC DES 挑战应答不对");
    io.write_all(&0u32.to_be_bytes()).await.unwrap();
}

async fn server_init<S>(io: &mut S, width: u16, height: u16, name: &str)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut shared = [0u8; 1];
    io.read_exact(&mut shared).await.unwrap();
    io.write_all(&width.to_be_bytes()).await.unwrap();
    io.write_all(&height.to_be_bytes()).await.unwrap();
    io.write_all(&[32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0])
        .await
        .unwrap();
    io.write_all(&(name.len() as u32).to_be_bytes())
        .await
        .unwrap();
    io.write_all(name.as_bytes()).await.unwrap();
}

/// 客户端在 ServerInit 之后固定发：SetPixelFormat → SetEncodings → FramebufferUpdateRequest。
async fn read_client_setup<S>(io: &mut S, encodings: u16)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut set_pf = [0u8; 20];
    io.read_exact(&mut set_pf).await.unwrap();
    assert_eq!(set_pf[0], 0, "首条应是 SetPixelFormat");
    assert_eq!(set_pf[4], 32, "bpp 必须是 32");
    assert_eq!(set_pf[14], 0, "red-shift 0 = rgba()");
    assert_eq!(set_pf[16], 16, "blue-shift 16 = rgba()");

    let mut header = [0u8; 4];
    io.read_exact(&mut header).await.unwrap();
    assert_eq!(header[0], 2, "第二条应是 SetEncodings");
    assert_eq!(u16::from_be_bytes([header[2], header[3]]), encodings);
    let mut list = vec![0u8; 4 * usize::from(encodings)];
    io.read_exact(&mut list).await.unwrap();

    let mut request = [0u8; 10];
    io.read_exact(&mut request).await.unwrap();
    assert_eq!(request[0], 3, "第三条应是 FramebufferUpdateRequest");
    assert_eq!(request[1], 0, "首帧必须是非增量请求");
}

async fn send_raw_frame<S>(io: &mut S, rect: Rect, pixels: &[u8])
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    io.write_all(&[0, 0]).await.unwrap();
    io.write_all(&1u16.to_be_bytes()).await.unwrap();
    io.write_all(&rect.x.to_be_bytes()).await.unwrap();
    io.write_all(&rect.y.to_be_bytes()).await.unwrap();
    io.write_all(&rect.width.to_be_bytes()).await.unwrap();
    io.write_all(&rect.height.to_be_bytes()).await.unwrap();
    io.write_all(&0u32.to_be_bytes()).await.unwrap(); // encoding = Raw
    io.write_all(pixels).await.unwrap();
    io.flush().await.unwrap();
}

async fn send_server_cut_text<S>(io: &mut S, text: &str)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    io.write_all(&[3, 0, 0, 0]).await.unwrap();
    io.write_all(&(text.len() as u32).to_be_bytes())
        .await
        .unwrap();
    io.write_all(text.as_bytes()).await.unwrap();
    io.flush().await.unwrap();
}

#[derive(Debug, PartialEq, Eq)]
enum ClientMsg {
    Refresh,
    Key { keysym: u32, down: bool },
    Pointer { x: u16, y: u16, mask: u8 },
    CutText(String),
}

/// 读取客户端下一条消息，跳过周期性 FramebufferUpdateRequest。
async fn read_client_msg<S>(io: &mut S) -> ClientMsg
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    loop {
        let mut kind = [0u8; 1];
        io.read_exact(&mut kind).await.unwrap();
        match kind[0] {
            3 => {
                let mut rest = [0u8; 9];
                io.read_exact(&mut rest).await.unwrap();
                return ClientMsg::Refresh;
            }
            4 => {
                let mut rest = [0u8; 7];
                io.read_exact(&mut rest).await.unwrap();
                // rest 布局：down(1) padding(2) keysym(4)
                let down = rest[0] != 0;
                let keysym = u32::from_be_bytes([rest[3], rest[4], rest[5], rest[6]]);
                return ClientMsg::Key { keysym, down };
            }
            5 => {
                let mut rest = [0u8; 5];
                io.read_exact(&mut rest).await.unwrap();
                return ClientMsg::Pointer {
                    mask: rest[0],
                    x: u16::from_be_bytes([rest[1], rest[2]]),
                    y: u16::from_be_bytes([rest[3], rest[4]]),
                };
            }
            6 => {
                let mut rest = [0u8; 7];
                io.read_exact(&mut rest).await.unwrap();
                let len = u32::from_be_bytes([rest[3], rest[4], rest[5], rest[6]]) as usize;
                let mut text = vec![0u8; len];
                io.read_exact(&mut text).await.unwrap();
                return ClientMsg::CutText(String::from_utf8(text).unwrap());
            }
            other => panic!("意外的客户端消息类型: {other}"),
        }
    }
}

async fn drain_until_eof<S>(io: &mut S)
where
    S: tokio::io::AsyncRead + Unpin,
{
    let mut buf = [0u8; 256];
    loop {
        match io.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
    }
}

// ───────────────────────── 事件/帧收集器 ─────────────────────────

#[derive(Clone, Default)]
struct Events {
    items: Arc<std::sync::Mutex<Vec<(&'static str, Value)>>>,
}

impl Events {
    fn emitter(&self) -> VncEmitter {
        let sink = self.clone();
        Arc::new(move |name, payload| {
            sink.items.lock().unwrap().push((name, payload));
        })
    }

    fn snapshot(&self) -> Vec<(&'static str, Value)> {
        self.items.lock().unwrap().clone()
    }

    async fn wait_for<F>(&self, pred: F) -> Vec<(&'static str, Value)>
    where
        F: Fn(&[(&'static str, Value)]) -> bool,
    {
        for _ in 0..2000 {
            let snap = self.snapshot();
            if pred(&snap) {
                return snap;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("等待事件超时，已收到: {:?}", self.snapshot());
    }

    fn states(&self, session: &str) -> Vec<Value> {
        self.snapshot()
            .into_iter()
            .filter(|(name, payload)| {
                *name == "vnc:state" && payload["sessionId"].as_str() == Some(session)
            })
            .map(|(_, payload)| payload)
            .collect()
    }
}

#[derive(Clone, Default)]
struct Frames {
    items: Arc<std::sync::Mutex<Vec<Vec<u8>>>>,
}

impl Frames {
    fn sink(&self) -> FrameSink {
        let sink = self.clone();
        Arc::new(move |bytes| {
            sink.items.lock().unwrap().push(bytes);
        })
    }

    fn snapshot(&self) -> Vec<Vec<u8>> {
        self.items.lock().unwrap().clone()
    }

    async fn wait_for<F>(&self, pred: F) -> Vec<Vec<u8>>
    where
        F: Fn(&[Vec<u8>]) -> bool,
    {
        for _ in 0..2000 {
            let snap = self.snapshot();
            if pred(&snap) {
                return snap;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("等待帧包超时");
    }
}

fn decode_or_panic(bytes: &[u8]) -> FramePacket {
    decode_frame_packet(bytes).expect("NBFR 必须能解回")
}

fn inflated_pixels(packet: &FramePacket) -> Vec<u8> {
    let expected = usize::from(packet.width) * usize::from(packet.height) * 3;
    match packet.version {
        FRAME_VERSION_RGB24 => {
            assert_eq!(packet.pixels.len(), expected);
            packet.pixels.clone()
        }
        FRAME_VERSION_RGB24_DEFLATE => {
            let mut out = Vec::with_capacity(expected);
            let mut decoder = flate2::read::ZlibDecoder::new(packet.pixels.as_slice());
            std::io::Read::read_to_end(&mut decoder, &mut out).unwrap();
            assert_eq!(out.len(), expected, "解压后的 RGB24 长度不对");
            out
        }
        other => panic!("意外的 NBFR 帧版本: {other}"),
    }
}

fn pixel_at(pixels: &[u8], width: u16, x: u16, y: u16) -> [u8; 3] {
    let off = (usize::from(y) * usize::from(width) + usize::from(x)) * 3;
    [pixels[off], pixels[off + 1], pixels[off + 2]]
}

fn solid_rgba(width: u16, height: u16, rgb: [u8; 3]) -> Vec<u8> {
    let mut out = Vec::with_capacity(usize::from(width) * usize::from(height) * 4);
    for _ in 0..usize::from(width) * usize::from(height) {
        out.extend_from_slice(&[rgb[0], rgb[1], rgb[2], 0]);
    }
    out
}

fn pixels_2x2() -> Vec<u8> {
    // rgba()：网络字节序 [r, g, b, a]；alpha 故意给 0，验证转 RGB24 时被丢掉。
    vec![
        10, 20, 30, 0, 40, 50, 60, 0, 70, 80, 90, 0, 100, 110, 120, 0,
    ]
}

fn test_service() -> Arc<VncService> {
    let dir = std::env::temp_dir().join(format!(
        "nebula-vnc-test-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let store = Arc::new(Store::load_plain(dir));
    let ssh = Arc::new(SshService::new(store.clone(), Default::default()));
    VncService::new(store, ssh)
}

async fn start_test_session(
    service: &Arc<VncService>,
    host: Value,
    session_id: &str,
    stream: BoxStream,
    emit: VncEmitter,
    frames: Option<&Frames>,
) -> Result<Value, String> {
    let settings = VncSettings::from_host(&host);
    service
        .start_session(
            host,
            session_id.to_string(),
            stream,
            SetupHandles::default(),
            settings,
            true,
            frames.map(|f| f.sink()),
            emit,
            false,
        )
        .await
}

fn ard_host() -> Value {
    json!({
        "id": "host-ard",
        "name": "mac-mini",
        "host": "192.168.1.10",
        "protocol": "vnc",
        "vncAuth": "ard",
        "username": "nebula",
        "password": "p@ss-中文",
    })
}

// ───────────────────────── 协议用例 ─────────────────────────

#[tokio::test]
async fn ard_type30_4096bit_connects_and_emits_nbfr_frames() {
    tokio::time::timeout(TIMEOUT, async {
        let (client_io, mut server_io) = tokio::io::duplex(1 << 20);
        let server = tokio::spawn(async move {
            ard_server_handshake(&mut server_io, "nebula", "p@ss-中文", 512).await;
            server_init(&mut server_io, 1024, 768, "mac-mini-ard").await;
            read_client_setup(&mut server_io, 3).await;
            send_raw_frame(
                &mut server_io,
                Rect {
                    x: 4,
                    y: 6,
                    width: 2,
                    height: 2,
                },
                &pixels_2x2(),
            )
            .await;
            drain_until_eof(&mut server_io).await;
        });

        let service = test_service();
        let events = Events::default();
        let frames = Frames::default();
        let result = start_test_session(
            &service,
            ard_host(),
            "vnc-ard-1",
            Box::new(client_io),
            events.emitter(),
            Some(&frames),
        )
        .await
        .expect("ARD 4096-bit 握手应成功");
        assert_eq!(result["sessionId"], json!("vnc-ard-1"));
        assert_eq!(result["width"], json!(1024));
        assert_eq!(result["height"], json!(768));
        assert_eq!(result["desktopName"], json!("mac-mini-ard"));
        assert_eq!(result["authMode"], json!("ard"));
        assert_eq!(result["tunneled"], json!(false));
        assert_eq!(service.active_sessions(), 1);
        assert_eq!(service.session_ids().await, vec!["vnc-ard-1".to_string()]);

        // connected 状态携带完整元信息
        events
            .wait_for(|items| {
                items.iter().any(|(name, payload)| {
                    *name == "vnc:state"
                        && payload["sessionId"] == json!("vnc-ard-1")
                        && payload["state"] == json!("connected")
                })
            })
            .await;
        let connected = events
            .states("vnc-ard-1")
            .into_iter()
            .find(|s| s["state"] == json!("connected"))
            .unwrap();
        assert_eq!(connected["width"], json!(1024));
        assert_eq!(connected["height"], json!(768));
        assert_eq!(connected["desktopName"], json!("mac-mini-ard"));
        assert_eq!(connected["authMode"], json!("ard"));
        assert_eq!(connected["tunneled"], json!(false));

        // 帧 0 = 整桌面 FULL 帧（建立画布尺寸），帧 1 = 合帧后的 DIRTY 包
        let packets = frames.wait_for(|p| p.len() >= 2).await;
        let full = decode_or_panic(&packets[0]);
        assert_eq!(full.kind, FRAME_KIND_FULL);
        assert_eq!((full.width, full.height), (1024, 768));
        assert_eq!((full.desktop_width, full.desktop_height), (1024, 768));

        let dirty = decode_or_panic(&packets[1]);
        assert_eq!(dirty.kind, FRAME_KIND_DIRTY);
        assert_eq!((dirty.x, dirty.y), (0, 0), "脏瓦片按 64×64 对齐");
        assert_eq!((dirty.width, dirty.height), (64, 64));
        assert_eq!((dirty.desktop_width, dirty.desktop_height), (1024, 768));
        let rgb = inflated_pixels(&dirty);
        assert_eq!(
            pixel_at(&rgb, dirty.width, 4, 6),
            [10, 20, 30],
            "RawImage 应落进离屏缓冲并转成 RGB24（alpha 被丢弃）"
        );
        assert_eq!(pixel_at(&rgb, dirty.width, 5, 7), [100, 110, 120]);

        service.disconnect("vnc-ard-1").await.unwrap();
        events
            .wait_for(|items| {
                items.iter().any(|(name, payload)| {
                    *name == "vnc:state"
                        && payload["sessionId"] == json!("vnc-ard-1")
                        && payload["state"] == json!("disconnected")
                })
            })
            .await;
        assert_eq!(service.active_sessions(), 0);
        assert!(service.session_ids().await.is_empty());
        server.await.unwrap();
    })
    .await
    .expect("ARD 回环超时");
}

#[tokio::test]
async fn vnc_password_type2_connects_and_streams_frame() {
    tokio::time::timeout(TIMEOUT, async {
        let (client_io, mut server_io) = tokio::io::duplex(1 << 20);
        let server = tokio::spawn(async move {
            vnc_password_server_handshake(&mut server_io, "vncpw").await;
            server_init(&mut server_io, 800, 600, "mac-vnc-type2").await;
            read_client_setup(&mut server_io, 3).await;
            send_raw_frame(
                &mut server_io,
                Rect {
                    x: 0,
                    y: 0,
                    width: 2,
                    height: 2,
                },
                &pixels_2x2(),
            )
            .await;
            drain_until_eof(&mut server_io).await;
        });

        let service = test_service();
        let events = Events::default();
        let frames = Frames::default();
        let host = json!({
            "id": "host-type2",
            "host": "192.168.1.11",
            "protocol": "vnc",
            "vncAuth": "vnc-password",
            "password": "vncpw",
        });
        let result = start_test_session(
            &service,
            host,
            "vnc-type2-1",
            Box::new(client_io),
            events.emitter(),
            Some(&frames),
        )
        .await
        .expect("VNC Type 2 密码握手应成功");
        assert_eq!(result["width"], json!(800));
        assert_eq!(result["height"], json!(600));
        assert_eq!(result["desktopName"], json!("mac-vnc-type2"));
        assert_eq!(result["authMode"], json!("vnc-password"));

        let packets = frames.wait_for(|p| p.len() >= 2).await;
        let full = decode_or_panic(&packets[0]);
        assert_eq!(full.kind, FRAME_KIND_FULL);
        assert_eq!((full.width, full.height), (800, 600));
        let dirty = decode_or_panic(&packets[1]);
        assert_eq!(dirty.kind, FRAME_KIND_DIRTY);
        assert_eq!((dirty.width, dirty.height), (64, 64));
        let rgb = inflated_pixels(&dirty);
        assert_eq!(pixel_at(&rgb, dirty.width, 0, 0), [10, 20, 30]);
        assert_eq!(pixel_at(&rgb, dirty.width, 1, 1), [100, 110, 120]);

        service.disconnect("vnc-type2-1").await.unwrap();
        server.await.unwrap();
    })
    .await
    .expect("Type 2 回环超时");
}

/// ZRLE 的「一个连接一条 zlib 流」语义：每个 rect 前有 4 字节长度前缀，
/// 同一 FramebufferUpdate 的两个 ZRLE tile 解码成两个相邻 RawImage，
/// 帧泵在同一 tick 内把它们合并成一个 128×64 脏矩形包。
struct ZrleEncoder {
    encoder: flate2::write::ZlibEncoder<Vec<u8>>,
}

impl ZrleEncoder {
    fn new() -> Self {
        Self {
            encoder: flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast()),
        }
    }

    fn payload(&mut self, tiles: &[u8]) -> Vec<u8> {
        use std::io::Write as _;
        self.encoder.write_all(tiles).unwrap();
        self.encoder.flush().unwrap();
        let segment = std::mem::take(self.encoder.get_mut());
        let mut framed = (segment.len() as u32).to_be_bytes().to_vec();
        framed.extend_from_slice(&segment);
        framed
    }
}

#[tokio::test]
async fn zrle_tiles_in_one_tick_merge_into_single_dirty_frame() {
    tokio::time::timeout(TIMEOUT, async {
        let (client_io, mut server_io) = tokio::io::duplex(1 << 20);
        let server = tokio::spawn(async move {
            ard_server_handshake(&mut server_io, "nebula", "p@ss-中文", 512).await;
            server_init(&mut server_io, 320, 240, "mac-zrle").await;
            read_client_setup(&mut server_io, 3).await;

            let mut zrle = ZrleEncoder::new();
            // CPIXEL（3 字节）纯色 tile：subencoding=1 + [r,g,b]
            let payload_a = zrle.payload(&[1u8, 0x10, 0x20, 0x30]);
            let payload_b = zrle.payload(&[1u8, 0x40, 0x50, 0x60]);
            // 同一个 FramebufferUpdate 携带 2 个相邻 ZRLE rect
            server_io.write_all(&[0, 0]).await.unwrap();
            server_io.write_all(&2u16.to_be_bytes()).await.unwrap();
            for (x, payload) in [(0u16, payload_a), (64u16, payload_b)] {
                server_io.write_all(&x.to_be_bytes()).await.unwrap();
                server_io.write_all(&0u16.to_be_bytes()).await.unwrap();
                server_io.write_all(&64u16.to_be_bytes()).await.unwrap();
                server_io.write_all(&1u16.to_be_bytes()).await.unwrap();
                server_io.write_all(&16u32.to_be_bytes()).await.unwrap(); // encoding = ZRLE
                server_io.write_all(&payload).await.unwrap();
            }
            server_io.flush().await.unwrap();
            drain_until_eof(&mut server_io).await;
        });

        let service = test_service();
        let events = Events::default();
        let frames = Frames::default();
        start_test_session(
            &service,
            ard_host(),
            "vnc-zrle-1",
            Box::new(client_io),
            events.emitter(),
            Some(&frames),
        )
        .await
        .expect("ARD 握手应成功");

        // 等出现 128×64 的合并脏帧；再短暂等一下确认同一 tick 未拆成两包
        frames
            .wait_for(|p| {
                p.iter().skip(1).any(|bytes| {
                    let d = decode_or_panic(bytes);
                    d.kind == FRAME_KIND_DIRTY && (d.x, d.y, d.width, d.height) == (0, 0, 128, 64)
                })
            })
            .await;
        tokio::time::sleep(Duration::from_millis(60)).await;
        let packets = frames.snapshot();
        let dirty: Vec<FramePacket> = packets
            .iter()
            .map(|b| decode_or_panic(b))
            .filter(|d| d.kind == FRAME_KIND_DIRTY)
            .collect();
        assert_eq!(dirty.len(), 1, "同一 tick 的两个 ZRLE tile 应合并成一帧");
        let merged = &dirty[0];
        assert_eq!(
            (merged.x, merged.y, merged.width, merged.height),
            (0, 0, 128, 64)
        );
        let rgb = inflated_pixels(merged);
        assert_eq!(pixel_at(&rgb, merged.width, 0, 0), [0x10, 0x20, 0x30]);
        assert_eq!(pixel_at(&rgb, merged.width, 64, 0), [0x40, 0x50, 0x60]);

        service.disconnect("vnc-zrle-1").await.unwrap();
        server.await.unwrap();
    })
    .await
    .expect("ZRLE 回环超时");
}

#[tokio::test]
async fn view_only_drops_pointer_and_key_but_allows_clipboard() {
    tokio::time::timeout(TIMEOUT, async {
        let (client_io, mut server_io) = tokio::io::duplex(1 << 20);
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            ard_server_handshake(&mut server_io, "nebula", "p@ss-中文", 512).await;
            server_init(&mut server_io, 320, 240, "mac-ro").await;
            read_client_setup(&mut server_io, 3).await;
            send_raw_frame(
                &mut server_io,
                Rect {
                    x: 0,
                    y: 0,
                    width: 1,
                    height: 1,
                },
                &[1, 2, 3, 0],
            )
            .await;
            // 只读模式：在收到剪贴板之前不得出现任何按键/鼠标消息
            loop {
                match read_client_msg(&mut server_io).await {
                    ClientMsg::Refresh => continue,
                    ClientMsg::CutText(text) => {
                        assert_eq!(text, "RO-OK", "只读模式下剪贴板仍应放行");
                        let _ = seen_tx.send(());
                        break;
                    }
                    other => panic!("只读模式不应下发输入到服务端，却收到: {other:?}"),
                }
            }
            drain_until_eof(&mut server_io).await;
        });

        let service = test_service();
        let events = Events::default();
        let mut host = ard_host();
        host["vncViewOnly"] = json!(true);
        host["vncClipboard"] = json!(true);
        start_test_session(
            &service,
            host,
            "vnc-ro-1",
            Box::new(client_io),
            events.emitter(),
            None,
        )
        .await
        .expect("ARD 握手应成功");

        service
            .send_input(
                "vnc-ro-1",
                VncInputPayload::Pointer {
                    x: 300,
                    y: 200,
                    button_mask: 1,
                },
            )
            .await
            .unwrap();
        service
            .send_input(
                "vnc-ro-1",
                VncInputPayload::Key {
                    keysym: 0x0100_4e2d,
                    down: true,
                },
            )
            .await
            .unwrap();
        service
            .send_input(
                "vnc-ro-1",
                VncInputPayload::Clipboard {
                    text: "RO-OK".to_string(),
                },
            )
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(5), seen_rx)
            .await
            .expect("只读模式下剪贴板应送达服务端")
            .unwrap();
        service.disconnect("vnc-ro-1").await.unwrap();
        server.await.unwrap();
    })
    .await
    .expect("只读拦截回环超时");
}

#[tokio::test]
async fn input_mapping_and_clipboard_roundtrip_both_directions() {
    tokio::time::timeout(TIMEOUT, async {
        let (client_io, mut server_io) = tokio::io::duplex(1 << 20);
        let server = tokio::spawn(async move {
            ard_server_handshake(&mut server_io, "nebula", "p@ss-中文", 512).await;
            server_init(&mut server_io, 320, 240, "mac-clip").await;
            read_client_setup(&mut server_io, 3).await;
            send_raw_frame(
                &mut server_io,
                Rect {
                    x: 0,
                    y: 0,
                    width: 1,
                    height: 1,
                },
                &[1, 2, 3, 0],
            )
            .await;

            let mut got_key = false;
            let mut got_pointer = false;
            let mut got_clip = false;
            while !(got_key && got_pointer && got_clip) {
                match read_client_msg(&mut server_io).await {
                    ClientMsg::Refresh => {}
                    ClientMsg::Key { keysym, down } => {
                        assert_eq!(keysym, 0x0100_4e2d, "Unicode keysym 应原样下发");
                        assert!(down, "按下状态应原样下发");
                        got_key = true;
                    }
                    ClientMsg::Pointer { x, y, mask } => {
                        assert_eq!((x, y, mask), (300, 200, 1));
                        got_pointer = true;
                    }
                    ClientMsg::CutText(text) => {
                        assert_eq!(
                            text, "剪贴板-中文",
                            "vnc-rs 发的是 UTF-8 原始字节（RFC 6143 说 Latin-1，实际以 UTF-8 为准）"
                        );
                        got_clip = true;
                    }
                }
            }
            send_server_cut_text(&mut server_io, "服务器剪贴板-中文").await;
            drain_until_eof(&mut server_io).await;
        });

        let service = test_service();
        let events = Events::default();
        start_test_session(
            &service,
            ard_host(),
            "vnc-clip-1",
            Box::new(client_io),
            events.emitter(),
            None,
        )
        .await
        .expect("ARD 握手应成功");

        service
            .send_input(
                "vnc-clip-1",
                VncInputPayload::Key {
                    keysym: 0x0100_4e2d,
                    down: true,
                },
            )
            .await
            .unwrap();
        service
            .send_input(
                "vnc-clip-1",
                VncInputPayload::Pointer {
                    x: 300,
                    y: 200,
                    button_mask: 1,
                },
            )
            .await
            .unwrap();
        service
            .send_input(
                "vnc-clip-1",
                VncInputPayload::Clipboard {
                    text: "剪贴板-中文".to_string(),
                },
            )
            .await
            .unwrap();

        events
            .wait_for(|items| {
                items.iter().any(|(name, payload)| {
                    *name == "vnc:clipboard"
                        && payload["sessionId"] == json!("vnc-clip-1")
                        && payload["text"] == json!("服务器剪贴板-中文")
                })
            })
            .await;

        service.disconnect("vnc-clip-1").await.unwrap();
        server.await.unwrap();
    })
    .await
    .expect("剪贴板回环超时");
}

// ───────────────────────── 凭据 64B 校验 ─────────────────────────

#[test]
fn ard_credentials_reject_over_64_bytes() {
    assert!(validate_ard_credentials(&"u".repeat(64), &"p".repeat(64)).is_ok());
    let err = validate_ard_credentials(&"u".repeat(65), "pw").unwrap_err();
    assert!(err.contains("64 字节"), "{err}");
    assert!(err.contains("username") || err.contains("用户名"), "{err}");
    let err = validate_ard_credentials("nebula", &"p".repeat(65)).unwrap_err();
    assert!(err.contains("64 字节"), "{err}");

    // 多字节字符按 UTF-8 字节数计算：22 个中文 = 66 字节 > 64
    let cn = "中".repeat(22);
    assert_eq!(cn.len(), 66);
    let err = validate_ard_credentials("nebula", &cn).unwrap_err();
    assert!(err.contains("66 字节"), "{err}");
}

#[tokio::test]
async fn start_session_rejects_overlong_ard_credentials_before_handshake() {
    tokio::time::timeout(TIMEOUT, async {
        let service = test_service();
        let (_client_io, _server_io) = tokio::io::duplex(64);
        let host = json!({
            "id": "host-long",
            "host": "192.168.1.12",
            "protocol": "vnc",
            "vncAuth": "ard",
            "username": "u".repeat(65),
            "password": "pw",
        });
        let err = start_test_session(
            &service,
            host,
            "vnc-long-1",
            Box::new(_client_io),
            Events::default().emitter(),
            None,
        )
        .await
        .unwrap_err();
        assert!(err.contains("64 字节"), "{err}");
        assert!(err.contains("用户名"), "{err}");
        assert_eq!(service.active_sessions(), 0);
    })
    .await
    .expect("超长凭据校验不应超时");
}

// ───────────────────────── 离屏帧缓冲单测 ─────────────────────────

#[test]
fn frame_buffer_merges_adjacent_tiles_and_splits_disjoint_rects() {
    let mut fb = FrameBuffer::new(192, 192);

    // 两个水平相邻 64×64 瓦片 → 合成一个 128×64 脏包
    fb.blit_rgba(
        Rect {
            x: 0,
            y: 0,
            width: 64,
            height: 64,
        },
        &solid_rgba(64, 64, [1, 2, 3]),
    );
    fb.blit_rgba(
        Rect {
            x: 64,
            y: 0,
            width: 64,
            height: 64,
        },
        &solid_rgba(64, 64, [4, 5, 6]),
    );
    let packets = fb.take_dirty_packets();
    assert_eq!(packets.len(), 1);
    let merged = decode_or_panic(&packets[0]);
    assert_eq!(
        (merged.kind, merged.x, merged.y, merged.width, merged.height),
        (FRAME_KIND_DIRTY, 0, 0, 128, 64)
    );
    let rgb = inflated_pixels(&merged);
    assert_eq!(pixel_at(&rgb, merged.width, 0, 0), [1, 2, 3]);
    assert_eq!(pixel_at(&rgb, merged.width, 64, 0), [4, 5, 6]);

    // 对角两块互不相邻：各占一块，不合整屏包围盒
    fb.blit_rgba(
        Rect {
            x: 0,
            y: 0,
            width: 1,
            height: 1,
        },
        &[9, 9, 9, 255],
    );
    fb.blit_rgba(
        Rect {
            x: 128,
            y: 128,
            width: 1,
            height: 1,
        },
        &[7, 7, 7, 255],
    );
    let packets = fb.take_dirty_packets();
    assert_eq!(packets.len(), 2, "不相邻瓦片不应合并成一整屏");
    let mut rects: Vec<(u16, u16, u16, u16)> = packets
        .iter()
        .map(|p| {
            let d = decode_or_panic(p);
            (d.x, d.y, d.width, d.height)
        })
        .collect();
    rects.sort_unstable();
    assert_eq!(rects, vec![(0, 0, 64, 64), (128, 128, 64, 64)]);

    // CopyRect 在离屏缓冲就地重放并记脏：dst(32,0) ← src(0,0)
    fb.copy_rect(
        Rect {
            x: 32,
            y: 0,
            width: 16,
            height: 16,
        },
        Rect {
            x: 0,
            y: 0,
            width: 16,
            height: 16,
        },
    );
    let packets = fb.take_dirty_packets();
    assert_eq!(packets.len(), 1);
    let copied = decode_or_panic(&packets[0]);
    assert_eq!(
        (copied.kind, copied.x, copied.y, copied.width, copied.height),
        (FRAME_KIND_DIRTY, 0, 0, 64, 64)
    );
    let rgb = inflated_pixels(&copied);
    assert_eq!(
        pixel_at(&rgb, copied.width, 33, 5),
        [1, 2, 3],
        "CopyRect 目标区应复制源像素"
    );
    // 原像素 (0,0) 被后续 1x1 blit 改成了 [9,9,9]，复制的是当前缓冲内容
    assert_eq!(pixel_at(&rgb, copied.width, 1, 5), [1, 2, 3]);
}

#[test]
fn frame_buffer_resize_resets_pixels_and_reports_change() {
    let mut fb = FrameBuffer::new(64, 64);
    assert!(!fb.resize(64, 64));
    fb.blit_rgba(
        Rect {
            x: 0,
            y: 0,
            width: 64,
            height: 64,
        },
        &solid_rgba(64, 64, [8, 8, 8]),
    );
    assert!(fb.resize(128, 48));
    assert_eq!((fb.width(), fb.height()), (128, 48));
    let full = decode_or_panic(&fb.full_packet());
    assert_eq!(full.kind, FRAME_KIND_FULL);
    assert_eq!((full.width, full.height), (128, 48));
    let rgb = inflated_pixels(&full);
    assert_eq!(pixel_at(&rgb, 128, 0, 0), [0, 0, 0], "尺寸变化后缓冲归零");
}

// ───────────────────────── 配置 / 导入导出往返 ─────────────────────────

fn tmp_store(tag: &str) -> Store {
    let dir = std::env::temp_dir().join(format!(
        "nebula-vnc-config-{}-{}-{}",
        tag,
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    Store::load_plain(dir)
}

#[test]
fn vnc_host_defaults_and_export_import_roundtrip() {
    let store = tmp_store("defaults");
    // 1) 默认值补齐：port 5900 / username macos / vnc* 默认口径
    let saved = store
        .save_host(&json!({
            "name": "mac-default",
            "host": "192.168.1.30",
            "protocol": "vnc",
            "password": "macpw"
        }))
        .unwrap();
    assert_eq!(saved["protocol"], json!("vnc"));
    assert_eq!(saved["port"], json!(5900));
    assert_eq!(saved["username"], json!("macos"));
    assert_eq!(saved["vncAuth"], json!("ard"));
    assert_eq!(saved["vncSshTunnel"], json!(false));
    assert_eq!(saved["vncQuality"], json!("auto"));
    assert_eq!(saved["vncColorDepth"], json!(24));
    assert_eq!(saved["vncClipboard"], json!(true));
    assert_eq!(saved["vncViewOnly"], json!(false));
    assert_eq!(saved["vncScaleFit"], json!(true));
    assert_eq!(saved["vncRetina"], json!(true));

    // 2) 全部 vnc* 字段非默认值保存 + 编辑
    let store2 = tmp_store("roundtrip");
    let saved = store2
        .save_host(&json!({
            "name": "mac-mini",
            "host": "192.168.1.20",
            "protocol": "vnc",
            "port": 5901,
            "username": "nebula",
            "password": "SuperSecretVnc!",
            "vncAuth": "vnc-password",
            "vncSshTunnel": true,
            "vncQuality": "high",
            "vncColorDepth": 16,
            "vncClipboard": false,
            "vncViewOnly": true,
            "vncScaleFit": false,
            "vncRetina": false
        }))
        .unwrap();
    let id = saved["id"].as_str().unwrap().to_string();
    assert_eq!(saved["vncAuth"], json!("vnc-password"));
    assert_eq!(saved["vncSshTunnel"], json!(true));
    assert_eq!(saved["vncQuality"], json!("high"));
    assert_eq!(saved["vncColorDepth"], json!(16));
    assert_eq!(saved["vncClipboard"], json!(false));
    assert_eq!(saved["vncViewOnly"], json!(true));
    assert_eq!(saved["vncScaleFit"], json!(false));
    assert_eq!(saved["vncRetina"], json!(false));

    // 编辑：只改 vnc 字段，凭据留空保持原值
    let edited = store2
        .save_host(&json!({
            "id": id,
            "name": "mac-mini",
            "host": "192.168.1.20",
            "protocol": "vnc",
            "port": 5901,
            "username": "nebula",
            "password": "",
            "vncQuality": "low",
            "vncColorDepth": 8,
            "vncViewOnly": false
        }))
        .unwrap();
    assert_eq!(edited["vncQuality"], json!("low"));
    assert_eq!(edited["vncColorDepth"], json!(8));
    assert_eq!(edited["vncViewOnly"], json!(false));
    assert_eq!(
        edited["vncAuth"],
        json!("vnc-password"),
        "未提交的 vnc 字段应保留原值"
    );
    let full = store2.host_full(&id).unwrap();
    assert_eq!(
        full["password"],
        json!("SuperSecretVnc!"),
        "留空密码不得被清掉"
    );

    // 非法枚举/类型在保存时回落默认档，不把保存卡死
    let normalized = store2
        .save_host(&json!({
            "id": id,
            "host": "192.168.1.20",
            "vncAuth": "bogus",
            "vncQuality": "ultra",
            "vncColorDepth": 12,
            "vncClipboard": "yes"
        }))
        .unwrap();
    assert_eq!(normalized["vncAuth"], json!("ard"));
    assert_eq!(normalized["vncQuality"], json!("auto"));
    assert_eq!(normalized["vncColorDepth"], json!(24));
    assert_eq!(normalized["vncClipboard"], json!(true));

    // 还原成非默认值后做导出/导入往返
    store2
        .save_host(&json!({
            "id": id,
            "host": "192.168.1.20",
            "vncAuth": "ard",
            "vncSshTunnel": true,
            "vncQuality": "medium",
            "vncColorDepth": 8,
            "vncClipboard": false,
            "vncViewOnly": true,
            "vncScaleFit": false,
            "vncRetina": false
        }))
        .unwrap();
    let exported = store2.export_hosts().unwrap();
    let text = serde_json::to_string(&exported).unwrap();
    assert!(!text.contains("SuperSecretVnc!"), "导出不得含明文密码");
    let exported_host = &exported["hosts"][0];
    assert_eq!(exported_host["protocol"], json!("vnc"));
    assert_eq!(exported_host["port"], json!(5901));
    assert_eq!(exported_host["username"], json!("nebula"));
    assert_eq!(exported_host["vncAuth"], json!("ard"));
    assert_eq!(exported_host["vncSshTunnel"], json!(true));
    assert_eq!(exported_host["vncQuality"], json!("medium"));
    assert_eq!(exported_host["vncColorDepth"], json!(8));
    assert_eq!(exported_host["vncClipboard"], json!(false));
    assert_eq!(exported_host["vncViewOnly"], json!(true));
    assert_eq!(exported_host["vncScaleFit"], json!(false));
    assert_eq!(exported_host["vncRetina"], json!(false));

    let fresh = tmp_store("import");
    let imported = fresh.import_hosts(&text, None).unwrap();
    assert_eq!(imported["added"], json!(1));
    assert_eq!(imported["withCredentials"], json!(1));
    let imported_id = fresh.list_hosts()[0]["id"].as_str().unwrap().to_string();
    let imported_full = fresh.host_full(&imported_id).unwrap();
    assert_eq!(imported_full["protocol"], json!("vnc"));
    assert_eq!(imported_full["port"], json!(5901));
    assert_eq!(imported_full["username"], json!("nebula"));
    assert_eq!(imported_full["password"], json!("SuperSecretVnc!"));
    assert_eq!(imported_full["vncAuth"], json!("ard"));
    assert_eq!(imported_full["vncSshTunnel"], json!(true));
    assert_eq!(imported_full["vncQuality"], json!("medium"));
    assert_eq!(imported_full["vncColorDepth"], json!(8));
    assert_eq!(imported_full["vncClipboard"], json!(false));
    assert_eq!(imported_full["vncViewOnly"], json!(true));
    assert_eq!(imported_full["vncScaleFit"], json!(false));
    assert_eq!(imported_full["vncRetina"], json!(false));

    let _ = std::fs::remove_dir_all(&store.dir);
    let _ = std::fs::remove_dir_all(&store2.dir);
    let _ = std::fs::remove_dir_all(&fresh.dir);
}

#[test]
fn host_io_accepts_vnc_protocol_and_rejects_invalid_vnc_fields() {
    // 合法 VNC 条目应零问题通过校验（protocol:vnc + 全部 vnc* 字段）
    let valid = json!({
        "id": "vnc-1",
        "name": "mac",
        "host": "10.0.0.9",
        "protocol": "vnc",
        "username": "nebula",
        "vncAuth": "ard",
        "vncSshTunnel": true,
        "vncQuality": "high",
        "vncColorDepth": 16,
        "vncClipboard": false,
        "vncViewOnly": true,
        "vncScaleFit": false,
        "vncRetina": false
    });
    let issues = host_io::validate_items("{\"hosts\":[]}", &[valid.clone()], 4);
    assert!(
        issues.is_empty(),
        "合法 VNC 条目不应报错: {:?}",
        issues
            .iter()
            .map(|i| (&i.field, &i.reason))
            .collect::<Vec<_>>()
    );

    // 非法字段逐项报错（protocol / vncAuth / vncQuality / vncColorDepth / 布尔）
    let invalid = json!({
        "id": "vnc-2",
        "name": "mac2",
        "host": "10.0.0.10",
        "protocol": "telnet",
        "vncAuth": "kerberos",
        "vncQuality": "ultra",
        "vncColorDepth": 12,
        "vncClipboard": "yes"
    });
    let issues = host_io::validate_items("{\"hosts\":[]}", &[invalid], 4);
    let has = |field: &str, needle: &str| {
        issues
            .iter()
            .any(|i| i.field == field && i.reason.contains(needle))
    };
    assert!(has("protocol", "ssh、rdp 或 vnc"), "{issues:?}");
    assert!(has("vncAuth", "ard 或 vnc-password"), "{issues:?}");
    assert!(
        has("vncQuality", "auto / high / medium / low"),
        "{issues:?}"
    );
    assert!(has("vncColorDepth", "24 / 16 / 8"), "{issues:?}");
    assert!(has("vncClipboard", "布尔值"), "{issues:?}");

    // ARD 用户名/密码 UTF-8 字节数 > 64 在导入校验阶段即拦截
    let overlong = json!({
        "id": "vnc-3",
        "name": "mac3",
        "host": "10.0.0.11",
        "protocol": "vnc",
        "vncAuth": "ard",
        "username": "u".repeat(65),
        "password": "p".repeat(65)
    });
    let issues = host_io::validate_items("{\"hosts\":[]}", &[overlong], 4);
    assert!(
        issues
            .iter()
            .any(|i| i.field == "username" && i.reason.contains("64 字节")),
        "{issues:?}"
    );
    assert!(
        issues
            .iter()
            .any(|i| i.field == "password" && i.reason.contains("64 字节")),
        "{issues:?}"
    );

    // duplicate_key 纳入全部 vnc* 字段：仅 vncQuality 不同不算重复，完全相同才报重复
    let mut a = valid.clone();
    a["name"] = json!("same-name");
    let mut b = a.clone();
    b["id"] = json!("vnc-1b");
    b["vncQuality"] = json!("low");
    let issues = host_io::validate_items("{\"hosts\":[]}", &[a.clone(), b], 4);
    assert!(
        !issues
            .iter()
            .any(|i| i.field == "host" && i.reason.contains("重复")),
        "vnc 字段不同不应判重复: {issues:?}"
    );
    let mut c = a.clone();
    c["id"] = json!("vnc-1c");
    let issues = host_io::validate_items("{\"hosts\":[]}", &[a, c], 4);
    assert!(
        issues
            .iter()
            .any(|i| i.field == "host" && i.reason.contains("重复")),
        "同配置 VNC 条目应判重复: {issues:?}"
    );
}

/// 浮点/局部测试辅助避免未使用告警：DuplexStream 仅用于类型标注。
#[allow(dead_code)]
async fn _type_check(_io: DuplexStream) {}
