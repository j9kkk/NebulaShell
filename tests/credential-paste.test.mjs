// Wave C0 云账号 / AI 凭据智能粘贴分类器单元测试。
// Run: node --experimental-vm-modules --test tests/credential-paste.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyCloudCredential, classifyAiCredential } from '../src/shared/credential-paste.js';

const TENCENT_ID = 'AKIDa1b2c3d4e5f6g7h8i9j0k1l2m3n4';
const ALIYUN_ID = 'LTAI5t8Kp2Lm9Qr4Tv7Wz1Yb';
const SECRET_32 = 'K9xP2mQ7vR4nL8wT3bF6yH1cJ5dZ0sA9';
const SECRET_B64 = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCY9kL2mN4pQ=';

test('classifyCloudCredential: 单字段错贴自动路由（AKID / LTAI / Secret）', () => {
  const tc = classifyCloudCredential(`  ${TENCENT_ID}\n`, 'secret', 'tencent');
  assert.ok(tc);
  assert.equal(tc.target, 'keyId');
  assert.equal(tc.cleaned, TENCENT_ID);
  assert.equal(tc.detectedVendor, 'tencent');
  assert.equal(tc.vendorMismatch, false);
  assert.match(tc.note, /AKID/);

  const ali = classifyCloudCredential(ALIYUN_ID, 'secret', 'aliyun');
  assert.ok(ali);
  assert.equal(ali.target, 'keyId');
  assert.equal(ali.cleaned, ALIYUN_ID);
  assert.equal(ali.detectedVendor, 'aliyun');
  assert.equal(ali.vendorMismatch, false);
  assert.match(ali.note, /LTAI/);

  const sec = classifyCloudCredential(` ${SECRET_32} `, 'keyId', 'tencent');
  assert.ok(sec);
  assert.equal(sec.target, 'secret');
  assert.equal(sec.cleaned, SECRET_32);
  assert.ok(sec.note);

  const secB64 = classifyCloudCredential(SECRET_B64, 'keyId', 'aliyun');
  assert.ok(secB64);
  assert.equal(secB64.target, 'secret');
  assert.equal(secB64.cleaned, SECRET_B64);
});

test('classifyCloudCredential: 跨云厂商不匹配提示（AKID in aliyun / LTAI in tencent）', () => {
  const akidInAli = classifyCloudCredential(TENCENT_ID, 'secret', 'aliyun');
  assert.ok(akidInAli);
  assert.equal(akidInAli.target, 'keyId');
  assert.equal(akidInAli.detectedVendor, 'tencent');
  assert.equal(akidInAli.vendorMismatch, true);
  assert.match(akidInAli.note, /阿里云/);

  const ltaiInTc = classifyCloudCredential(ALIYUN_ID, 'secret', 'tencent');
  assert.ok(ltaiInTc);
  assert.equal(ltaiInTc.target, 'keyId');
  assert.equal(ltaiInTc.detectedVendor, 'aliyun');
  assert.equal(ltaiInTc.vendorMismatch, true);
  assert.match(ltaiInTc.note, /腾讯云/);
});

test('classifyCloudCredential: 双行粘贴拆分（正序 / 反序 / CRLF / 厂商提醒）', () => {
  const pair1 = classifyCloudCredential(`${TENCENT_ID}\n${SECRET_32}`, 'keyId', 'tencent');
  assert.deepEqual(pair1.pair, { keyId: TENCENT_ID, secret: SECRET_32 });
  assert.equal(pair1.detectedVendor, 'tencent');
  assert.equal(pair1.vendorMismatch, false);
  assert.ok(pair1.note);

  const pair2 = classifyCloudCredential(`  ${SECRET_32}  \r\n\r\n  ${ALIYUN_ID}  `, 'secret', 'tencent');
  assert.deepEqual(pair2.pair, { keyId: ALIYUN_ID, secret: SECRET_32 });
  assert.equal(pair2.detectedVendor, 'aliyun');
  assert.equal(pair2.vendorMismatch, true);
  assert.match(pair2.note, /腾讯云/);
});

