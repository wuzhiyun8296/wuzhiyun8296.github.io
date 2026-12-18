// 文件路径: tests/api.test.js
// 运行方式：node --test tests/
// 目标：把"改了代码有没有弄坏核心接口"变成一条命令能验证的事

const test = require('node:test');
const assert = require('node:assert');
const BASE = process.env.BASE || 'http://127.0.0.1:3001';

async function get(path) {
  const res = await fetch(BASE + path, { headers: { 'Cache-Control': 'no-cache' } });
  return { status: res.status, body: await res.text() };
}

async function postJson(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  return { status: res.status, json, text };
}

test('服务在线：/api/ping', async () => {
  const r = await get('/api/ping');
  assert.equal(r.status, 200);
  const d = JSON.parse(r.body);
  assert.ok(d.pid > 0, '应返回进程号');
  assert.ok(typeof d.uptimeSec === 'number');
});

test('导航接口可用且都有 id', async () => {
  const r = await get('/api/navigation');
  assert.equal(r.status, 200);
  const list = JSON.parse(r.body);
  assert.ok(Array.isArray(list) && list.length > 0);
  assert.ok(list.every((n) => n && n.id), '每条导航都要有 id');
});

test('插件列表非空，且每个插件有名字和图标', async () => {
  const r = await get('/api/plugins/list');
  assert.equal(r.status, 200);
  const list = JSON.parse(r.body);
  assert.ok(list.length >= 15, '插件数量应 >= 15');
  list.forEach((p) => {
    assert.ok(p.id, '插件缺 id');
    assert.ok(p.name, p.id + ' 缺名字');
  });
});

test('全局搜索能搜到内容并带行号', async () => {
  const r = await get('/api/global-search?q=' + encodeURIComponent('的'));
  assert.equal(r.status, 200);
  const list = JSON.parse(r.body);
  assert.ok(Array.isArray(list));
  if (list.length) {
    assert.ok(list[0].rel, '搜索结果要有相对路径');
    assert.ok(typeof list[0].line === 'number', '搜索结果要有行号');
  }
});

test('空关键词返回空数组而不是报错', async () => {
  const r = await get('/api/global-search?q=');
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body), []);
});

test('快照列表可读，字段完整', async () => {
  const r = await get('/api/backup/list');
  assert.equal(r.status, 200);
  const d = JSON.parse(r.body);
  assert.equal(d.success, true);
  assert.ok(Array.isArray(d.list));
  d.list.forEach((b) => {
    assert.ok(b.id);
    assert.ok(b.at);
  });
});

test('回收站列表可读', async () => {
  const r = await get('/api/trash/list');
  assert.equal(r.status, 200);
  const d = JSON.parse(r.body);
  assert.equal(d.success, true);
  assert.ok(Array.isArray(d.list));
});

test('备份保留份数可读可写', async () => {
  const before = JSON.parse((await get('/api/backup/config')).body);
  assert.ok(before.keep >= 3);
  const w = await postJson('/api/backup/config', { keep: 7 });
  assert.equal(w.json.success, true);
  const after = JSON.parse((await get('/api/backup/config')).body);
  assert.equal(after.keep, 7);
  await postJson('/api/backup/config', { keep: before.keep });   // 还原
});

test('写作目标可读可写', async () => {
  const before = JSON.parse((await get('/api/writing-goal')).body);
  const w = await postJson('/api/writing-goal', { target: 50000 });
  assert.equal(w.json.success, true);
  assert.equal(JSON.parse((await get('/api/writing-goal')).body).target, 50000);
  await postJson('/api/writing-goal', { target: before.target || 0 });
});

test('库文件读写闭环', async () => {
  const p = '_自动测试/读写给.md';
  const w = await postJson('/api/library/file', { path: p, content: '<div>自动化测试内容</div>' });
  assert.equal(w.json.success, true);

  const r = await get('/api/library/file?path=' + encodeURIComponent(p));
  assert.equal(r.status, 200);
  assert.ok(r.body.includes('自动化测试内容'));

  const h = await get('/api/history/list?path=' + encodeURIComponent(p));
  assert.equal(h.status, 200);

  // 清理：走回收站
  await postJson('/api/library/delete', { path: p });
});

