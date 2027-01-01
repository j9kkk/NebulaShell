use bytes::Bytes;
use dashmap::{DashMap as HashMap, DashSet};
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{mpsc, oneshot},
};

use super::{error::Error, runtime, Handler};
use crate::{
    client::{run, Config},
    de,
    extensions::{
        self, ExpandPathExtension, FsyncExtension, HardlinkExtension, LimitsExtension,
        PosixRenameExtension, Statvfs, StatvfsExtension,
    },
    protocol::{
        Attrs, Close, Data, Extended, ExtendedReply, FSetStat, FileAttributes, Fstat, Handle, Init,
        Lstat, MkDir, Name, Open, OpenDir, OpenFlags, Packet, Read, ReadDir, ReadLink, RealPath,
        Remove, Rename, RmDir, SetStat, Stat, Status, StatusCode, Symlink, Version, Write,
    },
};

pub type SftpResult<T> = Result<T, Error>;
type SharedRequests = HashMap<Option<u32>, oneshot::Sender<SftpResult<Packet>>>;
const MAX_DETACHED_CLOSES: usize = 256;

pub(crate) struct SessionInner {
    version: Option<u32>,
    requests: Arc<SharedRequests>,
    read_closed: Arc<AtomicBool>,
    detached_closes: Arc<Mutex<VecDeque<u32>>>,
    tx: Arc<OnceLock<mpsc::UnboundedSender<Bytes>>>,
    next_req_id: Arc<AtomicU32>,
}

impl Drop for SessionInner {
    fn drop(&mut self) {
        // Mark the read half closed BEFORE clearing in-flight waiters (paired with SeqCst
        // check-after-insert in RawSftpSession::send) so a concurrent request can never be
        // inserted after Drop cleared the map and then hang until the per-request timeout.
        self.read_closed.store(true, Ordering::SeqCst);
        self.requests.clear();
        if let Ok(mut d) = self.detached_closes.lock() {
            d.clear();
        }
    }
}

impl SessionInner {
    /// 当 `OPEN`/`OPENDIR` 调用方在回包前超时或被取消 drop 后，服务端返回的 `HANDLE`
    /// 无人认领：立刻在读循环内回发一个无等待 `CLOSE`，防止泄漏服务端文件/目录句柄。
    fn close_orphan_handle(&self, handle: String) {
        let Some(tx) = self.tx.get() else {
            return;
        };
        if tx.is_closed() {
            return;
        }
        let close_id = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let Ok(bytes) = Bytes::try_from(Packet::from(Close {
            id: close_id,
            handle,
        })) else {
            return;
        };
        if let Ok(mut detached) = self.detached_closes.lock() {
            if detached.len() >= MAX_DETACHED_CLOSES {
                detached.pop_front();
            }
            detached.push_back(close_id);
        }
        let _ = tx.send(bytes);
    }

    pub fn reply(&mut self, id: Option<u32>, packet: Packet) -> SftpResult<()> {
        if let Some((_, sender)) = self.requests.remove(&id) {
            let validate = if id.is_some() && self.version.is_none() {
                Err(Error::UnexpectedPacket)
            } else if id.is_none() && self.version.is_some() {
                Err(Error::UnexpectedBehavior("Duplicate version".to_owned()))
            } else {
                Ok(())
            };

            if let Err(Ok(Packet::Handle(orphan))) = sender.send(validate.clone().map(|_| packet)) {
                self.close_orphan_handle(orphan.handle);
            }

            return validate;
        }

        if let Some(req_id) = id {
            if let Ok(mut detached) = self.detached_closes.lock() {
                if let Some(pos) = detached.iter().position(|&x| x == req_id) {
                    detached.remove(pos);
                    return Ok(());
                }
            }
        }

        if let Packet::Handle(orphan) = packet {
            self.close_orphan_handle(orphan.handle);
            return Ok(());
        }

        Err(Error::UnexpectedBehavior(format!(
            "Packet {:?} for unknown recipient",
            id
        )))
    }
}

impl Handler for SessionInner {
    type Error = Error;

    async fn version(&mut self, packet: Version) -> Result<(), Self::Error> {
        let version = packet.version;
        self.reply(None, packet.into())?;
        self.version = Some(version);
        Ok(())
    }

