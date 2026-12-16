// 主机编辑弹窗的跨子模块可变表单状态(密钥掩码/标签/跳板链)。

/// 密钥字段状态:has=后端已有密文,len=明文长度,mask=占位串,plain=本次揭示的明文。
export const hostForm = {
  secrets: {
    password: { has: false, len: 0, mask: '', plain: null, revealed: false },
    passphrase: { has: false, len: 0, mask: '', plain: null, revealed: false },
    clearPrivateKey: false,
  },
  tags: [],
  jumpIds: [],
};
