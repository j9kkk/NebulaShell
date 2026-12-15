// {{变量}} 模板解析器:语法、去重保序、默认值、必填拦截。
// 纯函数测试 —— 不碰 DOM / 终端 / 设置。
import test from 'node:test';
import assert from 'node:assert/strict';
import { hasSnippetVars, parseSnippetVars, previewSnippetCmd, renderSnippetCmd } from './snippet-vars.js';

test('无变量:解析为空、探测为假、展开原样返回', () => {
  const cmds = ['df -h', 'journalctl -u nginx --since "1 hour ago"', '', 'echo {{not closed', 'echo }} echo'];
  for (const cmd of cmds) {
    assert.deepEqual(parseSnippetVars(cmd), [], `${cmd} 不该解析出变量`);
    assert.equal(hasSnippetVars(cmd), false, `${cmd} 不该被判为含变量`);
    assert.equal(renderSnippetCmd(cmd, {}), cmd, `${cmd} 应原样展开`);
  }
});

test('单个变量:必填项从 values 取到值', () => {
  assert.deepEqual(parseSnippetVars('tail -n {{lines}} /var/log/syslog'), [{ name: 'lines', defaultValue: '' }]);
  assert.equal(hasSnippetVars('tail -n {{lines}} /var/log/syslog'), true);
  assert.equal(renderSnippetCmd('tail -n {{lines}} /var/log/syslog', { lines: '200' }), 'tail -n 200 /var/log/syslog');
});

test('多个变量:按出现顺序、各自取值', () => {
  const cmd = 'ssh -p {{port}} {{user}}@{{host}}';
  assert.deepEqual(parseSnippetVars(cmd), [
    { name: 'port', defaultValue: '' },
    { name: 'user', defaultValue: '' },
    { name: 'host', defaultValue: '' },
  ]);
  assert.equal(renderSnippetCmd(cmd, { port: '2222', user: 'deploy', host: '10.0.0.7' }),
    'ssh -p 2222 deploy@10.0.0.7');
});

test('带默认值:可含空格与常见符号,到首个 }} 结束', () => {
  const cmd = 'tail -n {{lines:200}} {{path:"/var/log/app server.log"}}';
  assert.deepEqual(parseSnippetVars(cmd), [
    { name: 'lines', defaultValue: '200' },
    { name: 'path', defaultValue: '"/var/log/app server.log"' },
  ]);
  assert.equal(renderSnippetCmd(cmd, {}), 'tail -n 200 "/var/log/app server.log"');
  // 值优先于默认值
  assert.equal(renderSnippetCmd(cmd, { lines: '50' }), 'tail -n 50 "/var/log/app server.log"');
  // 默认值里的单个 } 不提前截断,首个 }} 才收尾
  assert.deepEqual(parseSnippetVars('awk {{prog:/a}b}} f'), [{ name: 'prog', defaultValue: '/a}b' }]);
});

test('变量名支持中文、下划线、点与连字符,但禁止以点开头(放过 Go 模板)', () => {
  const cmd = 'docker logs --tail {{行数:100}} {{容器.名字}} {{pod-name}} {{a_b}}';
  assert.deepEqual(parseSnippetVars(cmd).map((v) => v.name), ['行数', '容器.名字', 'pod-name', 'a_b']);
  assert.equal(renderSnippetCmd(cmd, { '容器.名字': 'api', 'pod-name': 'web-1', a_b: 'x' }),
    'docker logs --tail 100 api web-1 x');

  // Go 模板占位符以 `.` 开头,不是参数模板:解析为空、原样展开、不弹填参框
  const goTemplates = [
    'docker stats --no-stream --format "table {{.Name}}\\t{{.CPUPerc}}"',
    'docker inspect --format "{{.State.Running}}" web',
    'echo {{.Name}} {{.CPUPerc}} {{.ID:abc}}',
  ];
  for (const template of goTemplates) {
    assert.deepEqual(parseSnippetVars(template), [], `${template} 不该解析出变量`);
    assert.equal(hasSnippetVars(template), false, `${template} 不该被判为含变量`);
    assert.equal(renderSnippetCmd(template, {}), template, `${template} 应原样展开`);
  }
  // 首字符合法、后续含点的变量名仍然保留
  assert.deepEqual(parseSnippetVars('{{a.b}} {{A.B}} {{0.x}}'), [
    { name: 'a.b', defaultValue: '' },
    { name: 'A.B', defaultValue: '' },
    { name: '0.x', defaultValue: '' },
  ]);
});

test('重复变量:去重保序,默认值取首个非空', () => {
  const cmd = 'cp {{src}} {{dst:/tmp/a}} && ls {{src}} && echo {{dst}}';
  assert.deepEqual(parseSnippetVars(cmd), [
    { name: 'src', defaultValue: '' },
    { name: 'dst', defaultValue: '/tmp/a' },
  ]);
  // 首次出现无默认值、后续带默认值:补上首个非空默认值
  assert.deepEqual(parseSnippetVars('a {{x}} b {{x:def}} c {{x:other}}'), [{ name: 'x', defaultValue: 'def' }]);
  // 所有出现位置都替换成同一个值
  assert.equal(renderSnippetCmd(cmd, { src: '/etc/hosts' }), 'cp /etc/hosts /tmp/a && ls /etc/hosts && echo /tmp/a');
});

test('特殊字符:值里的空格保留,换行被压成空格;美元符号不进正则替换', () => {
  const cmd = 'grep -r {{pattern:/etc}} .';
  assert.equal(renderSnippetCmd(cmd, { pattern: 'a  b' }), 'grep -r a  b .');
  assert.equal(renderSnippetCmd(cmd, { pattern: 'x\ny' }), 'grep -r x y .');
  // 值里的 $& $1 {{x}} 必须是字面量,不能被 String.replace 当替换模板
  assert.equal(renderSnippetCmd('echo {{v}}', { v: '$& $1 {{v}}' }), 'echo $& $1 {{v}}');
});

test('必填拦截:缺项抛错并点名,不给远程发带 {{name}} 的命令', () => {
  const cmd = 'ssh {{user}}@{{host:10.0.0.1}}';
  assert.throws(() => renderSnippetCmd(cmd, {}), /缺少必填参数：user/);
  assert.throws(() => renderSnippetCmd(cmd, { user: '   ' }), /缺少必填参数：user/, '纯空白等于没填');
  assert.throws(() => renderSnippetCmd('{{a}} {{b}}', {}), /缺少必填参数：a、b/);
  // 默认值可以兜住必填
  assert.equal(renderSnippetCmd(cmd, { user: 'root' }), 'ssh root@10.0.0.1');
});

test('values 也接受 Map(弹窗内部按名字收集)', () => {
  const values = new Map([['port', '22']]);
  assert.equal(renderSnippetCmd('ssh -p {{port}} {{host:h1}}', values), 'ssh -p 22 h1');
});

test('预览:未填的必填项原样保留并标记 incomplete,填满后与展开结果一致', () => {
  const cmd = 'ssh -p {{port:22}} {{user}}@{{host}}';
  assert.deepEqual(previewSnippetCmd(cmd, {}), { text: 'ssh -p 22 {{user}}@{{host}}', complete: false });
  assert.deepEqual(previewSnippetCmd(cmd, { user: 'root', host: 'h1' }),
    { text: 'ssh -p 22 root@h1', complete: true });
  // 无变量命令:预览就是原文,且视为完整
  assert.deepEqual(previewSnippetCmd('df -h', {}), { text: 'df -h', complete: true });
});
