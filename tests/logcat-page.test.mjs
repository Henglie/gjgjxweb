import test from 'node:test';
import assert from 'node:assert/strict';
import {GJLogcat} from '../js/logcat.js';

class FakeFragment {
  constructor() { this.isFragment = true; this.children = []; }
  appendChild(node) { this.children.push(node); return node; }
}
class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.textContent = '';
    this.value = ''; this.checked = false; this.hidden = false; this.disabled = false; this.title = '';
    this.className = ''; this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 100;
    this.listeners = new Map(); this.classes = new Set();
  }
  get classList() {
    const self = this;
    return {add: name => self.classes.add(name), remove: name => self.classes.delete(name), contains: name => self.classes.has(name)};
  }
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0] ?? null; }
  appendChild(node) {
    if (node?.isFragment) { for (const child of node.children) this.children.push(child); node.children = []; }
    else this.children.push(node);
    this.scrollHeight = this.children.length * 20;
    return node;
  }
  replaceChildren(...nodes) {
    this.children = nodes.flatMap(node => node?.isFragment ? node.children : [node]).filter(Boolean);
    this.scrollHeight = this.children.length * 20;
  }
  removeChild(node) {
    const at = this.children.indexOf(node);
    if (at >= 0) this.children.splice(at, 1);
    this.scrollHeight = this.children.length * 20;
    return node;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatch(type, event = {}) { for (const fn of this.listeners.get(type) ?? []) fn(event); }
  focus() {}
  closest() { return null; }
}

const elements = new Map();
const bufferBoxes = ['main', 'system', 'crash', 'kernel', 'events'].map(name => {
  const box = new FakeElement('input');
  box.dataset.logcatBuffer = name; box.checked = ['main', 'system', 'crash'].includes(name);
  return box;
});
for (const id of ['logcat-rows','logcat-latest','logcat-state','logcat-summary','logcat-start','logcat-pause','logcat-stop','logcat-clear-device','logcat-format','logcat-level','logcat-tags','logcat-keyword','logcat-regex','logcat-follow-pid','logcat-export-format']) elements.set(id, new FakeElement());
elements.get('logcat-level').value = 'I';
elements.get('logcat-format').value = 'threadtime';
elements.get('logcat-export-format').value = 'txt';
globalThis.document = {
  getElementById: id => elements.get(id) ?? null,
  querySelectorAll: selector => selector === '[data-logcat-buffer]' ? bufferBoxes : [],
  createElement: tag => new FakeElement(tag),
  createDocumentFragment: () => new FakeFragment(),
};

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function fakeDriver() {
  const chunks = [];
  let stream;
  const encoder = new TextEncoder();
  const readable = new ReadableStream({start(controller) { stream = controller; }});
  const device = {
    args: null, killed: false, started: false,
    push(text) {
      // 首个分块前面补一段被切断的半行，模拟启动瞬间的残缺首行
      if (!device.started) { text = '半行残片\n' + text; device.started = true; }
      chunks.push(text); stream.enqueue(encoder.encode(text));
    },
    async kill() { device.killed = true; try { stream.close(); } catch {} },
    exited: Promise.resolve(0),
  };
  return {
    driver: {
      connected: true,
      adb: {subprocess: {noneProtocol: {spawn: async args => { device.args = args; return {output: readable, kill: () => device.kill(), exited: device.exited}; }}}},
      exec: async () => ({exitCode: 0, stdout: '', stderr: ''}),
    },
    device,
  };
}

function makeController(overrides = {}) {
  const saved = [];
  const controller = new GJLogcat.Controller({
    toast() {}, onError(error) { throw error; },
    getDriver: () => overrides.driver ?? null,
    getPreferences: () => ({logcatBuffers: 'main,system,crash', logcatLevel: 'I', logcatFormat: 'threadtime', logcatLimit: '20000', logcatAutoScroll: true, logcatEncoding: 'utf-8', ...overrides.preferences}),
    savePreferences() {},
    getFocusPid: async () => overrides.pid ?? null,
    saveFile: async (blob, name) => { saved.push({blob, name}); },
    getDeviceName: async () => '网页测试机',
  });
  return {controller, saved};
}