    async fn name(&mut self, name: Name) -> Result<(), Self::Error> {
        self.reply(Some(name.id), name.into())
    }

    async fn status(&mut self, status: Status) -> Result<(), Self::Error> {
        self.reply(Some(status.id), status.into())
    }

    async fn handle(&mut self, handle: Handle) -> Result<(), Self::Error> {
        self.reply(Some(handle.id), handle.into())
    }

    async fn data(&mut self, data: Data) -> Result<(), Self::Error> {
        self.reply(Some(data.id), data.into())
    }

    async fn attrs(&mut self, attrs: Attrs) -> Result<(), Self::Error> {
        self.reply(Some(attrs.id), attrs.into())
    }

    async fn extended_reply(&mut self, reply: ExtendedReply) -> Result<(), Self::Error> {
        self.reply(Some(reply.id), reply.into())
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Limits {
    pub packet_len: Option<u64>,
    pub read_len: Option<u64>,
    pub write_len: Option<u64>,
    pub open_handles: Option<u64>,
}

impl From<LimitsExtension> for Limits {
    fn from(limits: LimitsExtension) -> Self {
        Self {
            packet_len: (limits.max_packet_len > 0).then_some(limits.max_packet_len),
            read_len: (limits.max_read_len > 0).then_some(limits.max_read_len),
            write_len: (limits.max_write_len > 0).then_some(limits.max_write_len),
            open_handles: (limits.max_open_handles > 0).then_some(limits.max_open_handles),
        }
    }
}

/// RAII handle for an in-flight pipelined `SSH_FXP_READ` request.
/// Automatically removes the request id from `SharedRequests` if dropped
/// before completion (e.g., on cancellation or window abort), preventing
/// `DashMap` leaks on shared `SftpSession` instances.
pub struct PendingRead {
    id: Option<u32>,
    rx: Option<oneshot::Receiver<SftpResult<Packet>>>,
    requests: Arc<SharedRequests>,
}

impl PendingRead {
    pub async fn recv(mut self, timeout_secs: u64) -> SftpResult<Data> {
        let id = self.id;
        let rx = match self.rx.take() {
            Some(rx) => rx,
            None => return Err(Error::UnexpectedBehavior("pending read already consumed".into())),
        };
        let result = match runtime::timeout(Duration::from_secs(timeout_secs), rx).await {
            Ok(Ok(result)) => {
                self.id = None;
                result
            }
            Ok(Err(_)) => {
                self.id = None;
                self.requests.remove(&id);
                return Err(Error::UnexpectedBehavior("sender dropped".into()));
            }
            Err(error) => {
                self.id = None;
                self.requests.remove(&id);
                return Err(error);
            }
        }?;
        match result {
            Packet::Data(p) => Ok(p),
            Packet::Status(p) => Err(p.into()),
            _ => Err(Error::UnexpectedPacket),
        }
    }
}

impl Drop for PendingRead {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            self.requests.remove(&Some(id));
        }
    }
}

/// Implements raw work with the protocol in request-response format.
/// If the server returns a `Status` packet and it has the code Ok
/// then the packet is returned as Ok in other error cases
/// the packet is stored as Err.
pub struct RawSftpSession {
    tx: mpsc::UnboundedSender<Bytes>,
    requests: Arc<SharedRequests>,
    read_closed: Arc<AtomicBool>,
    detached_closes: Arc<Mutex<VecDeque<u32>>>,
    next_req_id: Arc<AtomicU32>,
    handles: AtomicU64,
    open_handles_set: DashSet<String>,
    timeout: AtomicU64,
    limits: Limits,
}

struct RequestGuard<'a> {
    requests: &'a SharedRequests,
    id: Option<u32>,
    armed: bool,
}

impl Drop for RequestGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.requests.remove(&self.id);
        }
    }
}

struct HandleCloseGuard<'a> {
    session: &'a RawSftpSession,
    handle: String,
    armed: bool,
}

impl Drop for HandleCloseGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.session.release_handle_accounting(&self.handle);
        }
    }
}

