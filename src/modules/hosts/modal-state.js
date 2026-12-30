// 主机编辑弹窗的跨子模块可变表单状态(密钥掩码/代次隔离/标签/跳板链)。

export const HOST_SECRET_FIELDS = Object.freeze(['password', 'passphrase']);

/// 单个密钥字段状态:has=后端已有密文,len=明文长度,mask=占位串,plain=本次揭示的明文,
/// fetched=是否已取回明文,dirty=用户是否已改写输入,loading=是否有在途揭示请求,
/// hostId/formGen=所属主机与表单代次。
export function createSecretFieldState({
  has = false,
  len = 0,
  mask = '',
  hostId = '',
  formGen = 0,
} = {}) {
  return {
    has: !!has,
    len: Number(len) || 0,
    mask: String(mask || ''),
    plain: null,
    revealed: false,
    fetched: false,
    dirty: false,
    loading: false,
    hostId: String(hostId || ''),
    formGen: Number(formGen) || 0,
  };
}

/// 密码与私钥口令共用表单代次(gen)、开合态(open)、主机标识(hostId)，
/// 各字段维护单调递增的揭示序号(secretSeq)与输入版本号(secretInputVer)。
export const hostForm = {
  gen: 0,
  open: false,
  hostId: '',
  secretSeq: { password: 0, passphrase: 0 },
  secretInputVer: { password: 0, passphrase: 0 },
  secrets: {
    password: createSecretFieldState(),
    passphrase: createSecretFieldState(),
    clearPrivateKey: false,
  },
  tags: [],
  jumpIds: [],
};
