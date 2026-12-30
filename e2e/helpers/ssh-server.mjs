// 测试用 mock SSH 服务端:密码 + 公钥认证,shell 回显并处理探测命令,支持 exec、内存版 SFTP、
// direct-tcpip(跳板 forwardOut 的对端)与 tcpip-forward(远程转发的对端)
import ssh2 from 'ssh2';
import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const { Server } = ssh2;
const { STATUS_CODE: SFTP_STATUS_CODE, OPEN_MODE: SFTP_OPEN_MODE } = ssh2.utils.sftp;
// 测试专用虚拟 SFTP 故障注入控制前缀:不进入内存目录树,默认关闭,只影响显式配置的范围。
const FAULT_CONTROL_PREFIX = '/.nebula-mock-fault/';

function matchesFaultScope(filePath, scopePrefix) {
  if (!scopePrefix) return false;
  if (scopePrefix === '/') return true;
  const base = scopePrefix.endsWith('/') ? scopePrefix.slice(0, -1) : scopePrefix;
  return filePath === base || filePath.startsWith(base + '/');
}

function applyFaultControl(faults, faultName, cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  if (faultName === 'fail-write') {
    if (typeof cfg.scopePrefix !== 'string' || !cfg.scopePrefix.trim()) return false;
    const armOnContains = typeof cfg.armOnContains === 'string' && cfg.armOnContains.length > 0
      ? cfg.armOnContains
      : null;
    faults.failWrite = {
      scopePrefix: memFsResolve('/home/user', cfg.scopePrefix),
      armOnContains,
      armed: !armOnContains,
    };
    return true;
  }
  if (faultName === 'rename-race') {
    if (typeof cfg.targetPath !== 'string' || !cfg.targetPath.trim()) return false;
    faults.renameRace = {
      targetPath: memFsResolve('/home/user', cfg.targetPath),
      content: Buffer.from(String(cfg.content ?? 'other writer'), 'utf8'),
      once: cfg.once !== false,
    };
    return true;
  }
  return false;
}

function clearFaultControl(faults, faultName) {
  if (faultName === 'fail-write' || faultName === 'all') faults.failWrite = null;
  if (faultName === 'rename-race' || faultName === 'all') faults.renameRace = null;
}

function maybeInjectRenameRace(tree, faults, targetPath) {
  const rule = faults.renameRace;
  if (!rule || targetPath !== rule.targetPath) return;
  tree.set(targetPath, {
    type: 'file',
    data: Buffer.from(rule.content),
    mtime: Math.floor(Date.now() / 1000),
  });
  if (rule.once) faults.renameRace = null;
}

// 内存文件系统：path -> { type: 'dir'|'file'|'symlink', data: Buffer, mtime, target }
function makeMemFs() {
  const tree = new Map();
  const now = Math.floor(Date.now() / 1000);
  const put = (p, type, data = null, target = null) => tree.set(p, { type, data: data ? Buffer.from(data) : null, mtime: now, target });
  put('/', 'dir');
  put('/home', 'dir');
  put('/home/user', 'dir');
  put('/home/user/README.md', 'file', 'hello from nebula sftp\n');
  put('/home/user/data', 'dir');
  put('/home/user/data/app.log', 'file', 'x'.repeat(4096));
  // 跨主机复制夹具:单文件 + 嵌套目录(含空子目录/点文件)+ 符号链接
  put('/home/user/copy-src.txt', 'file', 'copy me across hosts\n');
  put('/home/user/srcdir', 'dir');
  put('/home/user/srcdir/inner.txt', 'file', 'inner\n');
  put('/home/user/srcdir/sub', 'dir');
  put('/home/user/srcdir/sub/deep.txt', 'file', 'deep\n');
  put('/home/user/srcdir/empty', 'dir');
  put('/home/user/srcdir/.dotfile', 'file', 'dot\n');
  put('/home/user/srcdir/link-dangling', 'symlink', null, '/nowhere-target');
  return tree;
}

