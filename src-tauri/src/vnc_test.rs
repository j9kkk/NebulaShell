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
use russh::server::{Auth, Msg as ServerMsg, Session as ServerSession};
use russh::Channel as ServerChannel;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use vnc::{Rect, VncError};

use crate::config::Store;
use crate::host_io;
use crate::remote_frame::{
    decode_frame_packet, FramePacket, FrameSink, FRAME_KIND_DIRTY, FRAME_KIND_FULL,
    FRAME_VERSION_RGB24, FRAME_VERSION_RGB24_DEFLATE,
};
use crate::ssh::{BoxStream, SetupHandles, SshService};
use crate::vnc::{
    map_vnc_error, validate_ard_credentials, AppleRfbVersionStream, FrameBuffer, VncEmitter,
    VncInputPayload, VncService, VncSettings,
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
    vnc_password_server_handshake_with_version(io, b"RFB 003.008\n", password).await;
}

/// 按服务端自报版本串做 Type 2（VNC 密码）握手，并断言客户端回的是 3.8。
async fn vnc_password_server_handshake_with_version<S>(
    io: &mut S,
    server_version: &[u8; 12],
    password: &str,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    io.write_all(server_version).await.unwrap();
    let mut version = [0u8; 12];
    io.read_exact(&mut version).await.unwrap();
    assert_eq!(
        &version, b"RFB 003.008\n",
        "客户端必须回 3.8 握手，macOS 15+ 才接受 VNC 密码认证"
    );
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

/// 读取客户端下一条消息（周期性 `FramebufferUpdateRequest` 返回为 `ClientMsg::Refresh`，由调用方按需跳过）。
async fn read_client_msg<S>(io: &mut S) -> ClientMsg
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut kind = [0u8; 1];
    io.read_exact(&mut kind).await.unwrap();
    match kind[0] {
        3 => {
            let mut rest = [0u8; 9];
            io.read_exact(&mut rest).await.unwrap();
            ClientMsg::Refresh
        }
        4 => {
            let mut rest = [0u8; 7];
            io.read_exact(&mut rest).await.unwrap();
            // rest 布局：down(1) padding(2) keysym(4)
            let down = rest[0] != 0;
            let keysym = u32::from_be_bytes([rest[3], rest[4], rest[5], rest[6]]);
            ClientMsg::Key { keysym, down }
        }
        5 => {
            let mut rest = [0u8; 5];
            io.read_exact(&mut rest).await.unwrap();
            ClientMsg::Pointer {
                mask: rest[0],
                x: u16::from_be_bytes([rest[1], rest[2]]),
                y: u16::from_be_bytes([rest[3], rest[4]]),
            }
        }
        6 => {
            let mut rest = [0u8; 7];
            io.read_exact(&mut rest).await.unwrap();
            let len = u32::from_be_bytes([rest[3], rest[4], rest[5], rest[6]]) as usize;
            let mut text = vec![0u8; len];
            io.read_exact(&mut text).await.unwrap();
            ClientMsg::CutText(String::from_utf8(text).unwrap())
        }
        other => panic!("意外的客户端消息类型: {other}"),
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

/// 带真实 Store 的 VncService：用于从主机配置走完整 `connect_with_emitter` 链路。
fn service_with_store() -> (Arc<Store>, Arc<VncService>) {
    let dir = std::env::temp_dir().join(format!(
        "nebula-vnc-store-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let store = Arc::new(Store::load_plain(dir));
    let ssh = Arc::new(SshService::new(store.clone(), Default::default()));
    let service = VncService::new(store.clone(), ssh);
    (store, service)
}

/// mock sshd：只接受密码认证，收到 `direct_tcpip` 后在该通道里跑 mock RFB 服务端。
/// 用来验证 VNC 经真实 SSH 加密转发（同主机 22 或跳板机）而不降级明文。
struct TunnelSshd {
    seen: Arc<std::sync::Mutex<Vec<(String, u32)>>>,
}

#[async_trait::async_trait]
impl russh::server::Handler for TunnelSshd {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, _password: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: ServerChannel<ServerMsg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        _session: &mut ServerSession,
    ) -> Result<bool, Self::Error> {
        self.seen
            .lock()
            .unwrap()
            .push((host_to_connect.to_string(), port_to_connect));
        tokio::spawn(async move {
            let mut io = channel.into_stream();
            ard_server_handshake(&mut io, "nebula", "p@ss-中文", 512).await;
            server_init(&mut io, 320, 240, "mac-tunneled").await;
            read_client_setup(&mut io, 3).await;
            send_raw_frame(
                &mut io,
                Rect {
                    x: 0,
                    y: 0,
                    width: 2,
                    height: 2,
                },
                &pixels_2x2(),
            )
            .await;
            drain_until_eof(&mut io).await;
        });
        Ok(true)
    }
}

async fn start_tunnel_sshd() -> (u16, Arc<std::sync::Mutex<Vec<(String, u32)>>>) {
    let config = Arc::new(russh::server::Config {
        keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
        auth_rejection_time: Duration::from_millis(0),
        auth_rejection_time_initial: Some(Duration::from_millis(0)),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen_loop = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                break;
            };
            let handler = TunnelSshd {
                seen: seen_loop.clone(),
            };
            tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
        }
    });
    (port, seen)
}

async fn start_test_session(
    service: &Arc<VncService>,
    host: Value,
    session_id: &str,
    stream: BoxStream,
    emit: VncEmitter,
    frames: Option<&Frames>,
    compress: bool,
) -> Result<Value, String> {
    let settings = VncSettings::from_host(&host);
    service
        .start_session(
            host,
            session_id.to_string(),
            stream,
            SetupHandles::default(),
            settings,
            compress,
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
            true,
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
        assert_eq!(
            full.version, FRAME_VERSION_RGB24_DEFLATE,
            "compress_frames=true 时大帧应走 v4 deflate"
        );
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
            true,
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

/// macOS 15+ 屏幕共享在「VNC 密码」模式仍自报 `RFB 003.889`：若原样喂给
/// vnc-rs，它按 RFC 6143 兜底解析成 3.3 并回 `RFB 003.003`，服务端直接拒连。
#[tokio::test]
async fn vnc_password_apple_rfb_003_889_handshake_normalized_to_3_8() {
    tokio::time::timeout(TIMEOUT, async {
        let (client_io, mut server_io) = tokio::io::duplex(1 << 20);
        let server = tokio::spawn(async move {
            vnc_password_server_handshake_with_version(&mut server_io, APPLE_VERSION, "vncpw")
                .await;
            server_init(&mut server_io, 800, 600, "mac-apple-vnc").await;
            read_client_setup(&mut server_io, 3).await;
            drain_until_eof(&mut server_io).await;
        });

        let service = test_service();
        let events = Events::default();
        let frames = Frames::default();
        let host = json!({
            "id": "host-apple-type2",
            "host": "192.168.1.12",
            "protocol": "vnc",
            "vncAuth": "vnc-password",
            "password": "vncpw",
        });
        let result = start_test_session(
            &service,
            host,
            "vnc-apple-type2-1",
            Box::new(client_io),
            events.emitter(),
            Some(&frames),
            true,
        )
        .await
        .expect("macOS 003.889 + VNC 密码握手应成功");
        assert_eq!(result["width"], json!(800));
        assert_eq!(result["height"], json!(600));
        assert_eq!(result["desktopName"], json!("mac-apple-vnc"));
        assert_eq!(result["authMode"], json!("vnc-password"));

        service.disconnect("vnc-apple-type2-1").await.unwrap();
        server.await.unwrap();
    })
    .await
    .expect("003.889 Type 2 回环超时");
}

// ───────────────── RFB 版本串流包装器 / ARD 拒认错误映射 ─────────────────

/// 经 `AppleRfbVersionStream` 读取 mock 服务端按 `server_chunk` 字节分片写入的
/// `payload`，调用方每次最多读 `client_chunk` 字节，返回读到的全部字节。
async fn read_through_version_stream(
    payload: &[u8],
    normalize: bool,
    server_chunk: usize,
    client_chunk: usize,
) -> Vec<u8> {
    let (client_io, mut server_io) = tokio::io::duplex(1 << 16);
    let payload = payload.to_vec();
    let server = tokio::spawn(async move {
        for chunk in payload.chunks(server_chunk) {
            server_io.write_all(chunk).await.unwrap();
            server_io.flush().await.unwrap();
        }
    });
    let mut stream = AppleRfbVersionStream::new(client_io, normalize);
    let mut out = Vec::new();
    let mut buf = vec![0u8; client_chunk];
    loop {
        let n = stream.read(&mut buf).await.unwrap();
        if n == 0 {
            break;
        }
        out.extend_from_slice(&buf[..n]);
    }
    server.await.unwrap();
    out
}

#[tokio::test]
async fn apple_rfb_version_stream_normalizes_003_889_with_short_reads() {
    let mut payload = APPLE_VERSION.to_vec();
    payload.extend_from_slice(b"REST-OF-HANDSHAKE");
    let mut expected = b"RFB 003.008\n".to_vec();
    expected.extend_from_slice(b"REST-OF-HANDSHAKE");

    // 3 字节分片到达 + 调用方每次只读 1 字节：首 12 字节归一，后续字节原样透传
    let out = read_through_version_stream(&payload, true, 3, 1).await;
    assert_eq!(out, expected);

    // 整段一次到达 + 大缓冲读取，结果一致
    let out = read_through_version_stream(&payload, true, payload.len(), 4096).await;
    assert_eq!(out, expected);
}

#[tokio::test]
async fn apple_rfb_version_stream_passes_through_other_versions_and_ard_mode() {
    for version in [&b"RFB 003.008\n"[..], b"RFB 003.003\n", b"RFB 003.007\n"] {
        let mut payload = version.to_vec();
        payload.extend_from_slice(b"TAIL");
        let out = read_through_version_stream(&payload, true, 5, 3).await;
        assert_eq!(out, payload, "非 003.889 版本串必须原样透传");
    }

    // ARD 模式（normalize=false）：003.889 也不替换，交给 vnc-rs 自己识别
    let mut payload = APPLE_VERSION.to_vec();
    payload.extend_from_slice(b"TAIL");
    let out = read_through_version_stream(&payload, false, 4, 2).await;
    assert_eq!(out, payload, "ARD 模式必须原样透传 RFB 003.889");
}

#[tokio::test]
async fn apple_rfb_version_stream_passes_through_truncated_eof() {
    // 服务端不足 12 字节就断开：已读部分原样放出，不吞字节也不误归一
    let out = read_through_version_stream(b"RFB 003", true, 2, 4).await;
    assert_eq!(out, b"RFB 003");
}

#[test]
fn ard_auth_failed_reason_maps_to_chinese_troubleshooting() {
    let msg = map_vnc_error(VncError::ArdAuthFailed(
        "Authentication or authorization failure".to_string(),
    ));
    assert!(
        msg.contains("ARD 认证失败: Authentication or authorization failure"),
        "必须保留服务端原始原因: {msg}"
    );
    assert!(
        msg.contains("whoami"),
        "应提示用 whoami 核对短用户名: {msg}"
    );
    assert!(
        msg.contains("系统登录密码"),
        "应提示核对系统登录密码: {msg}"
    );
    assert!(
        msg.contains("系统设置 → 通用 → 共享"),
        "应提示共享设置路径: {msg}"
    );
    assert!(msg.contains("屏幕共享"), "应提示开启屏幕共享并授权: {msg}");
    assert!(
        msg.contains("VNC 密码"),
        "应提示独立 VNC 密码改选「VNC 密码」模式: {msg}"
    );

    // 命中判定不区分大小写
    let lower = map_vnc_error(VncError::ArdAuthFailed(
        "authentication or authorization failure".to_string(),
    ));
    assert!(lower.contains("whoami"), "小写原因也要附中文排障指引");

    // 其它原因保持原文案，不误附指引
    let other = map_vnc_error(VncError::ArdAuthFailed("connection closed".to_string()));
    assert_eq!(other, "ARD 认证失败: connection closed");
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
            true,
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
            true,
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
            true,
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

/// `compression` 开关在会话链路上的版本区分：false 时整帧/脏帧都必须是未压缩 v3，
/// 前端没有 `DecompressionStream` 也能直接读 RGB24。
#[tokio::test]
async fn compression_disabled_emits_uncompressed_v3_frames() {
    tokio::time::timeout(TIMEOUT, async {
        let (client_io, mut server_io) = tokio::io::duplex(1 << 20);
        let server = tokio::spawn(async move {
            ard_server_handshake(&mut server_io, "nebula", "p@ss-中文", 512).await;
            server_init(&mut server_io, 1024, 768, "mac-nocompress").await;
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
        start_test_session(
            &service,
            ard_host(),
            "vnc-nocompress-1",
            Box::new(client_io),
            events.emitter(),
            Some(&frames),
            false,
        )
        .await
        .expect("压缩关闭时应正常握手");

        let packets = frames.wait_for(|p| p.len() >= 2).await;
        let full = decode_or_panic(&packets[0]);
        assert_eq!(full.kind, FRAME_KIND_FULL);
        assert_eq!(
            full.version, FRAME_VERSION_RGB24,
            "compress=false 必须发未压缩 v3"
        );
        assert_eq!(full.pixels.len(), 1024 * 768 * 3);
        let dirty = decode_or_panic(&packets[1]);
        assert_eq!(dirty.kind, FRAME_KIND_DIRTY);
        assert_eq!(dirty.version, FRAME_VERSION_RGB24);
        assert_eq!(dirty.pixels.len(), 64 * 64 * 3);

        service.disconnect("vnc-nocompress-1").await.unwrap();
        server.await.unwrap();
    })
    .await
    .expect("压缩开关回环超时");
}

#[test]
fn frame_buffer_compression_switch_controls_nbfr_version() {
    let mut fb = FrameBuffer::new(128, 128);
    assert!(fb.compression(), "默认允许 deflate");
    // 整屏纯色 ≥4KB：开压缩时压缩后显著变小 → v4
    fb.blit_rgba(
        Rect {
            x: 0,
            y: 0,
            width: 128,
            height: 128,
        },
        &solid_rgba(128, 128, [7, 8, 9]),
    );
    let full_v4 = decode_or_panic(&fb.full_packet());
    assert_eq!(full_v4.kind, FRAME_KIND_FULL);
    assert_eq!(full_v4.version, FRAME_VERSION_RGB24_DEFLATE);
    let dirty_v4 = decode_or_panic(&fb.take_dirty_packets()[0]);
    assert_eq!(dirty_v4.version, FRAME_VERSION_RGB24_DEFLATE);

    // 关压缩 → 所有帧固定 v3 裸 RGB24
    fb.set_compression(false);
    assert!(!fb.compression());
    let full_v3 = decode_or_panic(&fb.full_packet());
    assert_eq!(full_v3.version, FRAME_VERSION_RGB24);
    assert_eq!(full_v3.pixels.len(), 128 * 128 * 3);
    fb.blit_rgba(
        Rect {
            x: 0,
            y: 0,
            width: 64,
            height: 64,
        },
        &solid_rgba(64, 64, [1, 2, 3]),
    );
    let dirty_v3 = decode_or_panic(&fb.take_dirty_packets()[0]);
    assert_eq!(dirty_v3.version, FRAME_VERSION_RGB24);
    assert_eq!(dirty_v3.pixels.len(), 64 * 64 * 3);
}

// ───────────────────────── SSH 隧道（真实加密转发） ─────────────────────────

/// `vncSshTunnel=true` 且无 `jumpIds`：必须经同主机自身 SSH 的 `direct_tcpip`
/// 转发到 127.0.0.1:vnc_port，且 `tunneled` 按真实 SSH 句柄返回 true。
#[tokio::test]
async fn vnc_ssh_tunnel_without_jump_uses_same_host_ssh_forwarding() {
    tokio::time::timeout(TIMEOUT, async {
        let (ssh_port, seen) = start_tunnel_sshd().await;
        let (store, service) = service_with_store();
        let saved = store
            .save_host(&json!({
                "name": "mac-tunnel",
                "host": "127.0.0.1",
                "port": 5999,
                "protocol": "vnc",
                "username": "nebula",
                "password": "p@ss-中文",
                "authType": "password",
                "vncSshTunnel": true
            }))
            .unwrap();
        let host_id = saved["id"].as_str().unwrap().to_string();
        service.set_ssh_tunnel_port(ssh_port);

        let events = Events::default();
        let frames = Frames::default();
        let result = service
            .connect_with_emitter(
                &host_id,
                Some("vnc-tun-1".to_string()),
                true,
                Some(frames.sink()),
                events.emitter(),
            )
            .await
            .expect("同主机 SSH 隧道应建立并完成 VNC 握手");
        assert_eq!(result["sessionId"], json!("vnc-tun-1"));
        assert_eq!(result["tunneled"], json!(true));
        assert_eq!(result["desktopName"], json!("mac-tunneled"));
        assert_eq!(result["width"], json!(320));
        assert_eq!(
            *seen.lock().unwrap(),
            vec![("127.0.0.1".to_string(), 5999u32)],
            "同主机隧道必须 direct_tcpip 到本机配置的 VNC 端口"
        );
        let connected = events
            .states("vnc-tun-1")
            .into_iter()
            .find(|s| s["state"] == json!("connected"))
            .expect("应发出 connected 状态");
        assert_eq!(connected["tunneled"], json!(true));

        frames.wait_for(|p| p.len() >= 2).await;
        service.disconnect("vnc-tun-1").await.unwrap();
    })
    .await
    .expect("同主机 SSH 隧道用例超时");
}

/// 有 `jumpIds` 时走跳板机 `direct_tcpip` 隧道，`tunneled` 同样按真实句柄返回 true。
#[tokio::test]
async fn vnc_ssh_jump_tunnel_is_encrypted_and_end_to_end() {
    tokio::time::timeout(TIMEOUT, async {
        let (ssh_port, seen) = start_tunnel_sshd().await;
        let (store, service) = service_with_store();
        let jump = store
            .save_host(&json!({
                "name": "jump",
                "host": "127.0.0.1",
                "port": ssh_port,
                "protocol": "ssh",
                "username": "nebula",
                "password": "***",
                "authType": "password"
            }))
            .unwrap();
        let jump_id = jump["id"].as_str().unwrap().to_string();
        let target = store
            .save_host(&json!({
                "name": "mac-via-jump",
                "host": "10.9.9.9",
                "port": 5900,
                "protocol": "vnc",
                "username": "nebula",
                "password": "p@ss-中文",
                "authType": "password",
                "jumpIds": [jump_id]
            }))
            .unwrap();
        let host_id = target["id"].as_str().unwrap().to_string();

        let events = Events::default();
        let frames = Frames::default();
        let result = service
            .connect_with_emitter(
                &host_id,
                Some("vnc-jump-1".to_string()),
                true,
                Some(frames.sink()),
                events.emitter(),
            )
            .await
            .expect("跳板 SSH 隧道应建立并完成 VNC 握手");
        assert_eq!(result["tunneled"], json!(true));
        assert_eq!(result["desktopName"], json!("mac-tunneled"));
        assert_eq!(
            *seen.lock().unwrap(),
            vec![("10.9.9.9".to_string(), 5900u32)],
            "跳板机应对目标 VNC 主机:端口建立 direct_tcpip"
        );

        frames.wait_for(|p| p.len() >= 2).await;
        service.disconnect("vnc-jump-1").await.unwrap();
    })
    .await
    .expect("跳板 SSH 隧道用例超时");
}

/// `vncSshTunnel=true` 但 SSH 不可达时必须明确报错，绝不降级明文直连 VNC 端口。
#[tokio::test]
async fn vnc_ssh_tunnel_failure_never_falls_back_to_plaintext() {
    tokio::time::timeout(TIMEOUT, async {
        // 明文 VNC 监听：若代码错误降级直连，这里会收到连接并成功握手
        let plain = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let plain_port = plain.local_addr().unwrap().port();
        let accepted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let accepted_loop = accepted.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = plain.accept().await else {
                    break;
                };
                accepted_loop.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                tokio::spawn(async move {
                    ard_server_handshake(&mut sock, "nebula", "p@ss-中文", 512).await;
                    server_init(&mut sock, 320, 240, "plain-fallback").await;
                    read_client_setup(&mut sock, 3).await;
                    drain_until_eof(&mut sock).await;
                });
            }
        });
        // 取一个已关闭的端口作为同主机 SSH 端口：连接应立刻被拒
        let closed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = closed.local_addr().unwrap().port();
        drop(closed);

        let (store, service) = service_with_store();
        let saved = store
            .save_host(&json!({
                "name": "mac-no-fallback",
                "host": "127.0.0.1",
                "port": plain_port,
                "protocol": "vnc",
                "username": "nebula",
                "password": "***",
                "authType": "password",
                "vncSshTunnel": true
            }))
            .unwrap();
        let host_id = saved["id"].as_str().unwrap().to_string();
        service.set_ssh_tunnel_port(closed_port);
        let events = Events::default();
        let err = service
            .connect_with_emitter(
                &host_id,
                Some("vnc-nofb-1".into()),
                true,
                None,
                events.emitter(),
            )
            .await
            .unwrap_err();
        assert!(
            err.contains("SSH") || err.contains("隧道"),
            "错误应说明 SSH 隧道建立失败: {err}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            accepted.load(std::sync::atomic::Ordering::Relaxed),
            0,
            "SSH 隧道失败不得降级明文直连 VNC 端口"
        );
        assert_eq!(service.active_sessions(), 0);
        assert!(service.session_ids().await.is_empty());
        assert!(
            events.states("vnc-nofb-1").iter().any(|s| {
                s["state"] == json!("error")
                    && s["message"]
                        .as_str()
                        .is_some_and(|m| m.contains("SSH") || m.contains("隧道"))
            }),
            "应发出带明确原因的 error 状态"
        );
    })
    .await
    .expect("隧道失败防降级用例超时");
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
            true,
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

/// 仅改 VNC 字段的两台主机判 conflict 时，diff 必须逐项列出 8 个 `vnc*` 变化，
/// 不能给用户一个空 diff（与 `fields_identical` 一一对应）。
#[test]
fn vnc_import_conflict_diff_lists_all_vnc_fields() {
    let dir = std::env::temp_dir().join(format!(
        "nebula-vnc-diff-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let store = Store::load_plain(dir);
    let saved = store
        .save_host(&json!({
            "name": "mac-diff",
            "host": "192.168.1.50",
            "port": 5900,
            "protocol": "vnc",
            "username": "nebula",
            "password": "***"
        }))
        .unwrap();
    let id = saved["id"].as_str().unwrap().to_string();
    let doc = json!({
        "version": 4,
        "hosts": [{
            "id": id,
            "name": "mac-diff",
            "host": "192.168.1.50",
            "port": 5900,
            "protocol": "vnc",
            "username": "nebula",
            "vncAuth": "vnc-password",
            "vncQuality": "high",
            "vncColorDepth": 16,
            "vncSshTunnel": true,
            "vncClipboard": false,
            "vncViewOnly": true,
            "vncScaleFit": false,
            "vncRetina": false
        }]
    });
    let text = serde_json::to_string(&doc).unwrap();
    let out = store.inspect_hosts_detailed(&text, None).unwrap();
    assert_eq!(
        out["rows"][0]["kind"],
        json!("conflict"),
        "仅 VNC 字段不同的同 id 主机应判 conflict: {out}"
    );
    let diff = out["rows"][0]["diff"]
        .as_array()
        .expect("conflict 应有 diff 数组");
    let joined = diff
        .iter()
        .filter_map(|v| v.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    for label in [
        "VNC 认证",
        "VNC 画质",
        "VNC 色深",
        "VNC SSH 隧道",
        "VNC 剪贴板",
        "VNC 只读",
        "VNC 适应窗口",
        "VNC Retina",
    ] {
        assert!(joined.contains(label), "冲突 diff 缺 {label}: {joined}");
    }
    assert!(
        diff.len() >= 8,
        "8 个 vnc* 字段变化应逐项列出（实际 {} 项）: {joined}",
        diff.len()
    );
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// `host_io` 中 VNC 枚举/布尔字段的校验问题必须稳定映射到 `E_ENUM`，
/// 不能落入兜底 `E_ROW`（前端按错误码分类）。
#[test]
fn host_io_vnc_field_issues_map_to_enum_codes() {
    let invalid = json!({
        "id": "vnc-code-1",
        "name": "mac-code",
        "host": "10.0.0.20",
        "protocol": "vnc",
        "vncAuth": "kerberos",
        "vncQuality": "ultra",
        "vncColorDepth": 12,
        "vncSshTunnel": "yes",
        "vncClipboard": 1,
        "vncViewOnly": "no",
        "vncScaleFit": 0,
        "vncRetina": 0
    });
    let issues = host_io::validate_items("{\"hosts\":[]}", &[invalid], 4);
    for field in [
        "vncAuth",
        "vncQuality",
        "vncColorDepth",
        "vncSshTunnel",
        "vncClipboard",
        "vncViewOnly",
        "vncScaleFit",
        "vncRetina",
    ] {
        let issue = issues
            .iter()
            .find(|i| i.field == field)
            .unwrap_or_else(|| panic!("缺少 {field} 的校验问题: {issues:?}"));
        assert_eq!(
            issue.code(),
            "E_ENUM",
            "{field} 的问题应映射为 E_ENUM（实际 {}）",
            issue.code()
        );
    }
}

/// AC3：VNC 空闲退避步进（2→8→20→50 封顶）与有帧/输入后的重置。
#[test]
fn idle_backoff_steps_up_and_resets() {
    let mut backoff = crate::vnc::IdleBackoff::new();
    assert_eq!(backoff.next_delay(), Duration::from_millis(2));
    assert_eq!(backoff.next_delay(), Duration::from_millis(8));
    assert_eq!(backoff.next_delay(), Duration::from_millis(20));
    assert_eq!(backoff.next_delay(), Duration::from_millis(50));
    assert_eq!(backoff.next_delay(), Duration::from_millis(50), "封顶 50ms");
    backoff.reset();
    assert_eq!(
        backoff.next_delay(),
        Duration::from_millis(2),
        "有帧/输入后立即重置为 2ms"
    );
}

/// VNC 全帧重同步命令与脏瓦片清理。
#[tokio::test]
async fn vnc_resync_dispatches_command_and_clears_dirty_tiles() {
    let store = Arc::new(tmp_store("vnc-resync"));
    let ssh = Arc::new(SshService::new(
        store.clone(),
        crate::ssh::RemoteTargets::default(),
    ));
    let svc = VncService::new(store.clone(), ssh);

    let rx = svc.install_test_session("vnc-resync-1").await;
    svc.resync("vnc-resync-1").await.expect("vnc resync");
    assert!(matches!(rx.try_recv(), Ok(crate::vnc::VncCommand::Resync)));

    let mut fb = FrameBuffer::new(128, 128);
    fb.blit_rgba(
        vnc::Rect {
            x: 0,
            y: 0,
            width: 4,
            height: 4,
        },
        &vec![255u8; 4 * 4 * 4],
    );
    assert!(fb.has_dirty());
    fb.clear_dirty();
    assert!(!fb.has_dirty());

    let _ = std::fs::remove_dir_all(&store.dir);
}

/// F-004 回归（Sol R1 Major #3/#4/#5/#6）：
/// 1. VNC 空闲刷新按距最后活跃时长阶梯放缓（30ms 空轮询不降频，500ms/2s/5s 逐步到 350ms）；
/// 2. 满队时按键按下有界拒绝，但按键释放/鼠标松开、Resync、Disconnect 均不丢失；
/// 3. disconnect() 发出的独立 watch 信号真正可打断阻塞中的帧泵任务。
#[tokio::test]
async fn vnc_idle_backoff_throttles_refresh_and_bounds_command_queue() {
    let t0 = std::time::Instant::now();
    let mut backoff = crate::vnc::IdleBackoff::with_now(t0);
    // 连续多次空轮询（累计仅 30ms）不应把活跃桌面降到 350ms（~3 FPS）
    for _ in 0..10 {
        let _ = backoff.next_delay();
    }
    assert_eq!(
        backoff.refresh_interval_at(t0 + Duration::from_millis(40)),
        Duration::from_millis(33),
        "活跃期内即便服务端 40ms 才响应，刷新间隔仍应维持 33ms (~30fps)"
    );
    assert_eq!(
        backoff.refresh_interval_at(t0 + Duration::from_millis(600)),
        Duration::from_millis(66)
    );
    assert_eq!(
        backoff.refresh_interval_at(t0 + Duration::from_millis(2500)),
        Duration::from_millis(150)
    );
    assert_eq!(
        backoff.refresh_interval_at(t0 + Duration::from_secs(6)),
        Duration::from_millis(350),
        "真正静止超过 5s 后收敛至 350ms 封顶"
    );
    backoff.record_activity_at(t0 + Duration::from_secs(6));
    assert_eq!(
        backoff.refresh_interval_at(t0 + Duration::from_secs(6) + Duration::from_millis(20)),
        Duration::from_millis(33),
        "有帧或输入复位后立即恢复 33ms"
    );

    let store = Arc::new(tmp_store("vnc-bounded"));
    let ssh = Arc::new(SshService::new(
        store.clone(),
        crate::ssh::RemoteTargets::default(),
    ));
    let svc = VncService::new(store.clone(), ssh);
    let (rx, mut disconnect_rx) = svc
        .install_test_session_with_disconnect("vnc-bound-1")
        .await;

    // 填满常规上限 VNC_CMD_QUEUE_CAP
    for _ in 0..crate::vnc::VNC_CMD_QUEUE_CAP {
        svc.send_input(
            "vnc-bound-1",
            crate::vnc::VncInputPayload::Key {
                keysym: 0x61,
                down: true,
            },
        )
        .await
        .expect("队列未满应成功");
    }
    let overflow_press = svc
        .send_input(
            "vnc-bound-1",
            crate::vnc::VncInputPayload::Key {
                keysym: 0x62,
                down: true,
            },
        )
        .await;
    assert!(overflow_press.is_err(), "超过有界队列容量的新按下必须拒绝");

    // 满队时按键抬起与 Resync 绝不能丢失
    svc.send_input(
        "vnc-bound-1",
        crate::vnc::VncInputPayload::Key {
            keysym: 0x61,
            down: false,
        },
    )
    .await
    .expect("满队下按键抬起必须进入释放预留槽");
    svc.resync("vnc-bound-1")
        .await
        .expect("满队下 resync 不得丢失");
    assert!(
        matches!(rx.try_recv(), Ok(crate::vnc::VncCommand::Resync)),
        "消费者必须实际观测到 Resync"
    );

    // Sol R2 Major #1 & #2:
    // (a) 双键按下 button_mask=3 后满队，部分松开 button_mask=3→1 必须被识别为释放并入队；
    // (b) 溢出释放登记后腾槽再压入新 keydown，补偿释放必须严格先于新 keydown 出队；
    // (c) 溢出释放队列达上限时，下一个不同键 keyup 必须诚实返回 Err 而非静默 Ok 丢弃。
    let (rx2, _disc2) = svc
        .install_test_session_with_disconnect("vnc-bound-2")
        .await;
    svc.send_input(
        "vnc-bound-2",
        crate::vnc::VncInputPayload::Pointer {
            x: 10,
            y: 20,
            button_mask: 3,
        },
    )
    .await
    .unwrap();
    for _ in 1..crate::vnc::VNC_CMD_QUEUE_CAP {
        svc.send_input(
            "vnc-bound-2",
            crate::vnc::VncInputPayload::Key {
                keysym: 0x61,
                down: true,
            },
        )
        .await
        .unwrap();
    }
    // 队列已满（256），此时部分松开左键/右键 button_mask: 3 -> 1 必须成功入队
    svc.send_input(
        "vnc-bound-2",
        crate::vnc::VncInputPayload::Pointer {
            x: 10,
            y: 20,
            button_mask: 1,
        },
    )
    .await
    .expect("满队下部分鼠标键释放 (3 -> 1) 必须被接受");
    // 填满剩余释放预留槽，再登记一条溢出键释放 0x9999
    for _ in 1..crate::vnc::VNC_RELEASE_RESERVE {
        svc.send_input(
            "vnc-bound-2",
            crate::vnc::VncInputPayload::Key {
                keysym: 0x61,
                down: false,
            },
        )
        .await
        .unwrap();
    }
    svc.send_input(
        "vnc-bound-2",
        crate::vnc::VncInputPayload::Key {
            keysym: 0x9999,
            down: false,
        },
    )
    .await
    .expect("溢出释放应进入有序溢出队列");
    // 腾槽到 < 256 后接受新 keydown(0x7777)，验证 0x9999 释放严格先于 0x7777 按下出队
    let mut saw_partial_release = false;
    for _ in 0..(crate::vnc::VNC_RELEASE_RESERVE + 3) {
        if let Ok(crate::vnc::VncCommand::Input(crate::vnc::VncInputPayload::Pointer {
            button_mask: 1,
            ..
        })) = rx2.try_recv()
        {
            saw_partial_release = true;
        }
    }
    svc.send_input(
        "vnc-bound-2",
        crate::vnc::VncInputPayload::Key {
            keysym: 0x7777,
            down: true,
        },
    )
    .await
    .expect("腾槽后新 keydown 应被接受");
    let mut overflow_rel_pos = None;
    let mut new_down_pos = None;
    let mut seq = 0usize;
    while let Ok(cmd) = rx2.try_recv() {
        match cmd {
            crate::vnc::VncCommand::Input(crate::vnc::VncInputPayload::Pointer {
                button_mask: 1,
                ..
            }) => saw_partial_release = true,
            crate::vnc::VncCommand::Input(crate::vnc::VncInputPayload::Key {
                keysym: 0x9999,
                down: false,
            }) => overflow_rel_pos = Some(seq),
            crate::vnc::VncCommand::Input(crate::vnc::VncInputPayload::Key {
                keysym: 0x7777,
                down: true,
            }) => new_down_pos = Some(seq),
            _ => {}
        }
        seq += 1;
    }
    assert!(saw_partial_release, "部分鼠标释放 3 -> 1 必须实际出队");
    assert!(
        overflow_rel_pos.is_some()
            && new_down_pos.is_some()
            && overflow_rel_pos.unwrap() < new_down_pos.unwrap(),
        "VNC 补偿释放 ({overflow_rel_pos:?}) 必须先于后续新 keydown ({new_down_pos:?}) 出队"
    );

    // 验证溢出释放队列满时绝不静默返回 Ok 丢弃
    for _ in 0..(crate::vnc::VNC_CMD_QUEUE_CAP + crate::vnc::VNC_RELEASE_RESERVE) {
        svc.send_input(
            "vnc-bound-2",
            crate::vnc::VncInputPayload::Key {
                keysym: 0x61,
                down: false,
            },
        )
        .await
        .unwrap();
    }
    for k in 0..crate::vnc::VNC_OVERFLOW_RELEASE_CAP {
        svc.send_input(
            "vnc-bound-2",
            crate::vnc::VncInputPayload::Key {
                keysym: 0x1000 + k as u32,
                down: false,
            },
        )
        .await
        .unwrap();
    }
    let overflow_reject = svc
        .send_input(
            "vnc-bound-2",
            crate::vnc::VncInputPayload::Key {
                keysym: 0x99999,
                down: false,
            },
        )
        .await;
    assert!(
        overflow_reject.is_err(),
        "溢出释放队列满后新不同键释放必须诚实返回 Err 而非静默返回 Ok 丢弃"
    );

    // Sol R3 Major #1 & #2:
    // (a) 满队+预留满时 3 -> 1 -> 2 必须完整保留 mask=1 与 mask=2 两条独立过渡事件，不得覆盖吞掉 mask=1；
    // (b) 持续高频 Resync 绝不能饿死溢出释放。
    let (rx3, _disc3) = svc
        .install_test_session_with_disconnect("vnc-bound-3")
        .await;
    svc.send_input(
        "vnc-bound-3",
        crate::vnc::VncInputPayload::Pointer {
            x: 1,
            y: 1,
            button_mask: 3,
        },
    )
    .await
    .unwrap();
    for _ in 1..(crate::vnc::VNC_CMD_QUEUE_CAP + crate::vnc::VNC_RELEASE_RESERVE) {
        svc.send_input(
            "vnc-bound-3",
            crate::vnc::VncInputPayload::Key {
                keysym: 0x61,
                down: false,
            },
        )
        .await
        .unwrap();
    }
    // 进入 overflow_releases 的连续掩码切换：3 -> 1（含同掩码坐标合并） -> 2
    svc.send_input(
        "vnc-bound-3",
        crate::vnc::VncInputPayload::Pointer {
            x: 2,
            y: 2,
            button_mask: 1,
        },
    )
    .await
    .expect("3 -> 1 应进入溢出队列");
    // Sol R4 #1: 溢出尾项为非零掩码 (1) 时，同掩码移动应原地合并坐标而非被拒绝
    svc.send_input(
        "vnc-bound-3",
        crate::vnc::VncInputPayload::Pointer {
            x: 22,
            y: 22,
            button_mask: 1,
        },
    )
    .await
    .expect("溢出队尾同非零掩码 Pointer 移动应原地合并成功");
    svc.send_input(
        "vnc-bound-3",
        crate::vnc::VncInputPayload::Pointer {
            x: 3,
            y: 3,
            button_mask: 2,
        },
    )
    .await
    .expect("1 -> 2 应独立入队而非覆盖 mask=1");

    let mut masks = Vec::new();
    let mut mask1_pos = None;
    for _ in 0..800 {
        svc.resync("vnc-bound-3").await.unwrap();
        match rx3.try_recv() {
            Ok(crate::vnc::VncCommand::Input(crate::vnc::VncInputPayload::Pointer {
                x,
                y,
                button_mask,
            })) => {
                if button_mask == 1 {
                    mask1_pos = Some((x, y));
                }
                masks.push(button_mask);
                if masks.len() >= 3 {
                    break;
                }
            }
            Ok(_) => {}
            Err(_) => break,
        }
    }
    assert_eq!(
        masks,
        vec![3, 1, 2],
        "持续 Resync 风暴下 3 -> 1 -> 2 三段指针状态必须完整保序出队"
    );
    assert_eq!(
        mask1_pos,
        Some((22, 22)),
        "溢出队尾同掩码移动必须保留合并后的最新坐标"
    );

    // Sol R10: 并发 IPC 乱序保护 —— keyup(seq=2) 先入队占满、keydown B(seq=3) 满队被拒、
    // 腾槽后迟到的旧 keydown A(seq=1) 必须被丢弃而非落队导致远端卡键。
    let (rx4, _disc4) = svc
        .install_test_session_with_disconnect("vnc-bound-seq")
        .await;
    for _ in 0..(crate::vnc::VNC_CMD_QUEUE_CAP - 1) {
        svc.send_input(
            "vnc-bound-seq",
            crate::vnc::VncInputPayload::Key {
                keysym: 0x62,
                down: true,
            },
        )
        .await
        .unwrap();
    }
    // keyup(seq=2) 先抵达后端并占满第 256 槽
    svc.send_input_with_seq(
        "vnc-bound-seq",
        crate::vnc::VncInputPayload::Key {
            keysym: 0x61,
            down: false,
        },
        Some(2),
    )
    .await
    .expect("keyup(seq=2) 应成功入队");
    // keydown B(seq=3) 遇满队被拒
    assert!(svc
        .send_input_with_seq(
            "vnc-bound-seq",
            crate::vnc::VncInputPayload::Key {
                keysym: 0x61,
                down: true,
            },
            Some(3),
        )
        .await
        .is_err());
    // 消费腾出槽位后，迟到的旧 keydown A(seq=1) 到达：因 1 <= last_key_seq(2) 必须丢弃不得入队
    assert!(rx4.try_recv().is_ok());
    svc.send_input_with_seq(
        "vnc-bound-seq",
        crate::vnc::VncInputPayload::Key {
            keysym: 0x61,
            down: true,
        },
        Some(1),
    )
    .await
    .expect("迟到旧 keydown 应静默丢弃返回 Ok");
    let mut key_a_events = Vec::new();
    while let Ok(cmd) = rx4.try_recv() {
        if let crate::vnc::VncCommand::Input(crate::vnc::VncInputPayload::Key {
            keysym: 0x61,
            down,
        }) = cmd
        {
            key_a_events.push(down);
        }
    }
    assert_eq!(
        key_a_events,
        vec![false],
        "远端只能收到 keyup(seq=2)，绝不能在 keyup 后再收到迟到的 keydown A(seq=1)"
    );

    // Sol R11 #1 & #2: 空队列下并发 IPC 乱序抵达（Ctrl+V 粘贴 keyup(2) 先于 keydown(1)，
    // 以及 ⌘+C 快捷键 4 个事件完全逆序 4,3,2,1 抵达），保序门必须还原原始顺序且不吞键、不卡键。
    let (rx5, _disc5) = svc
        .install_test_session_with_disconnect("vnc-bound-reorder")
        .await;
    let svc_up = svc.clone();
    let up_task = tokio::spawn(async move {
        svc_up
            .send_input_with_seq(
                "vnc-bound-reorder",
                crate::vnc::VncInputPayload::Key {
                    keysym: 0x76,
                    down: false,
                },
                Some(2),
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(5)).await;
    svc.send_input_with_seq(
        "vnc-bound-reorder",
        crate::vnc::VncInputPayload::Key {
            keysym: 0x76,
            down: true,
        },
        Some(1),
    )
    .await
    .expect("keydown(1) 应正常入队并唤醒 keyup(2)");
    up_task
        .await
        .unwrap()
        .expect("keyup(2) 应在 keydown(1) 之后入队");

    // ⌘+C 快捷键 4 步（seq 3..=6）按逆序 6, 5, 4, 3 并发抵达
    let shortcut_steps = [
        (6u64, 0xffe7u32, false),
        (5u64, 0x63u32, false),
        (4u64, 0x63u32, true),
    ];
    let mut handles = Vec::new();
    for (seq, keysym, down) in shortcut_steps {
        let s = svc.clone();
        handles.push(tokio::spawn(async move {
            s.send_input_with_seq(
                "vnc-bound-reorder",
                crate::vnc::VncInputPayload::Key { keysym, down },
                Some(seq),
            )
            .await
        }));
    }
    tokio::time::sleep(Duration::from_millis(5)).await;
    svc.send_input_with_seq(
        "vnc-bound-reorder",
        crate::vnc::VncInputPayload::Key {
            keysym: 0xffe7,
            down: true,
        },
        Some(3),
    )
    .await
    .expect("⌘ down(3) 到达后应按序释放 4,5,6");
    for h in handles {
        h.await.unwrap().expect("快捷键步骤必须按序入队成功");
    }

    let mut ordered_keys = Vec::new();
    while let Ok(crate::vnc::VncCommand::Input(crate::vnc::VncInputPayload::Key { keysym, down })) =
        rx5.try_recv()
    {
        ordered_keys.push((keysym, down));
    }
    assert_eq!(
        ordered_keys,
        vec![
            (0x76, true),
            (0x76, false),
            (0xffe7, true),
            (0x63, true),
            (0x63, false),
            (0xffe7, false),
        ],
        "空队列并发乱序抵达的粘贴键与 ⌘+C 快捷键必须严格还原为原始按下/抬起序列"
    );

    // Sol R12 两条阻塞路径回归：
    // (a) 满队：A down(1) 已出队 → 队列填满 → B down(3) 超时并被拒绝 → 迟到的 A up(2) 必须进入释放预留槽而非被静默丢弃；
    let (rx6, _disc6) = svc
        .install_test_session_with_disconnect("vnc-bound-r12-full")
        .await;
    svc.send_input_with_seq(
        "vnc-bound-r12-full",
        crate::vnc::VncInputPayload::Key {
            keysym: 0x61,
            down: true,
        },
        Some(1),
    )
    .await
    .unwrap();
    assert!(matches!(
        rx6.try_recv(),
        Ok(crate::vnc::VncCommand::Input(
            crate::vnc::VncInputPayload::Key {
                keysym: 0x61,
                down: true
            }
        ))
    ));
    for _ in 0..crate::vnc::VNC_CMD_QUEUE_CAP {
        svc.send_input(
            "vnc-bound-r12-full",
            crate::vnc::VncInputPayload::Key {
                keysym: 0x78,
                down: true,
            },
        )
        .await
        .unwrap();
    }
    // B down(3) 等待 A up(2) 超时(50ms)后因满队被拒绝
    assert!(svc
        .send_input_with_seq(
            "vnc-bound-r12-full",
            crate::vnc::VncInputPayload::Key {
                keysym: 0x62,
                down: true,
            },
            Some(3),
        )
        .await
        .is_err());
    // 迟到的 A up(2) 必须走释放预留槽成功入队并实际出队
    svc.send_input_with_seq(
        "vnc-bound-r12-full",
        crate::vnc::VncInputPayload::Key {
            keysym: 0x61,
            down: false,
        },
        Some(2),
    )
    .await
    .expect("A up(2) 不得因其它键 B(3) 超时拒绝而被误丢");
    let mut saw_a_up = false;
    while let Ok(cmd) = rx6.try_recv() {
        if matches!(
            cmd,
            crate::vnc::VncCommand::Input(crate::vnc::VncInputPayload::Key {
                keysym: 0x61,
                down: false
            })
        ) {
            saw_a_up = true;
        }
    }
    assert!(saw_a_up, "满队下迟到的 A up(2) 必须实际出队释放远端 A 键");

    // (b) 空队列菜单：⌘ down(1) 和 C down(2) 已出队 → ⌘ up(4) 超时先出队 → 迟到的 C up(3) 必须正常出队不得卡键
    let (rx7, _disc7) = svc
        .install_test_session_with_disconnect("vnc-bound-r12-menu")
        .await;
    svc.send_input_with_seq(
        "vnc-bound-r12-menu",
        crate::vnc::VncInputPayload::Key {
            keysym: 0xffe7,
            down: true,
        },
        Some(1),
    )
    .await
    .unwrap();
    svc.send_input_with_seq(
        "vnc-bound-r12-menu",
        crate::vnc::VncInputPayload::Key {
            keysym: 0x63,
            down: true,
        },
        Some(2),
    )
    .await
    .unwrap();
    assert!(rx7.try_recv().is_ok());
    assert!(rx7.try_recv().is_ok());
    // ⌘ up(4) 先到并等待 50ms 超时后入队出队
    svc.send_input_with_seq(
        "vnc-bound-r12-menu",
        crate::vnc::VncInputPayload::Key {
            keysym: 0xffe7,
            down: false,
        },
        Some(4),
    )
    .await
    .unwrap();
    assert!(matches!(
        rx7.try_recv(),
        Ok(crate::vnc::VncCommand::Input(
            crate::vnc::VncInputPayload::Key {
                keysym: 0xffe7,
                down: false
            }
        ))
    ));
    // 迟到的 C up(3) 必须正常入队并出队释放 C 键
    svc.send_input_with_seq(
        "vnc-bound-r12-menu",
        crate::vnc::VncInputPayload::Key {
            keysym: 0x63,
            down: false,
        },
        Some(3),
    )
    .await
    .unwrap();
    assert!(
        matches!(
            rx7.try_recv(),
            Ok(crate::vnc::VncCommand::Input(
                crate::vnc::VncInputPayload::Key {
                    keysym: 0x63,
                    down: false
                }
            ))
        ),
        "空队列菜单中迟到的 C up(3) 必须正常出队，绝不能因 ⌘ up(4) 超时而被误丢"
    );

    // 模拟阻塞中的 client.input().await：disconnect() 必须通过 watch 信号立即打断
    let blocker = tokio::spawn(async move {
        tokio::select! {
            biased;
            _ = crate::vnc::wait_vnc_disconnect(&mut disconnect_rx) => "disconnected",
            _ = std::future::pending::<()>() => "never",
        }
    });
    svc.disconnect("vnc-bound-1")
        .await
        .expect("队列满载时断开仍应成功");
    let stopped = tokio::time::timeout(Duration::from_millis(200), blocker)
        .await
        .expect("断开信号必须在 200ms 内打断阻塞任务")
        .expect("任务正常结束");
    assert_eq!(stopped, "disconnected");
    assert!(
        matches!(rx.try_recv(), Ok(crate::vnc::VncCommand::Disconnect)),
        "队列侧同样应产出 Disconnect"
    );
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 浮点/局部测试辅助避免未使用告警：DuplexStream 仅用于类型标注。
#[allow(dead_code)]
async fn _type_check(_io: DuplexStream) {}

#[tokio::test]
async fn disconnect_cancels_pending_vnc_handshake() {
    use tokio::net::TcpListener;

    // 接收 TCP 后永不响应，模拟握手挂起
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let _stalled_srv = tokio::spawn(async move {
        if let Ok((_sock, _)) = listener.accept().await {
            tokio::time::sleep(Duration::from_secs(60)).await;
        }
    });

    let dir = std::env::temp_dir().join(format!("nb-vnc-cancel-{}", uuid::Uuid::new_v4()));
    let store = Arc::new(Store::load_plain(dir.clone()));
    let saved = store
        .save_host(&json!({
            "name": "vnc-hang",
            "host": "127.0.0.1",
            "port": port,
            "protocol": "vnc",
            "username": "macos",
            "password": "secret",
            "vncAuthMode": "vnc-password"
        }))
        .unwrap();
    let host_id = saved["id"].as_str().unwrap().to_string();
    let ssh = Arc::new(crate::ssh::SshService::new(
        store.clone(),
        Default::default(),
    ));
    let svc = VncService::new(store.clone(), ssh);
    let sid = "vnc-pending-cancel".to_string();
    let emit: crate::vnc::VncEmitter = Arc::new(|_, _| {});

    let svc2 = svc.clone();
    let sid2 = sid.clone();
    let connect_task = tokio::spawn(async move {
        svc2.connect_with_emitter(&host_id, Some(sid2), false, None, emit)
            .await
    });

    tokio::time::sleep(Duration::from_millis(40)).await;
    svc.disconnect(&sid)
        .await
        .expect("握手期调用 disconnect 必须命中 pending 并返回 Ok");

    let err = tokio::time::timeout(Duration::from_millis(500), connect_task)
        .await
        .expect("握手取消必须在 500ms 内返回")
        .unwrap()
        .expect_err("取消后建连应返回错误");
    assert!(err.contains("已手动断开"), "期望手动断开错误，实际: {err}");

    // 2. 外部直接 abort/drop 建连任务时，RAII 守卫必须同步清理 pending 槽位不留脏表项
    let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port2 = listener2.local_addr().unwrap().port();
    let _stalled_srv2 = tokio::spawn(async move {
        if let Ok((_sock, _)) = listener2.accept().await {
            tokio::time::sleep(Duration::from_secs(60)).await;
        }
    });
    let saved2 = store
        .save_host(&json!({
            "name": "vnc-abort-drop",
            "host": "127.0.0.1",
            "port": port2,
            "protocol": "vnc",
            "username": "macos",
            "password": "secret",
            "vncAuthMode": "vnc-password"
        }))
        .unwrap();
    let host_id2 = saved2["id"].as_str().unwrap().to_string();
    let sid_drop = "vnc-pending-abort-drop".to_string();
    let svc3 = svc.clone();
    let sid_drop2 = sid_drop.clone();
    let emit2: crate::vnc::VncEmitter = Arc::new(|_, _| {});
    let abortable = tokio::spawn(async move {
        let _ = svc3
            .connect_with_emitter(&host_id2, Some(sid_drop2), false, None, emit2)
            .await;
    });
    tokio::time::sleep(Duration::from_millis(40)).await;
    abortable.abort();
    let _ = abortable.await;
    let after_drop_err = svc
        .disconnect(&sid_drop)
        .await
        .expect_err("建连 future 被 abort/drop 后 pending 槽位必须已自动清理");
    assert!(
        after_drop_err.contains("不存在"),
        "期望不存在错误，实际: {after_drop_err}"
    );

    // 3. disconnect 抢跑于 connect_with_emitter 之前到达时（Tauri 异步派发竞态），
    //    预取消墓碑必须立即拦截随后到达的 connect，不发起任何 TCP 连接且立刻报已手动断开。
    let accepted = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let accepted_c = accepted.clone();
    let listener3 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port3 = listener3.local_addr().unwrap().port();
    let _stalled_srv3 = tokio::spawn(async move {
        if let Ok((_sock, _)) = listener3.accept().await {
            accepted_c.store(true, std::sync::atomic::Ordering::SeqCst);
            tokio::time::sleep(Duration::from_secs(60)).await;
        }
    });
    let saved3 = store
        .save_host(&json!({
            "name": "vnc-pre-cancel",
            "host": "127.0.0.1",
            "port": port3,
            "protocol": "vnc",
            "username": "macos",
            "password": "secret",
            "vncAuthMode": "vnc-password"
        }))
        .unwrap();
    let host_id3 = saved3["id"].as_str().unwrap().to_string();
    let sid_pre = "vnc-pre-cancelled-race".to_string();
    let _ = svc.disconnect(&sid_pre).await;
    let pre_events: Arc<std::sync::Mutex<Vec<Value>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let pre_events_c = pre_events.clone();
    let emit3: crate::vnc::VncEmitter = Arc::new(move |ev, payload| {
        if ev == "vnc:state" {
            pre_events_c.lock().unwrap().push(payload);
        }
    });
    let pre_err = svc
        .connect_with_emitter(&host_id3, Some(sid_pre.clone()), false, None, emit3)
        .await
        .expect_err("预取消的 sid 到达 connect 时必须立即失败");
    assert!(
        pre_err.contains("已手动断开"),
        "期望已手动断开，实际: {pre_err}"
    );
    assert!(
        !accepted.load(std::sync::atomic::Ordering::SeqCst),
        "预取消会话绝不可发起真实 TCP 连接"
    );
    assert!(
        pre_events
            .lock()
            .unwrap()
            .iter()
            .any(|v| v["sessionId"] == sid_pre && v["state"] == "error"),
        "预取消失败应发射 vnc:state error 事件"
    );

    // 4. 恰好写满 256 条预取消墓碑时，connect_with_emitter 查询最旧那条绝不可先驱逐自身墓碑
    let svc_cap = VncService::new(
        store.clone(),
        Arc::new(crate::ssh::SshService::new(
            store.clone(),
            Default::default(),
        )),
    );
    for i in 0..crate::vnc::MAX_PRE_CANCEL {
        let _ = svc_cap.disconnect(&format!("vnc-cap-{i}")).await;
    }
    let cap_err = svc_cap
        .connect_with_emitter(
            &host_id3,
            Some("vnc-cap-0".to_string()),
            false,
            None,
            Arc::new(|_, _| {}),
        )
        .await
        .expect_err("满 256 条墓碑时最旧条目的 connect 仍必须命中预取消");
    assert!(
        cap_err.contains("已手动断开"),
        "期望已手动断开，实际: {cap_err}"
    );
    assert!(
        !accepted.load(std::sync::atomic::Ordering::SeqCst),
        "满上限命中预取消时同样绝不可发起 TCP 连接"
    );

    let _ = std::fs::remove_dir_all(&dir);
}