macro_rules! into_with_status {
    ($result:ident, $packet:ident) => {
        match $result {
            Packet::$packet(p) => Ok(p),
            Packet::Status(p) => Err(p.into()),
            _ => Err(Error::UnexpectedPacket),
        }
    };
}

macro_rules! into_status {
    ($result:ident) => {
        match $result {
            Packet::Status(status) if status.status_code == StatusCode::Ok => Ok(status),
            Packet::Status(status) => Err(status.into()),
            _ => Err(Error::UnexpectedPacket),
        }
    };
}

impl RawSftpSession {
    pub fn new<S>(stream: S) -> Self
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        Self::new_with_config(stream, Config::default())
    }

    pub fn new_with_config<S>(stream: S, cfg: Config) -> Self
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let req_map = Arc::new(HashMap::new());
        let read_closed = Arc::new(AtomicBool::new(false));
        let detached_closes = Arc::new(Mutex::new(VecDeque::new()));
        let tx_cell = Arc::new(OnceLock::new());
        let next_req_id = Arc::new(AtomicU32::new(1));
        let inner = SessionInner {
            version: None,
            requests: req_map.clone(),
            read_closed: read_closed.clone(),
            detached_closes: detached_closes.clone(),
            tx: tx_cell.clone(),
            next_req_id: next_req_id.clone(),
        };

        let tx = run(stream, inner);
        let _ = tx_cell.set(tx.clone());

        Self {
            tx,
            requests: req_map,
            read_closed,
            detached_closes,
            next_req_id,
            handles: AtomicU64::new(0),
            open_handles_set: DashSet::new(),
            timeout: AtomicU64::new(cfg.request_timeout_secs),
            limits: Limits::default(),
        }
    }

    /// Set the maximum response time in seconds.
    /// Default: 10 seconds
    pub fn set_timeout(&self, secs: u64) {
        self.timeout.store(secs, Ordering::Relaxed);
    }

    /// Current per-request timeout in seconds.
    pub fn timeout_secs(&self) -> u64 {
        self.timeout.load(Ordering::Relaxed)
    }

    /// Setting limits. For the `limits@openssh.com` extension
    pub fn set_limits(&mut self, limits: Limits) {
        self.limits = limits;
    }

    fn send(
        &self,
        id: Option<u32>,
        packet: Packet,
    ) -> SftpResult<oneshot::Receiver<SftpResult<Packet>>> {
        if self.read_closed.load(Ordering::SeqCst) || self.tx.is_closed() {
            return Err(Error::UnexpectedBehavior("session closed".into()));
        }

        let bytes = Bytes::try_from(packet)?;

        if let Some(max_len) = self.limits.packet_len {
            if bytes.len() as u64 > max_len {
                return Err(Error::Limited("packet exceeds server limit".to_owned()));
            }
        }

        let (tx, rx) = oneshot::channel();
        self.requests.insert(id, tx);
        if self.read_closed.load(Ordering::SeqCst) {
            self.requests.remove(&id);
            return Err(Error::UnexpectedBehavior("session closed".into()));
        }
        if let Err(err) = self.tx.send(bytes) {
            self.requests.remove(&id);
            return Err(err.into());
        }

        Ok(rx)
    }

    async fn request(&self, id: Option<u32>, packet: Packet) -> SftpResult<Packet> {
        let rx = self.send(id, packet)?;
        let mut guard = RequestGuard {
            requests: &self.requests,
            id,
            armed: true,
        };
        let timeout = self.timeout.load(Ordering::Relaxed);

        let out = match runtime::timeout(Duration::from_secs(timeout), rx).await {
            Ok(Ok(result)) => {
                guard.armed = false;
                result
            }
            Ok(Err(_)) => Err(Error::UnexpectedBehavior("sender dropped".into())),
            Err(error) => Err(error),
        };
        out
    }

    fn release_handle_accounting(&self, handle: &str) {
        if handle.is_empty() || self.open_handles_set.remove(handle).is_none() {
            return;
        }
        let mut cur = self.handles.load(Ordering::SeqCst);
        while cur > 0 {
            match self.handles.compare_exchange_weak(
                cur,
                cur - 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => return,
                Err(next) => cur = next,
            }
        }
    }

    fn use_next_id(&self) -> u32 {
        self.next_req_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Closes the inner channel stream. Called by [`Drop`]
    pub fn close_session(&self) -> SftpResult<()> {
        if self.tx.is_closed() {
            return Ok(());
        }

        Ok(self.tx.send(Bytes::new())?)
    }

    pub async fn init(&self) -> SftpResult<Version> {
        let result = self.request(None, Init::default().into()).await?;
        if let Packet::Version(version) = result {
            Ok(version)
        } else {
            Err(Error::UnexpectedPacket)
        }
    }

    pub async fn open<T: Into<String>>(
        &self,
        filename: T,
        flags: OpenFlags,
        attrs: FileAttributes,
    ) -> SftpResult<Handle> {
        if self
            .limits
            .open_handles
            .is_some_and(|h| self.handles.load(Ordering::SeqCst) >= h)
        {
            return Err(Error::Limited("handle limit reached".to_owned()));
        }

        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                Open {
                    id,
                    filename: filename.into(),
                    pflags: flags,
                    attrs,
                }
                .into(),
            )
            .await?;

        if let Packet::Handle(ref h) = result {
            if self.open_handles_set.insert(h.handle.clone()) {
                self.handles.fetch_add(1, Ordering::SeqCst);
            }
        }

        into_with_status!(result, Handle)
    }

    pub async fn close<H: Into<String>>(&self, handle: H) -> SftpResult<Status> {
        let handle = handle.into();
        let id = self.use_next_id();
        let rx = self.send(
            Some(id),
            Close {
                id,
                handle: handle.clone(),
            }
            .into(),
        )?;
        let mut req_guard = RequestGuard {
            requests: &self.requests,
            id: Some(id),
            armed: true,
        };
        // Decrement handle count at most once per handle (guarded by `open_handles_set`) on Ok ack,
        // timeout, channel death, or external cancellation so `File::drop` + pending `shutdown()`
        // can never double-decrement shared handle accounting.
        let mut handle_guard = HandleCloseGuard {
            session: self,
            handle: handle.clone(),
            armed: true,
        };
        let timeout = self.timeout.load(Ordering::Relaxed);
        let result = match runtime::timeout(Duration::from_secs(timeout), rx).await {
            Ok(Ok(res)) => {
                req_guard.armed = false;
                res?
            }
            Ok(Err(_)) => return Err(Error::UnexpectedBehavior("sender dropped".into())),
            Err(error) => return Err(error),
        };

        if let Packet::Status(status) = &result {
            handle_guard.armed = false;
            if status.status_code == StatusCode::Ok {
                self.release_handle_accounting(&handle);
            }
        }

        into_status!(result)
    }

    /// Sends a close packet without awaiting the server's acknowledgement.
    /// Does not retain an entry in `requests` and releases local handle accounting at most once per handle.
    pub(crate) fn close_nowait(&self, handle: String) -> SftpResult<()> {
        if self.tx.is_closed() {
            return Err(Error::UnexpectedBehavior("session closed".into()));
        }
        let id = self.use_next_id();
        let bytes = Bytes::try_from(Packet::from(Close {
            id,
            handle: handle.clone(),
        }))?;
        if let Some(max_len) = self.limits.packet_len {
            if bytes.len() as u64 > max_len {
                return Err(Error::Limited("packet exceeds server limit".to_owned()));
            }
        }
        if let Ok(mut detached) = self.detached_closes.lock() {
            if detached.len() >= MAX_DETACHED_CLOSES {
                detached.pop_front();
            }
            detached.push_back(id);
        }
        self.tx.send(bytes)?;
        self.release_handle_accounting(&handle);
        Ok(())
    }

    pub async fn read<H: Into<String>>(
        &self,
        handle: H,
        offset: u64,
        len: u32,
    ) -> SftpResult<Data> {
        if self.limits.read_len.is_some_and(|r| len as u64 > r) {
            return Err(Error::Limited("read limit reached".to_owned()));
        }

        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                Read {
                    id,
                    handle: handle.into(),
                    offset,
                    len,
                }
                .into(),
            )
            .await?;

        into_with_status!(result, Data)
    }

    /// Sends a pipelined `SSH_FXP_READ` without awaiting the server's reply.
    /// Returns an RAII [`PendingRead`] that cleans up the request table on drop.
    pub fn read_nowait<H: Into<String>>(
        &self,
        handle: H,
        offset: u64,
        len: u32,
    ) -> SftpResult<PendingRead> {
        if self.limits.read_len.is_some_and(|r| len as u64 > r) {
            return Err(Error::Limited("read limit reached".to_owned()));
        }

        let id = self.use_next_id();
        let rx = self.send(
            Some(id),
            Read {
                id,
                handle: handle.into(),
                offset,
                len,
            }
            .into(),
        )?;

        Ok(PendingRead {
            id: Some(id),
            rx: Some(rx),
            requests: self.requests.clone(),
        })
    }

    pub async fn write<H: Into<String>>(
        &self,
        handle: H,
        offset: u64,
        data: Vec<u8>,
    ) -> SftpResult<Status> {
        if self.limits.write_len.is_some_and(|w| data.len() as u64 > w) {
            return Err(Error::Limited("write limit reached".to_owned()));
        }

        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                Write {
                    id,
                    handle: handle.into(),
                    offset,
                    data,
                }
                .into(),
            )
            .await?;

        into_status!(result)
    }

    /// Sends a write packet without awaiting the server's acknowledgement.
    pub(crate) fn write_nowait(
        &self,
        handle: String,
        offset: u64,
        data: Vec<u8>,
    ) -> SftpResult<oneshot::Receiver<SftpResult<Packet>>> {
        if self.limits.write_len.is_some_and(|w| data.len() as u64 > w) {
            return Err(Error::Limited("write limit reached".to_owned()));
        }

        let id = self.use_next_id();
        self.send(
            Some(id),
            Write {
                id,
                handle,
                offset,
                data,
            }
            .into(),
        )
    }

    pub async fn lstat<P: Into<String>>(&self, path: P) -> SftpResult<Attrs> {
        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                Lstat {
                    id,
                    path: path.into(),
                }
                .into(),
            )
            .await?;

        into_with_status!(result, Attrs)
    }

    pub async fn fstat<H: Into<String>>(&self, handle: H) -> SftpResult<Attrs> {
        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                Fstat {
                    id,
                    handle: handle.into(),
                }
                .into(),
            )
            .await?;

        into_with_status!(result, Attrs)
    }

    pub async fn setstat<P: Into<String>>(
        &self,
        path: P,
        attrs: FileAttributes,
    ) -> SftpResult<Status> {
        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                SetStat {
                    id,
                    path: path.into(),
                    attrs,
                }
                .into(),
            )
            .await?;

        into_status!(result)
    }

    pub async fn fsetstat<H: Into<String>>(
        &self,
        handle: H,
        attrs: FileAttributes,
    ) -> SftpResult<Status> {
        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                FSetStat {
                    id,
                    handle: handle.into(),
                    attrs,
                }
                .into(),
            )
            .await?;

        into_status!(result)
    }

    pub async fn opendir<P: Into<String>>(&self, path: P) -> SftpResult<Handle> {
        if self
            .limits
            .open_handles
            .is_some_and(|h| self.handles.load(Ordering::SeqCst) >= h)
        {
            return Err(Error::Limited("Handle limit reached".to_owned()));
        }

        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                OpenDir {
                    id,
                    path: path.into(),
                }
                .into(),
            )
            .await?;

        if let Packet::Handle(ref h) = result {
            if self.open_handles_set.insert(h.handle.clone()) {
                self.handles.fetch_add(1, Ordering::SeqCst);
            }
        }

        into_with_status!(result, Handle)
    }

    pub async fn readdir<H: Into<String>>(&self, handle: H) -> SftpResult<Name> {
        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                ReadDir {
                    id,
                    handle: handle.into(),
                }
                .into(),
            )
            .await?;

        into_with_status!(result, Name)
    }

    /// Pipelined READDIR: keep at most `window` readdir requests in flight and
    /// reap responses strictly in request order (responses are matched by id).
    ///
    /// SFTP allows multiple unreplied requests on one channel; servers answer
    /// READDIR for the same handle in request order, so overlapping the batches
    /// turns O(batches × RTT) into O(batches / window × RTT) for large
    /// directories (OpenSSH returns up to ~100 entries per batch).
    ///
    /// The first EOF stops sending; requests already in flight answer EOF again
    /// (the handle stays valid) and are reaped then dropped. Any other error
    /// aborts immediately — same semantics as the sequential loop above.
    pub(crate) async fn readdir_windowed(
        &self,
        handle: &str,
        window: usize,
    ) -> SftpResult<Vec<Name>> {
        struct InFlightReaddirGuard<'a> {
            requests: &'a HashMap<Option<u32>, oneshot::Sender<SftpResult<Packet>>>,
            current_id: Option<u32>,
            queue: std::collections::VecDeque<(u32, oneshot::Receiver<SftpResult<Packet>>)>,
        }
        impl Drop for InFlightReaddirGuard<'_> {
            fn drop(&mut self) {
                if let Some(id) = self.current_id.take() {
                    self.requests.remove(&Some(id));
                }
                while let Some((id, _)) = self.queue.pop_front() {
                    self.requests.remove(&Some(id));
                }
            }
        }

        let mut batches: Vec<Name> = Vec::new();
        let mut guard = InFlightReaddirGuard {
            requests: &self.requests,
            current_id: None,
            queue: std::collections::VecDeque::new(),
        };
        let mut eof = false;
        loop {
            while !eof && guard.queue.len() < window {
                let id = self.use_next_id();
                guard.queue.push_back((
                    id,
                    self.send(
                        Some(id),
                        ReadDir {
                            id,
                            handle: handle.to_owned(),
                        }
                        .into(),
                    )?,
                ));
            }
            let Some((id, rx)) = guard.queue.pop_front() else {
                break;
            };
            guard.current_id = Some(id);
            let timeout = self.timeout.load(Ordering::Relaxed);
            let result = match runtime::timeout(Duration::from_secs(timeout), rx).await {
                Ok(Ok(result)) => {
                    guard.current_id = None;
                    result
                }
                Ok(Err(_)) => return Err(Error::UnexpectedBehavior("sender dropped".to_owned())),
                Err(error) => return Err(error),
            };
            match result {
                Ok(Packet::Name(name)) => batches.push(name),
                Ok(Packet::Status(status)) if status.status_code == StatusCode::Eof => {
                    eof = true;
                }
                Ok(Packet::Status(status)) => return Err(Error::Status(status)),
                Ok(_) => return Err(Error::UnexpectedPacket),
                Err(e) => return Err(e),
            }
        }
        Ok(batches)
    }

    pub async fn remove<T: Into<String>>(&self, filename: T) -> SftpResult<Status> {
        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                Remove {
                    id,
                    filename: filename.into(),
                }
                .into(),
            )
            .await?;

        into_status!(result)
    }

    pub async fn mkdir<P: Into<String>>(
        &self,
        path: P,
        attrs: FileAttributes,
    ) -> SftpResult<Status> {
        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                MkDir {
                    id,
                    path: path.into(),
                    attrs,
                }
                .into(),
            )
            .await?;

        into_status!(result)
    }

    pub async fn rmdir<P: Into<String>>(&self, path: P) -> SftpResult<Status> {
        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                RmDir {
                    id,
                    path: path.into(),
                }
                .into(),
            )
            .await?;

        into_status!(result)
    }

    pub async fn realpath<P: Into<String>>(&self, path: P) -> SftpResult<Name> {
        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                RealPath {
                    id,
                    path: path.into(),
                }
                .into(),
            )
            .await?;

        into_with_status!(result, Name)
    }

    pub async fn stat<P: Into<String>>(&self, path: P) -> SftpResult<Attrs> {
        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                Stat {
                    id,
                    path: path.into(),
                }
                .into(),
            )
            .await?;

        into_with_status!(result, Attrs)
    }

    pub async fn rename<O, N>(&self, oldpath: O, newpath: N) -> SftpResult<Status>
    where
        O: Into<String>,
        N: Into<String>,
    {
        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                Rename {
                    id,
                    oldpath: oldpath.into(),
                    newpath: newpath.into(),
                }
                .into(),
            )
            .await?;

        into_status!(result)
    }

    pub async fn readlink<P: Into<String>>(&self, path: P) -> SftpResult<Name> {
        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                ReadLink {
                    id,
                    path: path.into(),
                }
                .into(),
            )
            .await?;

        into_with_status!(result, Name)
    }

    pub async fn symlink<P, T>(&self, path: P, target: T) -> SftpResult<Status>
    where
        P: Into<String>,
        T: Into<String>,
    {
        let id = self.use_next_id();
        let result = self
            .request(
                Some(id),
                Symlink {
                    id,
                    linkpath: path.into(),
                    targetpath: target.into(),
                }
                .into(),
            )
            .await?;

        into_status!(result)
    }

    /// Equivalent to `SSH_FXP_EXTENDED`. Allows protocol expansion.
    /// The extension can return any packet, so it's not specific
    pub async fn extended<R: Into<String>>(&self, request: R, data: Vec<u8>) -> SftpResult<Packet> {
        let id = self.use_next_id();
        self.request(
            Some(id),
            Extended {
                id,
                request: request.into(),
                data,
            }
            .into(),
        )
        .await
    }

    pub async fn limits(&self) -> SftpResult<LimitsExtension> {
        match self.extended(extensions::LIMITS, vec![]).await? {
            Packet::ExtendedReply(reply) => {
                Ok(de::from_bytes::<LimitsExtension>(&mut reply.data.into())?)
            }
            Packet::Status(status) if status.status_code != StatusCode::Ok => {
                Err(Error::Status(status))
            }
            _ => Err(Error::UnexpectedPacket),
        }
    }

    pub async fn hardlink<O, N>(&self, oldpath: O, newpath: N) -> SftpResult<Status>
    where
        O: Into<String>,
        N: Into<String>,
    {
        let result = self
            .extended(
                extensions::HARDLINK,
                HardlinkExtension {
                    oldpath: oldpath.into(),
                    newpath: newpath.into(),
                }
                .try_into()?,
            )
            .await?;

        into_status!(result)
    }

    /// `posix-rename@openssh.com`: rename that overwrites an existing target,
    /// unlike protocol-level RENAME which OpenSSH refuses with a generic Failure.
    pub async fn posix_rename<O, N>(&self, oldpath: O, newpath: N) -> SftpResult<Status>
    where
        O: Into<String>,
        N: Into<String>,
    {
        let result = self
            .extended(
                extensions::POSIX_RENAME,
                PosixRenameExtension {
                    oldpath: oldpath.into(),
                    newpath: newpath.into(),
                }
                .try_into()?,
            )
            .await?;

        into_status!(result)
    }

    pub async fn fsync<H: Into<String>>(&self, handle: H) -> SftpResult<Status> {
        let result = self
            .extended(
                extensions::FSYNC,
                FsyncExtension {
                    handle: handle.into(),
                }
                .try_into()?,
            )
            .await?;

        into_status!(result)
    }

    pub async fn statvfs<P>(&self, path: P) -> SftpResult<Statvfs>
    where
        P: Into<String>,
    {
        let result = self
            .extended(
                extensions::STATVFS,
                StatvfsExtension { path: path.into() }.try_into()?,
            )
            .await?;

        match result {
            Packet::ExtendedReply(reply) => Ok(de::from_bytes::<Statvfs>(&mut reply.data.into())?),
            Packet::Status(status) if status.status_code != StatusCode::Ok => {
                Err(Error::Status(status))
            }
            _ => Err(Error::UnexpectedPacket),
        }
    }

    /// Expands `~`/`~user` and canonicalizes the path.
    /// Replies in the same format as [`RawSftpSession::realpath`]
    pub async fn expand_path<P: Into<String>>(&self, path: P) -> SftpResult<Name> {
        let result = self
            .extended(
                extensions::EXPAND_PATH,
                ExpandPathExtension { path: path.into() }.try_into()?,
            )
            .await?;

        into_with_status!(result, Name)
    }
}

impl Drop for RawSftpSession {
    fn drop(&mut self) {
        self.requests.clear();
        let _ = self.close_session();
    }
}