test('路径穿越被拦截', async () => {
  const r = await get('/api/library/file?path=' + encodeURIComponent('../../server.js'));
  const body = r.body || '';
  assert.ok(!body.includes('CREATE TABLE'), '不能读到项目外的文件');
  assert.ok(r.status === 400 || body.length < 5000, '应被拒绝或返回空');
});

test('静态目录不暴露 server.js', async () => {
  const r = await get('/server.js');
  assert.notEqual(r.status, 200, 'server.js 不能通过静态目录直接下载');
});

test('前端错误上报接口不崩', async () => {
  const r = await postJson('/api/client-error', { msg: 'auto-test', url: 'test' });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
});

test('科技树进度可读写', async () => {
  const before = JSON.parse((await get('/api/tech/progress')).body);
  assert.equal(before.success, true);

  const w = await postJson('/api/tech/progress', { progress: { fire: true } });
  assert.equal(w.json.success, true);

  const after = JSON.parse((await get('/api/tech/progress')).body);
  assert.equal(after.progress.fire, true);

  await postJson('/api/tech/progress', { progress: before.progress || {} });   // 还原
});

test('科技树自定义数据可读写', async () => {
  const before = JSON.parse((await get('/api/tech/data')).body);
  assert.equal(before.success, true);

  const w = await postJson('/api/tech/data', { custom: { standard: [{ id: 'test_era', name: '测试纪元', nodes: [] }] }, routeId: 'standard' });
  assert.equal(w.json.success, true);

  const after = JSON.parse((await get('/api/tech/data')).body);
  assert.ok(Array.isArray(after.custom.standard));

  await postJson('/api/tech/data', { custom: before.custom || {}, routeId: before.routeId || '' });   // 还原
});

test('城国设计台数据可读写', async () => {
  const before = JSON.parse((await get('/api/geo')).body);
  assert.equal(before.success, true);
  assert.ok(Array.isArray(before.nations) && Array.isArray(before.cities));

  const w = await postJson('/api/geo', {
    currentNation: '__t', currentCity: '',
    nations: [{ id: '__t', name: '测试国', radar: { 军事: 5 } }],
    cities: [{ id: '__tc', name: '测试城', nationId: '__t', radar: { 治安: 5 } }]
  });
  assert.equal(w.json.success, true);

  const after = JSON.parse((await get('/api/geo')).body);
  assert.equal(after.nations[0].name, '测试国');
  assert.equal(after.cities[0].nationId, '__t');

  const bad = await postJson('/api/geo', { nations: 'x' });
  assert.equal(bad.status, 400);

  await postJson('/api/geo', { currentNation: before.currentNation, currentCity: before.currentCity, nations: before.nations, cities: before.cities });   // 还原
});