test('开始日志流使用 logcat -v threadtime -b main,system,crash，并批量渲染到表格', async () => {
  const {driver, device} = fakeDriver();
  const {controller} = makeController({driver});
  await controller.start();
  assert.deepEqual(device.args, ['logcat', '-v', 'threadtime', '-b', 'main,system,crash']);
  assert.equal(elements.get('logcat-state').textContent, '运行中');

  device.push([
    '12-14 10:11:12.100  100  100 V Verbose: 详细',
    '12-14 10:11:12.101  100  100 I ActivityManager: 正常一行',
    '12-14 10:11:12.102  100  100 E AndroidRuntime: FATAL EXCEPTION: main',
    '12-14 10:11:12.103  100  100 E AndroidRuntime: \tat com.example.Run(Run.java:1)',
  ].join('\n') + '\n');
  await wait(220);
  const rows = elements.get('logcat-rows');
  assert.equal(rows.childElementCount, 2, '默认级别 I 过滤掉 V 级日志，崩溃栈合成一行');
  assert.equal(rows.children[1].children[4].textContent, 'AndroidRuntime');
  assert.match(rows.children[1].title, /Run\.java:1/);
  assert.match(elements.get('logcat-summary').textContent, /共接收 4 行/);
  await controller.stop('测试结束');
  assert.equal(device.killed, true, '停止时 kill 掉设备端 logcat 子进程');
  assert.equal(elements.get('logcat-state').textContent, '测试结束');
});

test('暂停只停止渲染，继续后补显示；过滤在客户端生效且不清空历史', async () => {
  const {driver, device} = fakeDriver();
  const {controller} = makeController({driver});
  await controller.start();
  controller.togglePause();
  device.push('12-14 10:11:12.100  100  100 I Tag: 暂停期间的日志\n');
  await wait(200);
  assert.equal(elements.get('logcat-rows').childElementCount, 0, '暂停时不渲染');
  controller.togglePause();
  assert.equal(elements.get('logcat-rows').childElementCount, 1, '继续后补显示暂停期间的日志');

  device.push('12-14 10:11:12.101  200  200 E Other: 关键错误\n');
  await wait(200);
  elements.get('logcat-keyword').value = '关键';
  controller.applyFilters();
  assert.equal(elements.get('logcat-rows').childElementCount, 1);
  assert.equal(elements.get('logcat-rows').children[0].children[4].textContent, 'Other');

  elements.get('logcat-keyword').value = '';
  controller.applyFilters();
  assert.equal(elements.get('logcat-rows').childElementCount, 2, '清空关键字后历史日志仍在');
  await controller.stop('测试结束');
});

test('按前台应用 PID 过滤，拿不到 PID 时给出提示而不是空列表', async () => {
  const {driver, device} = fakeDriver();
  const {controller} = makeController({driver, pid: {pid: 200, package: 'com.example.app'}});
  await controller.start();
  device.push('12-14 10:11:12.100  100  100 I Tag: 其他进程\n12-14 10:11:12.101  200  200 I Tag: 前台进程\n');
  await wait(220);
  assert.equal(elements.get('logcat-rows').childElementCount, 2);
  await controller.togglePidFollow(true);
  assert.equal(elements.get('logcat-rows').childElementCount, 1);
  assert.match(elements.get('logcat-summary').textContent, /com\.example\.app/);
  await controller.stop('测试结束');

  const missing = makeController({driver: fakeDriver().driver, pid: null});
  await missing.controller.togglePidFollow(true);
  assert.equal(elements.get('logcat-follow-pid').checked, false);
});

test('导出内容与当前过滤结果一致，文件名含机型与时间', async () => {
  const {driver, device} = fakeDriver();
  const {controller, saved} = makeController({driver});
  await controller.start();
  device.push('12-14 10:11:12.100  100  100 I Tag: 第一行\n12-14 10:11:12.101  100  100 W Tag: 第二行\n');
  await wait(220);
  await controller.exportNow();
  assert.equal(saved.length, 1);
  assert.match(saved[0].name, /^网页测试机_logcat_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.txt$/);
  const text = await saved[0].blob.text();
  assert.equal(text, '12-14 10:11:12.100  100  100 I Tag: 第一行\n12-14 10:11:12.101  100  100 W Tag: 第二行');

  elements.get('logcat-export-format').value = 'csv';
  await controller.exportNow();
  const bytes = new Uint8Array(await saved[1].blob.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xEF, 0xBB, 0xBF], 'CSV 带 UTF-8 BOM');
  const csv = new TextDecoder().decode(bytes);
  assert.match(csv, /^时间,PID,TID,级别,Tag,消息\r\n/);
  assert.match(csv, /12-14 10:11:12\.101,100,100,W,Tag,第二行/);
  elements.get('logcat-export-format').value = 'txt';
  await controller.stop('测试结束');
});

test('清空设备日志调用 logcat -c 并同时清空界面', async () => {
  const calls = [];
  const {driver, device} = fakeDriver();
  driver.exec = async command => { calls.push(command); return {exitCode: 0, stdout: '', stderr: ''}; };
  const {controller} = makeController({driver});
  await controller.start();
  device.push('12-14 10:11:12.100  100  100 E Tag: 一条错误\n');
  await wait(220);
  assert.equal(elements.get('logcat-rows').childElementCount, 1);
  await controller.clearDevice();
  assert.deepEqual(calls, ['logcat -c']);
  assert.equal(elements.get('logcat-rows').childElementCount, 0);
  await controller.stop('测试结束');
});
