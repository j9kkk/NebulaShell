// 动态端口转发（-D）SOCKS5 握手与应答编码辅助。
use std::net::{Ipv4Addr, Ipv6Addr};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 动态 SOCKS5 握手（方法协商 + CONNECT 请求解析）的整体截止时间。
/// 仅作用于握手阶段，绝不套用到 SSH 开通道或建连后的正常数据转发。
pub const DEFAULT_SOCKS5_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// SOCKS5 响应回写上限（本地回环 10 字节写包，避免对端不读导致任务长期悬挂）。
const SOCKS5_REPLY_WRITE_TIMEOUT: Duration = Duration::from_secs(2);

/// 读取并完成 SOCKS5 握手（方法协商 + CONNECT 目标地址解析），不发送最终 CONNECT 应答。
/// 整体由外层套单个 `tokio::time::timeout(handshake_timeout, ...)`，防止慢速/半握手占用任务与套接字。
pub(super) async fn socks5_read_connect_request(
    sock: &mut tokio::net::TcpStream,
) -> Result<(String, u16), ()> {
    let mut head = [0u8; 2];
    if sock.read_exact(&mut head).await.is_err() {
        return Err(());
    }
    if head[0] != 5 || head[1] < 1 {
        return Err(());
    }
    let mut methods = vec![0u8; head[1] as usize];
    if sock.read_exact(&mut methods).await.is_err() {
        return Err(());
    }
    if !methods.contains(&0) {
        let _ = sock.write_all(&[5, 0xff]).await;
        let _ = sock.shutdown().await;
        return Err(());
    }
    if sock.write_all(&[5, 0]).await.is_err() {
        return Err(());
    }

    let mut req = [0u8; 4];
    if sock.read_exact(&mut req).await.is_err() {
        return Err(());
    }
    if req[0] != 5 {
        return Err(());
    }
    if req[1] != 1 {
        // 仅支持 CONNECT (0x01)
        let _ = sock.write_all(&[5, 0x07, 0, 1, 0, 0, 0, 0, 0, 0]).await;
        let _ = sock.shutdown().await;
        return Err(());
    }
    match req[3] {
        1 => {
            let mut ip = [0u8; 4];
            if sock.read_exact(&mut ip).await.is_err() {
                return Err(());
            }
            let mut p = [0u8; 2];
            if sock.read_exact(&mut p).await.is_err() {
                return Err(());
            }
            Ok((Ipv4Addr::from(ip).to_string(), u16::from_be_bytes(p)))
        }
        3 => {
            let mut l = [0u8; 1];
            if sock.read_exact(&mut l).await.is_err() {
                return Err(());
            }
            if l[0] == 0 {
                let _ = sock.write_all(&[5, 0x01, 0, 1, 0, 0, 0, 0, 0, 0]).await;
                let _ = sock.shutdown().await;
                return Err(());
            }
            let mut name = vec![0u8; l[0] as usize];
            if sock.read_exact(&mut name).await.is_err() {
                return Err(());
            }
            let mut p = [0u8; 2];
            if sock.read_exact(&mut p).await.is_err() {
                return Err(());
            }
            Ok((
                String::from_utf8_lossy(&name).to_string(),
                u16::from_be_bytes(p),
            ))
        }
        4 => {
            let mut ip = [0u8; 16];
            if sock.read_exact(&mut ip).await.is_err() {
                return Err(());
            }
            let mut p = [0u8; 2];
            if sock.read_exact(&mut p).await.is_err() {
                return Err(());
            }
            Ok((Ipv6Addr::from(ip).to_string(), u16::from_be_bytes(p)))
        }
        _ => {
            // Address type not supported (0x08)
            let _ = sock.write_all(&[5, 0x08, 0, 1, 0, 0, 0, 0, 0, 0]).await;
            let _ = sock.shutdown().await;
            Err(())
        }
    }
}

pub(super) fn socks5_error_reply_code(err: &str) -> u8 {
    let lower = err.to_ascii_lowercase();
    if lower.contains("administrativelyprohibited") || lower.contains("prohibited") {
        0x02 // connection not allowed by ruleset
    } else if lower.contains("refused") || lower.contains("connectfailed") {
        0x05 // connection refused
    } else if lower.contains("unreachable") {
        0x04 // host unreachable
    } else {
        0x01 // general SOCKS server failure
    }
}

pub(super) async fn write_socks5_reply(sock: &mut tokio::net::TcpStream, rep: u8) -> bool {
    tokio::time::timeout(
        SOCKS5_REPLY_WRITE_TIMEOUT,
        sock.write_all(&[5, rep, 0, 1, 0, 0, 0, 0, 0, 0]),
    )
    .await
    .is_ok_and(|r| r.is_ok())
}