function memFsResolve(base, p) {
  const joined = p.startsWith('/') ? p : base.replace(/\/$/, '') + '/' + p;
  const parts = [];
  for (const seg of joined.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}

function memFsAttrs(node) {
  const typeBits = node.type === 'dir' ? 0o040000 : node.type === 'symlink' ? 0o120000 : 0o100000;
  // node.mode = 权限位(SETSTAT 写入);未设置时按真实 sftp-server 的默认位给
  const perm = typeof node.mode === 'number'
    ? node.mode & 0o7777
    : node.type === 'dir' ? 0o755 : node.type === 'symlink' ? 0o777 : 0o644;
  return {
    mode: typeBits | perm,
    uid: 0, gid: 0,
    size: node.data ? node.data.length : 0,
    atime: node.mtime, mtime: node.mtime,
  };
}

/// STAT 跟随符号链接解析目标;LSTAT 不跟随(transfer 引擎靠它识别链接并跳过)
function memFsStat(tree, rp) {
  let node = tree.get(rp);
  if (node && node.type === 'symlink') {
    const target = memFsResolve(rp.replace(/\/[^/]*$/, ''), node.target);
    node = tree.get(target);
    if (!node) return null;
  }
  return node || null;
}

// 挂载最小 SFTP 服务端：REALPATH / OPENDIR / READDIR / OPEN / READ / WRITE / CLOSE / MKDIR / RMDIR / REMOVE / STAT
// opts.readDelayMs: 每个 READ 响应人为延迟(模拟慢网/慢盘),0 = 不延迟;仅测试床使用,默认关闭。
// 每次 READ 现读 opts:运行中可调(setSftpReadDelay),已建立的 SFTP 会话同样生效。
function attachMockSftp(session, tree, emit = () => {}, opts = {}, faults = { failWrite: null, renameRace: null }) {
  // 注意:ssh2 在存在 'sftp' 监听器时只发 'sftp' 事件、不发 'subsystem'
  // (见 ssh2/lib/server.js 的 case 'subsystem'),故计数必须挂在 'sftp' 上。
  session.on('subsystem', (accept) => accept && accept()); // russh 客户端需显式请求 sftp 子系统
  session.on('sftp', (accept) => {
    emit('sftp', +1);
    const sftp = accept();
    const handles = new Map();
    let handleSeq = 0;
    const newHandle = (info) => {
      const h = Buffer.from('h' + (++handleSeq));
      handles.set(h.toString(), info);
      return h;
    };
    const getHandle = (h) => handles.get(h.toString());
    const fail = (reqId, err) => sftp.status(reqId, err && err.code === 2 ? SFTP_STATUS_CODE.NO_SUCH_FILE : SFTP_STATUS_CODE.FAILURE);

    sftp.on('REALPATH', (reqId, p) => {
      const rp = memFsResolve('/home/user', String(p || '.'));
      if (!tree.has(rp)) return fail(reqId, { code: 2 });
      sftp.name(reqId, [{ filename: rp }]);
    });
    sftp.on('OPENDIR', (reqId, p) => {
      const rp = memFsResolve('/home/user', String(p || '.'));
      const node = memFsStat(tree, rp) || tree.get(rp);
      if (!node || node.type !== 'dir') return fail(reqId, { code: 2 });
      sftp.handle(reqId, newHandle({ type: 'dir', path: rp, listed: false }));
    });
    sftp.on('READDIR', (reqId, h) => {
      const info = getHandle(h);
      if (!info || info.type !== 'dir') return fail(reqId, { code: 2 });
      if (info.listed) return sftp.status(reqId, SFTP_STATUS_CODE.EOF);
      info.listed = true;
      const prefix = info.path === '/' ? '/' : info.path + '/';
      const names = [...tree.entries()]
        .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
        .map(([p, n]) => ({
          filename: p.split('/').pop(),
          longname: (n.type === 'dir' ? 'drwxr-xr-x' : n.type === 'symlink' ? 'lrwxrwxrwx' : '-rw-r--r--') + ' mock ' + (n.data ? n.data.length : 0),
          attrs: memFsAttrs(n),
        }));
      sftp.name(reqId, names);
    });
    sftp.on('OPEN', (reqId, p, flags, attrs) => {
      const rp = memFsResolve('/home/user', String(p));
      const wantRead = (flags & SFTP_OPEN_MODE.READ) !== 0;
      const wantWrite = (flags & SFTP_OPEN_MODE.WRITE) !== 0 || (flags & SFTP_OPEN_MODE.CREAT) !== 0;
      const trunc = (flags & SFTP_OPEN_MODE.TRUNC) !== 0;
      if (rp.startsWith(FAULT_CONTROL_PREFIX)) {
        const faultName = rp.slice(FAULT_CONTROL_PREFIX.length);
        if (!wantWrite || !faultName || faultName.includes('/')) return fail(reqId, { code: 2 });
        return sftp.handle(reqId, newHandle({ type: 'fault', faultName, path: rp, buf: Buffer.alloc(0), write: true }));
      }
      let node = tree.get(rp);
      // EXCLUDE(独占创建):已存在即失败 —— 后端靠它做"默认不覆盖"的
      // 服务端守卫(上传冲突/复制临时文件分配)。
      if ((flags & SFTP_OPEN_MODE.EXCLUDE) !== 0 && wantWrite && node) {
        return fail(reqId, null);
      }
      // 符号链接按打开语义跟随(与真实 sftp-server 一致)
      if (node && node.type === 'symlink') {
        node = memFsStat(tree, rp);
        if (!node) return fail(reqId, { code: 2 });
      }
      if (wantRead && (!node || node.type !== 'file')) return fail(reqId, { code: 2 });
      if (wantWrite) {
        if (node && node.type === 'dir') return fail(reqId, null);
        const data = node ? (trunc ? Buffer.alloc(0) : Buffer.from(node.data || '')) : Buffer.alloc(0);
        // 保留原有节点的 mode/权限:真实 sftp-server 截断写不会改权限(0600 的
        // 配置不该因为一次写入变成 umask 的 0644)
        tree.set(rp, { ...(node || {}), type: 'file', data, mtime: Math.floor(Date.now() / 1000) });
      }
      const cur = tree.get(rp);
      sftp.handle(reqId, newHandle({ type: 'file', path: rp, buf: Buffer.from(cur.data || ''), write: wantWrite }));
    });
    sftp.on('READ', (reqId, h, offset, size) => {
      const info = getHandle(h);
      if (!info || info.type !== 'file') return fail(reqId, { code: 2 });
      const node = tree.get(info.path);
      if (!node) return fail(reqId, { code: 2 });
      const slice = (node.data || Buffer.alloc(0)).slice(offset, offset + size);
      if (!slice.length) return sftp.status(reqId, SFTP_STATUS_CODE.EOF);
      const reply = () => sftp.data(reqId, slice);
      const delay = opts.readDelayMs || 0;
      if (delay > 0) setTimeout(reply, delay);
      else reply();
    });
    sftp.on('WRITE', (reqId, h, offset, data) => {
      const info = getHandle(h);
      if (!info || !info.write || (info.type !== 'file' && info.type !== 'fault')) return fail(reqId, null);
      if (info.type === 'file' && faults.failWrite && matchesFaultScope(info.path, faults.failWrite.scopePrefix)) {
        if (!faults.failWrite.armed && faults.failWrite.armOnContains && info.path.includes(faults.failWrite.armOnContains)) {
          faults.failWrite.armed = true;
        }
        if (faults.failWrite.armed) return fail(reqId, null);
      }
      if (offset + data.length > info.buf.length) {
        const bigger = Buffer.alloc(offset + data.length);
        info.buf.copy(bigger, 0);
        info.buf = bigger;
      }
      data.copy(info.buf, offset);
      sftp.status(reqId, SFTP_STATUS_CODE.OK);
    });
    sftp.on('CLOSE', (reqId, h) => {
      const info = getHandle(h);
      if (info && info.type === 'fault') {
        handles.delete(h.toString());
        try {
          const cfg = info.buf.length ? JSON.parse(info.buf.toString('utf8')) : {};
          if (!applyFaultControl(faults, info.faultName, cfg)) return fail(reqId, null);
          return sftp.status(reqId, SFTP_STATUS_CODE.OK);
        } catch {
          return fail(reqId, null);
        }
      }
      if (info && info.write) {
        // 同 OPEN:保留原有 mode,写入只更新内容/时间
        const prev = tree.get(info.path) || {};
        tree.set(info.path, { ...prev, type: 'file', data: info.buf, mtime: Math.floor(Date.now() / 1000) });
      }
      handles.delete(h.toString());
      sftp.status(reqId, SFTP_STATUS_CODE.OK);
    });
    sftp.on('MKDIR', (reqId, p) => {
      const rp = memFsResolve('/home/user', String(p));
      if (tree.has(rp)) return fail(reqId, null);
      tree.set(rp, { type: 'dir', data: null, mtime: Math.floor(Date.now() / 1000) });
      sftp.status(reqId, SFTP_STATUS_CODE.OK);
    });
    sftp.on('RMDIR', (reqId, p) => {
      const rp = memFsResolve('/home/user', String(p));
      const node = tree.get(rp);
      if (!node || node.type !== 'dir') return fail(reqId, { code: 2 });
      const hasChild = [...tree.keys()].some((k) => k !== rp && k.startsWith(rp + '/'));
      if (hasChild) return fail(reqId, null);
      tree.delete(rp);
      sftp.status(reqId, SFTP_STATUS_CODE.OK);
    });
    sftp.on('REMOVE', (reqId, p) => {
      const rp = memFsResolve('/home/user', String(p));
      if (rp.startsWith(FAULT_CONTROL_PREFIX)) {
        const faultName = rp.slice(FAULT_CONTROL_PREFIX.length);
        clearFaultControl(faults, faultName);
        return sftp.status(reqId, SFTP_STATUS_CODE.OK);
      }
      const node = tree.get(rp);
      if (!node || node.type !== 'file') return fail(reqId, { code: 2 });
      tree.delete(rp);
      sftp.status(reqId, SFTP_STATUS_CODE.OK);
    });
    sftp.on('STAT', (reqId, p) => {
      const rp = memFsResolve('/home/user', String(p));
      const node = memFsStat(tree, rp);
      if (!node) return fail(reqId, { code: 2 });
      sftp.attrs(reqId, memFsAttrs(node));
    });
    // LSTAT 不跟随符号链接:传输引擎用它区分链接/普通文件
    sftp.on('LSTAT', (reqId, p) => {
      const rp = memFsResolve('/home/user', String(p));
      const node = tree.get(rp);
      if (!node) return fail(reqId, { code: 2 });
      sftp.attrs(reqId, memFsAttrs(node));
    });
    // SETSTAT = chmod/utimes 语义。编辑器保存前用它把临时文件设成原文件权限,
    // 没有这个 handler 时后端只能回退原位覆写,「权限不漂移」永远走不到主路径。
    sftp.on('SETSTAT', (reqId, p, attrs) => {
      const rp = memFsResolve('/home/user', String(p));
      const node = tree.get(rp);
      if (!node) return fail(reqId, { code: 2 });
      if (attrs && typeof attrs.mode === 'number') node.mode = attrs.mode & 0o7777;
      if (attrs && typeof attrs.mtime === 'number') node.mtime = attrs.mtime;
      sftp.status(reqId, SFTP_STATUS_CODE.OK);
    });
    // RENAME:协议级语义 —— 目标已存在即失败(OpenSSH 对 SSH_FXP_RENAME
    // 目标存在一律拒绝)。原子替换必须走 posix-rename@openssh.com 扩展,
    // 不给 RENAME 开"目标存在也成功"的口子,否则会掩盖真机
    // "占位 0 字节文件 + 普通 RENAME 失败"的发布缺陷(e2e 假绿)。
    sftp.on('RENAME', (reqId, from, to) => {
      const rf = memFsResolve('/home/user', String(from));
      const rt = memFsResolve('/home/user', String(to));
      const node = tree.get(rf);
      maybeInjectRenameRace(tree, faults, rt);
      if (!node || rf === rt) return fail(reqId, { code: 2 });
      if (tree.has(rt)) return fail(reqId, null); // EEXIST → 泛化 Failure,同真实 OpenSSH
      tree.set(rt, node);
      tree.delete(rf);
      sftp.status(reqId, SFTP_STATUS_CODE.OK);
    });
    // posix-rename@openssh.com:目标存在则原子替换(OpenSSH 扩展)
    sftp.on('EXTENDED', (reqId, extName, extData) => {
      if (extName !== 'posix-rename@openssh.com') return fail(reqId, { code: 8 }); // unsupported
      // extData: STRING from, STRING to
      const fromLen = extData.readUInt32BE(0);
      const rf = memFsResolve('/home/user', extData.slice(4, 4 + fromLen).toString());
      const toOff = 4 + fromLen;
      const toLen = extData.readUInt32BE(toOff);
      const rt = memFsResolve('/home/user', extData.slice(toOff + 4, toOff + 4 + toLen).toString());
      const node = tree.get(rf);
      maybeInjectRenameRace(tree, faults, rt);
      if (!node || rf === rt) return fail(reqId, { code: 2 });
      tree.delete(rt);
      tree.set(rt, node);
      tree.delete(rf);
      sftp.status(reqId, SFTP_STATUS_CODE.OK);
    });
    sftp.on('error', () => {});
  });
}

export async function startMockSshd({ user = 'root', password = 'test-pass-123', port = 0, onEvent, commandBlockInput = false, sftpReadDelayMs = 0, catCloseAfter = Number(process.env.NB_MOCK_CAT_CLOSE_AFTER || 0) } = {}) {
  const hostPrivateKey = crypto
    .generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs1', format: 'pem' });
  const tree = makeMemFs();
  const sftpOpts = { readDelayMs: sftpReadDelayMs };
  const sftpFaults = { failWrite: null, renameRace: null };
  // 常驻延迟探测的 cat 通道计数:让"关闭开关"只作用于第一条通道。
  let catOpened = 0;
  // AI 工具 exec 走真实本地 shell(带 __NB_PGID 包装脚本的命令):远端 /home/user
  // 映射到这个临时目录,进程组、超时、中止都是真的;输出再把 realHome 映射回 /home/user,
  // 让真实 pwd 输出的是虚拟远端完整路径(/home/user 或 /home/user/data)而非宿主机临时路径。
  const rawRealHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-mock-home-'));
  const realHome = fs.realpathSync(rawRealHome);
  fs.mkdirSync(path.join(realHome, 'data'), { recursive: true });
  const toReal = (s) => String(s).split('/home/user').join(realHome);
  const toVirtual = (s) => {
    let out = String(s).split(realHome).join('/home/user');
    if (rawRealHome !== realHome) out = out.split(rawRealHome).join('/home/user');
    return out;
  };
  // 按行边界/尾部缓冲安全映射流式输出:遇到换行立刻刷出(__NB_PGID 不延迟),
  // 跨 chunk 切开的 realHome 也能完整替换回 /home/user。
  const createVirtualWriter = (writeFn) => {
    const decoder = new StringDecoder('utf8');
    const keepTail = Math.max(realHome.length, rawRealHome.length) - 1;
    let carry = '';
    const flushSafe = (final = false) => {
      if (!carry) return;
      if (final) {
        writeFn(toVirtual(carry));
        carry = '';
        return;
      }
      const nl = carry.lastIndexOf('\n');
      if (nl >= 0) {
        writeFn(toVirtual(carry.slice(0, nl + 1)));
        carry = carry.slice(nl + 1);
      }
      if (keepTail > 0 && carry.length > keepTail) {
        carry = toVirtual(carry);
        if (carry.length > keepTail) {
          const cut = carry.length - keepTail;
          writeFn(carry.slice(0, cut));
          carry = carry.slice(cut);
        }
      }
    };
    return {
      push(chunk) {
        carry += decoder.write(chunk);
        flushSafe(false);
      },
      end() {
        carry += decoder.end();
        flushSafe(true);
      },
    };
  };
  // 交互终端 cwd(供 CWD_PROBE / NB_CWD)默认 /home/user/data,与登录目录 /home/user 严格区分;
  // 测试可通过 setTerminalCwd(null) 模拟无 PTY 探针结果,独立验证 pwd 兜底回退到 /home/user。
  let terminalCwd = '/home/user/data';
  const loginCwd = '/home/user';
  const execCommands = [];

  const clientListenServers = [];
  const windowChanges = [];
  // Observation only; channel IDs let UI E2E prove which shell received bytes.
  const shellWrites = [];
  const shellCommands = [];
  let shellSeq = 0;
  // 活动客户端 socket:dropClients() 用于模拟网络中断(TCP 直接断,不走 SSH 协议)。
  // 必须用 ssh2 回调里的 client._sock —— net.Server 层 'connection' 给出的 socket
  // 对象销毁后连接仍然存活(0.4.1 e2e 三轮失败才定位到这里)。
  const clientSockets = new Set();
  // 生命周期计数器(可选):用于断言连接/通道是否被正确回收。
  const emit = (kind, delta) => { try { onEvent && onEvent(kind, delta); } catch { /* ignore */ } };
  const server = new Server({ hostKeys: [hostPrivateKey], debug: process.env.SSHD_DEBUG ? (l) => console.log('[SSHD]', l) : undefined }, (client) => {
    emit('client', +1);
    const rawSock = client._sock || client;
    clientSockets.add(rawSock);
    rawSock.on('close', () => clientSockets.delete(rawSock));
    client.on('close', () => emit('client', -1));
    client.on('authentication', (ctx) => {
      // ssh2 服务端认证上下文用 ctx.method 区分认证方式
      if (ctx.method === 'password') {
        if (ctx.username === user && ctx.password === password) return ctx.accept();
        return ctx.reject();
      }
      if (ctx.method === 'publickey') return ctx.accept(); // 测试服务器接受任意公钥（用于验证客户端 key 认证链路）
      return ctx.reject();
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        attachMockSftp(session, tree, emit, sftpOpts, sftpFaults);
        session.on('pty', (ac) => ac());
        session.on('shell', (ac) => {
          emit('shell', +1);
          const stream = ac();
          stream.on('close', () => emit('shell', -1));
          let line = '';
          const shellId = ++shellSeq;
          let bracketed = false;
          let inPaste = false;
          let input = '';
          // nb-pw:打印 "Password: " 并关闭下一行的回显(模拟 sudo 密码提示),该行不算命令
          let awaitingPassword = false;
          const pasteStart = '\x1b[200~', pasteEnd = '\x1b[201~';
          const echo = (text) => { if (!awaitingPassword) stream.write(text); };
          const submit = () => {
            const cmd = line.trim();
            line = '';
            stream.write('\r\n');
            if (awaitingPassword) {
              awaitingPassword = false;
              stream.write('PASSWORD-ACCEPTED\r\nroot@mock:~# ');
              return true;
            }
            if (cmd) {
              shellCommands.push({ shellId, command: cmd });
              if (cmd === 'nb-pw') {
                awaitingPassword = true;
                stream.write('Password: ');
                return true;
              }
              if (commandBlockInput && cmd === 'nebula-e2e-bracketed-on') {
                bracketed = true;
                stream.write('\x1b[?2004hBRACKETED-ON\r\n');
              } else if (commandBlockInput && cmd === 'nebula-e2e-bracketed-off') {
                bracketed = false;
                stream.write('\x1b[?2004lBRACKETED-OFF\r\n');
              } else if (commandBlockInput && cmd === 'whoami\nnebula-probe') {
                // One submitted block, not two Enter events. The mock never evals it.
                stream.write('root\r\nPROBE-OK nebula-e2e\r\n');
              } else if (cmd === 'whoami') stream.write('root\r\n');
              else if (cmd === 'nebula-probe') stream.write('PROBE-OK nebula-e2e\r\n');
              // 会话日志 0.5.0 用例:各类终端行为的最小样本
              else if (cmd === 'nb-color') stream.write('\x1b[31mRED-9137\x1b[0m plain\r\n');
              else if (cmd === 'nb-progress') stream.write('10%\r50%\r100%\r\n');
              else if (cmd === 'nb-alt') stream.write('\x1b[?1049hhidden-9137\x1b[1;1Hinside\x1b[?1049lback-9137\r\n');
              else if (cmd === 'nb-title') stream.write('\x1b]0;mock-title-9137\x07title-ok\r\n');
              // 长输出(T9z3/T9z4):行数须远多于终端行数,选区才能整体滚出视口
              else if (cmd === 'nb-lines') {
                for (let i = 1; i <= 150; i++) stream.write(`nb-line-${String(i).padStart(3, '0')} quote resubscribe line wx_primary succeeded\r\n`);
              }
              else if (cmd === 'nb-chunked') {
                // 同一行分三次、间隔发出:验证按行结束时刻打时间戳。
                // 提示符由最后一个分块一起写,否则公共提示符会插进这一行中间。
                stream.write('chunked-');
                setTimeout(() => { try { stream.write('chunked-'); } catch { /* closed */ } }, 250);
                setTimeout(() => { try { stream.write('done-9137\r\n'); stream.write('root@mock:~# '); } catch { /* closed */ } }, 500);
                return true;
              }
              else if (cmd === 'exit') { stream.end(); return false; }
              else stream.write(`bash: ${cmd}: command not found\r\n`);
            }
            stream.write('root@mock:~# ');
            return true;
          };
          stream.write('Welcome to NebulaShell mock sshd\r\n');
          stream.write('root@mock:~# ');
          stream.on('data', (d) => {
            shellWrites.push({ shellId, data: d.toString() });
            // 最小行规程回显(像 readline 那样,而不是把收到的字节原样弹回):
            // 可打印字符照回显,退格回显 "\b \b",回车换行,Ctrl+C 回显 ^C 并换新提示符,
            // 转义序列(方向键、粘贴标记)不回显。命令历史按"屏幕上看得到回显"校验。
            // Opt-in channels recognize paste boundaries even when SSH splits an
            // escape sequence across packets.
            input += d.toString();
            while (input) {
              if (commandBlockInput && bracketed) {
                const marker = inPaste ? pasteEnd : pasteStart;
                if (input.startsWith(marker)) {
                  inPaste = !inPaste;
                  input = input.slice(marker.length);
                  continue;
                }
                if (marker.startsWith(input)) break;
              }
              if (input[0] === '\x1b' && !inPaste) {
                const seq = input.match(/^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[\s\S]|[^[O])/);
                if (!seq) break;
                input = input.slice(seq[0].length);
                continue;
              }
              const ch = input[0];
              input = input.slice(1);
              if (ch === '\x03') {
                line = ''; inPaste = false; awaitingPassword = false;
                stream.write('^C\r\nroot@mock:~# ');
              } else if (ch === '\r' && !inPaste) {
                if (!submit()) return;
              } else if (ch === '\x7f') {
                if (line) { line = line.slice(0, -1); echo('\b \b'); }
              } else {
                line += inPaste && ch === '\r' ? '\n' : ch;
                echo(inPaste && ch === '\r' ? '\r\n' : ch);
              }
            }
          });
        });
        session.on('window-change', (ac, reject, info) => {
          windowChanges.push(info); // 验证 PTY 尺寸同步(E3)
        });
        session.on('exec', (ac, reject, info) => {
          emit('exec', +1);
          execCommands.push(String(info.command));
          const stream = ac();
          if (String(info.command).includes('__NB_PGID')) {
            // detached = 新会话/进程组,与 sshd 对 exec 会话 setsid 的行为一致。
            const child = spawn('sh', ['-c', toReal(info.command)], {
              cwd: realHome, detached: true, env: { ...process.env, HOME: realHome },
            });
            const outWriter = createVirtualWriter((text) => { try { stream.write(text); } catch { /* closed */ } });
            const errWriter = createVirtualWriter((text) => { try { stream.stderr.write(text); } catch { /* closed */ } });
            child.stdout.on('data', (d) => outWriter.push(d));
            child.stderr.on('data', (d) => errWriter.push(d));
            stream.on('data', (d) => { try { child.stdin.write(d); } catch { /* ignore */ } });
            stream.on('eof', () => { try { child.stdin.end(); } catch { /* ignore */ } });
            child.stdin.on('error', () => {});
            child.on('close', (code, signal) => {
              try {
                outWriter.end();
                errWriter.end();
                if (signal) stream.exit(signal.replace(/^SIG/, ''), false, ''); else stream.exit(code ?? 0);
                stream.end();
              } catch { /* 客户端已关通道 */ }
            });
            return;
          }
          if (String(info.command).includes('utf8split')) {
            // 逐字节发送一个多字节字符串:强制跨 SSH 消息边界,
            // 用于回归"from_utf8_lossy 逐消息转换会把汉字切坏"。
            const bytes = Buffer.from('中文测试\n', 'utf8');
            let i = 0;
            const step = () => {
              if (i >= bytes.length) { stream.exit(0); stream.end(); return; }
              stream.write(bytes.subarray(i, i + 1));
              i += 1;
              setTimeout(step, 120);
            };
            step();
            return;
          }
          // 资源监控探测(monitor::PROBE 读 /proc/*):返回可解析的假数据。
          // 必须让 parse_proc 判定 supported=true,否则监控循环会立刻退出,
          // 监控任务的启停行为就无从观察(回归测试会失去判别力)。
          if (String(info.command).includes('/proc/stat') || String(info.command).includes('__NB_DONE__')) {
            stream.write(
              'cpu  100 0 100 800 0 0 0 0 0 0\n' +
              'MemTotal: 1000000 kB\n' +
              'MemAvailable: 500000 kB\n' +
              'Filesystem 1024-blocks Used Available Capacity Mounted on\n' +
              '/dev/sda1 10000000 4000000 6000000 40% /\n' +
              '__NB_DONE__\n'
            );
            stream.exit(0);
            stream.end();
            return;
          }
          // 文件面板 / 终端 cwd 探针(ssh::CWD_PROBE 含 NB_CWD 标记):模拟
          // "交互 shell 已 cd 到 terminalCwd(默认 /home/user/data)";
          // terminalCwd 为空时输出空串,触发生产回退路径(`pwd 2>/dev/null || cd`)。
          if (String(info.command).includes('NB_CWD')) {
            if (terminalCwd) stream.write(`NB_CWD ${terminalCwd}\n`);
            stream.exit(0);
            stream.end();
            return;
          }
          // AiLink / Batch 与兜底 cwd 探针(src-tauri/src/ssh/probe.rs 直接执行
          // `pwd 2>/dev/null || cd`):返回登录家目录 /home/user,与终端目录 /home/user/data 区分。
          if (String(info.command).trim() === 'pwd 2>/dev/null || cd') {
            stream.write(`${loginCwd}\n`);
            stream.exit(0);
            stream.end();
            return;
          }
          // 延迟探测的常驻回显通道(ssh::probe_latency 执行 PING_ECHO_CMD):
          // stdin 写什么原样回什么,通道保持打开直到客户端关闭 —— 真实 cat 的行为。
          // 不能走下面的 EXEC-OK 分支:那条会立刻 exit/end,客户端会判定通道僵死,
          // 每轮探测都要重建通道(退化成用建通道的往返计时)。
          //
          // 命令是 `cat 2>/dev/null || powershell ...`(POSIX 首选 cat,Windows 回退
          // PowerShell)。这里按首个 token 判断,不要求整串等于 `cat`。
          if (/^cat(\s|$)/.test(String(info.command).trim())) {
            // 只让**第一条** cat 通道按开关关闭:后续重建的通道正常服务,
            // 用例才能验证"重建之后可持续使用"。跨通道计数会让重建出来的
            // 通道也被立刻关掉,测的就不是自愈了。
            const catIndex = catOpened++;
            let catMsgs = 0;
            stream.on('data', (d) => {
              try { stream.write(d); } catch { /* closed */ }
              catMsgs += 1;
              // 测试开关:echo 完第 N 条后就结束 cat,模拟远端进程退出/通道僵死。
              if (catCloseAfter > 0 && catIndex === 0 && catMsgs >= catCloseAfter) {
                try { stream.exit(0); stream.end(); } catch { /* closed */ }
              }
            });
            stream.on('close', () => { /* 客户端关闭通道,cat 随之结束 */ });
            return;
          }
          stream.write(`EXEC-OK:${info.command}\n`);
          stream.exit(0);
          stream.end();
        });
      });
    });
    client.on('error', () => {});
    // —— direct-tcpip:把通道桥接到真实 TCP 目标(跳板链/本地转发的服务端行为) ——
    client.on('tcpip', (accept, reject, info) => {
      let stream = null;
      const upstream = net.connect(info.destPort, info.destIP, () => {
        stream = accept();
        upstream.pipe(stream).pipe(upstream);
        stream.on('close', die); stream.on('error', die);
      });
      const die = () => { try { upstream.destroy(); } catch { /* ignore */ } try { stream && stream.end(); } catch { /* ignore */ } };
      upstream.on('error', die); upstream.on('close', () => { if (stream) die(); });
    });
    // —— tcpip-forward:远端监听,入站连接以 forwarded-tcpip 通道回送客户端 ——
    const listenServers = new Map();
    client.on('request', (accept, reject, name, info) => {
      if (name === 'tcpip-forward') {
        const bindAddr = info.bindAddr || '127.0.0.1';
        const srv = net.createServer((sock) => {
          // 服务端方向的 forwardOut = 向客户端打开 forwarded-tcpip 通道
          client.forwardOut(bindAddr, info.bindPort, sock.remoteAddress || '127.0.0.1', sock.remotePort || 0, (err, chan) => {
            if (err) { sock.destroy(); return; }
            sock.pipe(chan).pipe(sock);
            const die = () => { try { sock.destroy(); } catch { /* ignore */ } try { chan.end(); } catch { /* ignore */ } };
            sock.on('error', die); sock.on('close', die); chan.on('error', die); chan.on('close', die);
          });
        });
        srv.listen(info.bindPort === 0 ? 0 : info.bindPort, '127.0.0.1', () => {
          const port = srv.address().port;
          if (accept) accept(port); // 必须先应答(accept 闭包校验 data.bindPort===0),再改写 info
          if (info.bindPort === 0) info.bindPort = port; // 回连通道携带实际分配端口
          listenServers.set(`${bindAddr}:${info.bindPort}`, srv);
          clientListenServers.push(srv);
        });
        srv.on('error', () => { if (reject) reject(); });
        return;
      }
      if (name === 'cancel-tcpip-forward') {
        const key = `${info.bindAddr || '127.0.0.1'}:${info.bindPort}`;
        const srv = listenServers.get(key);
        if (srv) { try { srv.close(); } catch { /* ignore */ } listenServers.delete(key); }
        if (accept) accept();
        return;
      }
      if (accept) accept();
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  // 主机密钥指纹:SSH wire blob 的 SHA256,hex(legacy 格式)与 base64-nopad(现行)都要给 ——
  // e2e 用它预置 knownHosts 遗留记录,回归"legacy hex 指纹被误判为密钥变更"。
  // ssh2 1.16 的 utils.parseKey 不吃裸 PEM,这里从 JWK 手工拼 ssh-rsa wire blob
  // (已与 `ssh-keygen -y` 输出逐字节比对一致)。
  const jwk = crypto.createPublicKey(hostPrivateKey).export({ format: 'jwk' });
  const mpint = (b64url) => {
    let b = Buffer.from(b64url, 'base64url');
    if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    return Buffer.concat([len, b]);
  };
  const name = Buffer.from(jwk.kty === 'RSA' ? 'ssh-rsa' : jwk.kty);
  const nameLen = Buffer.alloc(4);
  nameLen.writeUInt32BE(name.length);
  const hostKeyBlob = Buffer.concat([nameLen, name, mpint(jwk.e), mpint(jwk.n)]);
  const hostFingerprintHex = crypto.createHash('sha256').update(hostKeyBlob).digest('hex');
  const hostFingerprintB64 = crypto
    .createHash('sha256')
    .update(hostKeyBlob)
    .digest('base64')
    .replace(/=+$/, '');

  return {
    port: server.address().port,
    hostPrivateKey,
    hostFingerprintHex,
    hostFingerprintB64,
    windowChanges,
    shellWrites,
    shellCommands,
    execCommands,
    /// 调整交互终端 cwd 探针返回值(传 null 模拟无 PTY 探针结果以测试 pwd 回退)
    setTerminalCwd: (dir) => { terminalCwd = dir ? String(dir) : null; },
    /// 运行中调整 SFTP READ 延迟(制造可观测的在途传输),0 = 关闭
    setSftpReadDelay: (ms) => { sftpOpts.readDelayMs = ms; },
    /// 模拟网络中断:直接销毁所有客户端 TCP 连接(不经过 SSH 协议层)。
    /// 返回断开的连接数;0 表示当时没有活动连接。
    dropClients: () => {
      const n = clientSockets.size;
      for (const sock of clientSockets) { try { sock.destroy(); } catch { /* ignore */ } }
      clientSockets.clear();
      return n;
    },
    putFile: (p, data) => tree.set(p, { type: 'file', data: Buffer.from(data), mtime: Math.floor(Date.now() / 1000), target: null }),
    /// AI 工具测试:同一份文件同时放进内存 SFTP 与真实 shell 的映射目录。
    realHome,
    toReal,
    toVirtual,
    putRealFile: (p, data) => {
      tree.set(p, { type: 'file', data: Buffer.from(data), mtime: Math.floor(Date.now() / 1000), target: null });
      fs.mkdirSync(path.dirname(toReal(p)), { recursive: true });
      fs.writeFileSync(toReal(p), data);
    },
    /// 预置目录节点(含沿途父目录);putFile 只放文件节点,目录必须显式建
    putDir: (p) => {
      const parts = String(p).split('/').filter(Boolean);
      let cur = '';
      for (const seg of parts) {
        cur += '/' + seg;
        if (!tree.has(cur) || tree.get(cur).type !== 'dir') tree.set(cur, { type: 'dir', data: null, mtime: Math.floor(Date.now() / 1000), target: null });
      }
    },
    removePath: (p) => tree.delete(p),
    close: () => new Promise((r) => {
      for (const s of clientListenServers) { try { s.close(); } catch { /* ignore */ } }
      try { fs.rmSync(realHome, { recursive: true, force: true }); } catch { /* ignore */ }
      server.close(r);
    }),
  };
}
