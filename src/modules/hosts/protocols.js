// 主机协议默认值:ssh / rdp / vnc 的默认端口与用户名,以及非法值回退。
/// 协议是主机的第一等属性:弹窗顶部三张协议卡是唯一切换点(R1),
/// 协议决定端口/用户名默认值,并折叠只对某个协议有意义的表单行。
export const HOST_PROTOCOLS = {
  ssh: { port: '22', user: 'root' },
  rdp: { port: '3389', user: 'Administrator' },
  vnc: { port: '5900', user: 'macos' },
};

export function normalizeProtocol(val) {
  return Object.prototype.hasOwnProperty.call(HOST_PROTOCOLS, val) ? val : 'ssh';
}

/// 远程桌面帧率档位(0 = 不限帧,由服务端按带宽自适应)。
export const RDP_FRAME_RATES = [0, 15, 24, 30, 60, 90, 120, 144];