test('classifyCloudCredential: 同字段无拦截 & 非法/低熵/普通文本返回 null', () => {
  // 同字段 no-op
  assert.equal(classifyCloudCredential(TENCENT_ID, 'keyId', 'tencent'), null);
  assert.equal(classifyCloudCredential(ALIYUN_ID, 'keyId', 'aliyun'), null);
  assert.equal(classifyCloudCredential(SECRET_32, 'secret', 'tencent'), null);

  // 空值、非字符串、多行或普通文本
  assert.equal(classifyCloudCredential('', 'keyId', 'tencent'), null);
  assert.equal(classifyCloudCredential('   \n  ', 'secret', 'tencent'), null);
  assert.equal(classifyCloudCredential(null, 'keyId', 'tencent'), null);
  assert.equal(classifyCloudCredential('hello world', 'keyId', 'tencent'), null);
  assert.equal(classifyCloudCredential('AKIDshort123', 'secret', 'tencent'), null);
  assert.equal(classifyCloudCredential('LTAIshort1', 'secret', 'aliyun'), null);

  // 低熵 / 路径 / 纯单类字符不误判为 secret
  assert.equal(classifyCloudCredential('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'keyId', 'tencent'), null);
  assert.equal(classifyCloudCredential('my-very-long-kubernetes-deployment-name', 'keyId', 'tencent'), null);
  assert.equal(classifyCloudCredential('12345678901234567890123456789012', 'keyId', 'tencent'), null);
  assert.equal(classifyCloudCredential('Ab1Ab1Ab1Ab1Ab1Ab1Ab1Ab1Ab1Ab1', 'keyId', 'tencent'), null);
  assert.equal(classifyCloudCredential('/Users/Alice/Projects/NebulaShell2026', 'keyId', 'tencent'), null);
  assert.equal(classifyCloudCredential(`${TENCENT_ID}\n${SECRET_32}\nextra`, 'keyId', 'tencent'), null);
  assert.equal(classifyCloudCredential(`${TENCENT_ID}\nnot a secret`, 'keyId', 'tencent'), null);
});

test('classifyAiCredential: URL 与已知 API Key 前缀单字段路由', () => {
  const url = classifyAiCredential('  https://api.openai.com/v1 \n', 'apiKey');
  assert.ok(url);
  assert.equal(url.target, 'baseUrl');
  assert.equal(url.cleaned, 'https://api.openai.com/v1');
  assert.ok(url.note);

  const localUrl = classifyAiCredential('http://localhost:11434/v1', 'apiKey');
  assert.ok(localUrl);
  assert.equal(localUrl.target, 'baseUrl');
  assert.equal(localUrl.cleaned, 'http://localhost:11434/v1');

  const keys = [
    'sk-abcdefgh123456',
    'sk-ant-api03-abcdefgh123456',
    'sk-proj-abcdefgh123456',
    'AIzaSyD1234567890abcdefghij',
    'gsk_1234567890abcdefghij',
    'xai-1234567890abcdef',
  ];
  for (const key of keys) {
    const hit = classifyAiCredential(` ${key} `, 'baseUrl');
    assert.ok(hit, `expected ${key} to classify as apiKey`);
    assert.equal(hit.target, 'apiKey');
    assert.equal(hit.cleaned, key);
    assert.ok(hit.note);
  }
});

test('classifyAiCredential: 双行 Base URL + API Key 拆分', () => {
  const pair1 = classifyAiCredential('https://api.anthropic.com/v1\nsk-ant-api03-abcdefgh123456', 'baseUrl');
  assert.deepEqual(pair1.pair, {
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'sk-ant-api03-abcdefgh123456',
  });
  assert.ok(pair1.note);

  const pair2 = classifyAiCredential('sk-proj-abcdefgh123456\r\nhttps://api.openai.com/v1', 'apiKey');
  assert.deepEqual(pair2.pair, {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-proj-abcdefgh123456',
  });
  assert.ok(pair2.note);
});

test('classifyAiCredential: 同字段无拦截 & 未识别文本返回 null', () => {
  assert.equal(classifyAiCredential('https://api.openai.com/v1', 'baseUrl'), null);
  assert.equal(classifyAiCredential('sk-abcdefgh123456', 'apiKey'), null);
  assert.equal(classifyAiCredential('', 'baseUrl'), null);
  assert.equal(classifyAiCredential(undefined, 'apiKey'), null);
  assert.equal(classifyAiCredential('just plain text', 'baseUrl'), null);
  assert.equal(classifyAiCredential('https://example.com has spaces', 'apiKey'), null);
  assert.equal(classifyAiCredential('ftp://files.example.com', 'apiKey'), null);
  assert.equal(classifyAiCredential('sk-short', 'baseUrl'), null);
  assert.equal(classifyAiCredential('sk-ant-short123', 'baseUrl'), null);
  assert.equal(classifyAiCredential('sk-proj-short123', 'baseUrl'), null);
  assert.equal(classifyAiCredential('AIzaShort', 'baseUrl'), null);
  assert.equal(classifyAiCredential('https://a.com\nhttps://b.com', 'baseUrl'), null);
  assert.equal(classifyAiCredential('https://a.com\nsk-abcdefgh123456\nextra', 'baseUrl'), null);
});