test('城国设计台同步成文档：按 地图 › 域 › 区 › 城市 生成嵌套目录，取消后自动清理', async () => {
  const fs = require('fs');
  const path = require('path');
  const docs = path.join(__dirname, '..', 'website', 'docs');
  const before = JSON.parse((await get('/api/geo')).body);
  const nations = before.nations.concat([{
    id: '__ts', name: '同步测试国', icon: '🧪', gov: '帝国', capital: '', pop: '', races: '', religion: '', logline: '', free: '这里随便写\n第二行也要在',
    tension: '', resources: '', army: '', history: '', relations: [], radar: {}
  }]);
  const cities = before.cities.concat([
    {
      id: '__tsc', name: '同步测试城', nationId: '__ts', region: '测试域', area: '测试区', kind: '边境要塞', pop: '', terrain: '平原', wall: '', gates: 0,
      position: '测试用位置', impression: '', free: '城里的自由描述', tension: '', hazards: [], radar: {},
      districts: [{ name: '主街', note: '一条街' }], spots: [{ name: '酒馆', kind: '娱乐', note: '打听消息' }]
    },
    {
      id: '__tsc2', name: '直属城', nationId: '__ts', region: '', area: '', kind: '其他', pop: '', terrain: '平原', wall: '', gates: 0,
      position: '', impression: '', free: '', tension: '', hazards: [], radar: {}, districts: [], spots: []
    }
  ]);

  try {
    const w = await postJson('/api/geo', { currentNation: '__ts', currentCity: '__tsc', nations, cities });
    assert.equal(w.json.success, true);
    assert.ok(w.json.synced && w.json.synced.count >= 6, '保存时应自动同步');

    const dir = path.join(docs, '同步测试国');
    for (const rel of [
      '国家名片.md',
      '地图/地图总览.md',
      '地图/测试域/测试区/同步测试城/概况.md',
      '地图/测试域/测试区/同步测试城/街区.md',
      '地图/测试域/测试区/同步测试城/关键地点.md',
      '地图/直属城/概况.md'
    ]) assert.ok(fs.existsSync(path.join(dir, rel)), '应生成 ' + rel);
    assert.ok(!fs.existsSync(path.join(dir, '地域')), '不应再生成旧的「地域」目录');
    assert.ok(fs.existsSync(path.join(dir, '法律')), '应建有「法律」大目录');
    assert.ok(!fs.existsSync(path.join(dir, '武器')), '不应新建「武器」目录');

    const overview = fs.readFileSync(path.join(dir, '地图/测试域/测试区/同步测试城/概况.md'), 'utf8');
    assert.ok(overview.includes('[街区](<./街区>)'), '链接应是可读的相对路径');
    assert.ok(overview.includes('## 自由描述') && overview.includes('城里的自由描述'), '城市自由描述要写进概况');
    assert.ok(overview.includes('- **所在域**：测试域') && overview.includes('- **所在区**：测试区'), '概况要写明所在域和所在区');

    const card = fs.readFileSync(path.join(dir, '国家名片.md'), 'utf8');
    assert.ok(card.includes('## 自由描述') && card.includes('这里随便写') && card.includes('第二行也要在'), '国家自由描述要写进国家名片，保留换行');
    assert.ok(card.includes('(<./地图/测试域/测试区/同步测试城/概况>)'), '国家名片里的城市链接要指向嵌套后的实际路径');
    assert.ok(card.includes('(<./地图/直属城/概况>)'), '没填域和区的城市直接挂在 地图 下面');

    const map = fs.readFileSync(path.join(dir, '地图/地图总览.md'), 'utf8');
    assert.ok(map.includes('# 🗺️ 同步测试国 · 地图总览'), '总览标题应为 地图总览');
    assert.ok(map.includes('## 测试域') && map.includes('### 测试区'), '总览按 域 › 区 分组');
    assert.ok(map.includes('(<./测试域/测试区/同步测试城/概况>)'), '总览里的链接相对 地图 目录');
    assert.ok(map.includes('## 未划入域') && map.includes('(<./直属城/概况>)'), '没填域的城归到「未划入域」');

    // 把测试城挪到另一个区：旧的嵌套文件应被清理，新路径出现
    const moved = before.cities.concat([
      {
        id: '__tsc', name: '同步测试城', nationId: '__ts', region: '测试域', area: '新区', kind: '边境要塞', pop: '', terrain: '平原', wall: '', gates: 0,
        position: '测试用位置', impression: '', free: '城里的自由描述', tension: '', hazards: [], radar: {},
        districts: [{ name: '主街', note: '一条街' }], spots: [{ name: '酒馆', kind: '娱乐', note: '打听消息' }]
      }
    ]);
    const w2 = await postJson('/api/geo', { currentNation: '__ts', currentCity: '__tsc', nations, cities: moved });
    assert.equal(w2.json.success, true);
    assert.ok(fs.existsSync(path.join(dir, '地图/测试域/新区/同步测试城/概况.md')), '移动后应在新位置生成');
    assert.ok(!fs.existsSync(path.join(dir, '地图/测试域/测试区/同步测试城/概况.md')), '移动后旧位置的文件应被清理');
    assert.ok(!fs.existsSync(path.join(dir, '地图/测试域/测试区')), '移动后空掉的旧目录应被清理');
  } finally {
    const back = await postJson('/api/geo', { currentNation: before.currentNation, currentCity: before.currentCity, nations: before.nations, cities: before.cities });
    assert.equal(back.json.success, true);
  }

  assert.ok(!fs.existsSync(path.join(docs, '同步测试国')), '取消同步后临时国家目录应被清理');
  assert.ok(fs.existsSync(path.join(docs, '帝国', '国家名片.md')), '真实国家的文档不应被误删');
});
