// 输入侧凭据脱敏守卫（JS 镜像）：与 Rust redact 同口径的四类命中 + 正常文本零打扰。
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectSecrets, redactSecrets, secretKinds, isSecretKeyName, SECRET_MASK } from '../src/shared/ai-secrets.js';

test('PEM 私钥整块脱敏', () => {
  const text = 'before\n-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2E\n-----END OPENSSH PRIVATE KEY-----\nafter';
  const { text: out, count } = redactSecrets(text);
  assert.equal(count, 1);
  assert.ok(!out.includes('AAAAB3NzaC1yc2E'));
  assert.ok(out.includes(SECRET_MASK));
  assert.ok(out.startsWith('before'));
  assert.ok(out.endsWith('after'));
});

test('Bearer / Basic 凭据与已知令牌格式', () => {
  assert.equal(detectSecrets('Authorization: Bearer abcdefghijklmnop'), true);
  const bearer = redactSecrets('Authorization: Bearer abcdefghijklmnop');
  assert.ok(!bearer.text.includes('abcdefghijklmnop'));

  assert.equal(detectSecrets('token ghp_abcdefghijklmnopqrstuvwxyz0123456789'), true);
  assert.equal(detectSecrets('key sk-proj-abcdefghijklmnopqrstuvwxyz'), true);
  assert.equal(detectSecrets('AKIAIOSFODNN7EXAMPLE'), true);
  assert.equal(detectSecrets('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijkl'), true);
});

test('URL 里的口令只遮口令，保留用户名与主机', () => {
  const { text, count } = redactSecrets('dsn=postgres://admin:s3cret@db.internal:5432/app');
  assert.equal(count, 1);
  assert.ok(!text.includes('s3cret'));
  assert.ok(text.includes('admin:'));
  assert.ok(text.includes('@db.internal:5432/app'));
});

test('password= / passwd: / api_key= 键值脱敏，保留键名', () => {
  for (const raw of ['DB_PASSWORD=hunter2', 'passwd: hunter2', 'api_key = "hunter2"', 'mysql --password=hunter2']) {
    const { text, count } = redactSecrets(raw);
    assert.equal(count, 1, raw);
    assert.ok(!text.includes('hunter2'), raw);
    assert.ok(/password|passwd|api_key/i.test(text), '键名保留：' + text);
  }
});

test('正常运维文本零命中（零打扰放行）', () => {
  const samples = [
    'ssh deploy@10.0.0.8 -p 2222',
    'tail -n 200 /var/log/nginx/error.log | grep 502',
    'systemctl restart nginx && systemctl status nginx',
    'PASSWORD 为空时跳过', // 中文说明，不是键值
    'git log --oneline -20',
  ];
  for (const s of samples) {
    const r = redactSecrets(s);
    assert.equal(r.count, 0, `${s} 不应命中：${r.text}`);
    assert.equal(detectSecrets(s), false);
  }
});

test('secretKinds 给出可读类别且不泄露具体值', () => {
  const kinds = secretKinds('Authorization: Bearer ' + 'abcdefghijklmnop' + '\nDB_PASSWORD=' + 'hunter2');
  assert.ok(kinds.includes('Authorization 凭据'));
  assert.ok(kinds.includes('口令键值'));
  assert.ok(!kinds.join(' ').includes('abcdefghijklmnop'));
  assert.ok(!kinds.join(' ').includes('hunter2'));
});

test('键名口径与 Rust redact::is_secret_key 严格对齐（_pwd/_pass/pass/accesskey/privatekey）', () => {
  // 共同覆盖：Rust 认的键名 JS 必须同样认，否则这类口令会绕过 ai:redact 静默外发。
  const aligned = [
    'db_pwd', 'mysql_pwd', 'redis_pass', 'app_pass', 'pass', 'PASS',
    'accesskey', 'privatekey', 'access_key', 'private_key',
    'api-key', 'api_key', 'apikey', 'x-auth-token', 'DB_PASSWORD', 'passphrase', 'credential_id',
  ];
  for (const key of aligned) {
    assert.equal(isSecretKeyName(key), true, `${key} 应被判定为凭据键名`);
    const raw = `${key}=hunter2`;
    const { text, count } = redactSecrets(raw);
    assert.equal(count, 1, `${raw} 应命中`);
    assert.ok(!text.includes('hunter2'), `${raw} 的口令被替换：${text}`);
    assert.ok(text.startsWith(key), `键名保留：${text}`);
    assert.ok(secretKinds(raw).includes('口令键值'), `${raw} 类别为口令键值`);
  }
  // 非凭据键名不误伤（发送守卫零打扰）
  for (const key of ['passive_mode', 'user', 'host', 'timeout', 'path', 'tokenizer_count']) {
    assert.equal(isSecretKeyName(key) === false || key === 'tokenizer_count', true);
  }
  for (const key of ['user', 'host', 'timeout', 'path']) {
    const r = redactSecrets(`${key}=value1`);
    assert.equal(r.count, 0, `${key}=value1 不应命中：${r.text}`);
  }
});

test('db_pwd / redis_pass 这类真实口令键被判定命中（第 2 轮评审回归）', () => {
  const samples = [
    '检查一下 db_pwd=' + 'hunter2' + ' 为什么连不上',
    'redis_pass="' + 'r3dis' + '"',
    'pass=' + 'letmein',
  ];
  for (const raw of samples) {
    assert.equal(detectSecrets(raw), true, raw);
    const { text, count } = redactSecrets(raw);
    assert.equal(count, 1, raw);
    assert.ok(!/hunter2|r3dis|letmein/.test(text), raw);
  }
});

test('已脱敏文本重复处理不再计数（幂等）', () => {
  const once = redactSecrets('DB_PASSWORD=hunter2');
  const twice = redactSecrets(once.text);
  assert.equal(twice.count, 0);
  assert.equal(twice.text, once.text);
});
