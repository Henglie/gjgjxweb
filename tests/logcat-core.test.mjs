import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LEVELS, BUFFERS, parseLine, logcatArgs, normalizeFilter, matchEntry,
  buildExport, exportText, exportCsv, LineAssembler, LogStore, LogFeed, cleanBuffers,
} from '../js/logcat-core.js';

const THREADTIME_LINE = '12-14 10:11:12.123  1234  1250 I ActivityManager: Start proc com.example.app';
const CRASH_BLOCK = [
  '12-14 10:11:12.100  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main',
  '12-14 10:11:12.101  4321  4321 E AndroidRuntime: Process: com.example.app, PID: 4321',
  '12-14 10:11:12.102  4321  4321 E AndroidRuntime: java.lang.NullPointerException: boom',
  '12-14 10:11:12.103  4321  4321 E AndroidRuntime: \tat com.example.app.Main.run(Main.java:42)',
  '12-14 10:11:12.104  4321  4321 E AndroidRuntime: \tat android.os.Handler.handleCallback(Handler.java:958)',
];

test('threadtime 解析出时间、PID、TID、级别、Tag 与消息六列', () => {
  const entry = parseLine(THREADTIME_LINE, {format: 'threadtime'});
  assert.equal(entry.time, '12-14 10:11:12.123');
  assert.equal(entry.pid, 1234);
  assert.equal(entry.tid, 1250);
  assert.equal(entry.level, 'I');
  assert.equal(entry.tag, 'ActivityManager');
  assert.equal(entry.message, 'Start proc com.example.app');
  assert.equal(entry.raw, THREADTIME_LINE);
});

test('threadtime 带年份、没有消息、Tag 内出现冒号时仍然按原列解析', () => {
  const withYear = parseLine('2026-12-14 08:00:00.001  12  34 W WifiService: no network');
  assert.equal(withYear.time, '2026-12-14 08:00:00.001');
  assert.equal(withYear.level, 'W');
  assert.equal(withYear.tag, 'WifiService');
  const emptyMessage = parseLine('12-14 10:11:12.123  1234  1250 F AndroidRuntime:');
  assert.equal(emptyMessage.level, 'F');
  assert.equal(emptyMessage.message, '');
  const colonMessage = parseLine('12-14 10:11:12.123  1234  1250 E MyTag: key: value: again');
  assert.equal(colonMessage.tag, 'MyTag');
  assert.equal(colonMessage.message, 'key: value: again');
});

test('time 与 brief 格式容错，解析失败的行保留原文', () => {
  const time = parseLine('12-14 10:11:12.123 I/ActivityManager( 1234): Start proc', {format: 'time'});
  assert.equal(time.time, '12-14 10:11:12.123');
  assert.equal(time.pid, 1234);
  assert.equal(time.level, 'I');
  assert.equal(time.tag, 'ActivityManager');
  assert.equal(time.message, 'Start proc');
  assert.equal(time.tid, null);

  const brief = parseLine('D/OpenGLRenderer( 5678): Davey! duration=800ms', {format: 'brief'});
  assert.equal(brief.time, '');
  assert.equal(brief.pid, 5678);
  assert.equal(brief.level, 'D');
  assert.equal(brief.tag, 'OpenGLRenderer');
  assert.equal(brief.message, 'Davey! duration=800ms');

  const briefNoPid = parseLine('I/chatty: uid=10123(com.example) expire 4 lines', {format: 'brief'});
  assert.equal(briefNoPid.pid, null);
  assert.equal(briefNoPid.tag, 'chatty');

  const header = parseLine('--------- beginning of crash', {format: 'threadtime'});
  assert.equal(header.level, '');
  assert.equal(header.message, '--------- beginning of crash');
  assert.equal(header.tag, '');
});

test('分块解码保留残余半行，首块前的半行被丢弃', () => {
  const assembler = new LineAssembler({dropFirstPartial: false});
  const encoder = new TextEncoder();
  assert.deepEqual(assembler.push(encoder.encode('12-14 10:11:12.123  1  1 I Tag: hel')), []);
  assert.deepEqual(assembler.push(encoder.encode('lo\nnext line\r\nthird')), ['12-14 10:11:12.123  1  1 I Tag: hello', 'next line']);
  assert.equal(assembler.remainder, 'third');
  assert.deepEqual(assembler.push(' line\n'), ['third line']);
  assert.deepEqual(assembler.flush(), []);

  const dropping = new LineAssembler({dropFirstPartial: true});
  assert.deepEqual(dropping.push('half-cut-hea'), []);
  assert.deepEqual(dropping.push('der\n完整一行\n'), ['完整一行']);
});

test('崩溃多行栈归并为一条记录，导出内容与输入一致', () => {
  const feed = new LogFeed({limit: 100, format: 'threadtime'});
  feed.write(`${THREADTIME_LINE}\n${CRASH_BLOCK.join('\n')}\n`);
  assert.equal(feed.entries.length, 2, '普通日志一行一条，崩溃栈五行合成一条');
  assert.equal(feed.entries[0].tag, 'ActivityManager');
  const crash = feed.entries.at(-1);
  assert.equal(crash.tag, 'AndroidRuntime');
  assert.equal(crash.pid, 4321);
  assert.equal(crash.lines.length, CRASH_BLOCK.length);
  assert.match(crash.message, /FATAL EXCEPTION: main/);
  assert.match(crash.message, /Main\.java:42/);
  assert.equal(exportText(feed.entries), [THREADTIME_LINE, ...CRASH_BLOCK].join('\n'));
});

test('普通 Tag 的连续行不会互相吞并，未解析的续行挂到上一条', () => {
  const feed = new LogFeed({limit: 100});
  feed.write('12-14 10:11:12.123  1  1 I ActivityManager: a\n12-14 10:11:12.124  1  1 I ActivityManager: b\n\tat com.example.Call(Call.java:9)\n');
  assert.equal(feed.entries.length, 2);
  assert.equal(feed.entries[0].message, 'a');
  assert.equal(feed.entries[1].message, 'b\n\tat com.example.Call(Call.java:9)');
  assert.equal(feed.entries[1].lines.length, 2);
  assert.equal(feed.merged, 1);
});

test('环形缓冲超过上限时丢弃最旧的行', () => {
  const store = new LogStore({limit: 3});
  for (const level of LEVELS.slice(0, 6)) store.push({level, tag: level, message: level, lines: [level]});
  assert.equal(store.size, 3);
  assert.deepEqual(store.toArray().map(entry => entry.tag), ['W', 'E', 'F']);
  assert.equal(store.dropped, 3);
  store.clear();
  assert.equal(store.size, 0);
  assert.equal(store.dropped, 0);
});

test('级别、PID、Tag、关键字与正则过滤互不重启日志流', () => {
  const feed = new LogFeed({limit: 100});
  feed.write([
    '12-14 10:11:12.100  100  100 V Verbose: noisy',
    '12-14 10:11:12.101  100  100 D Debug: detail',
    '12-14 10:11:12.102  200  200 I ActivityManager: Start proc com.example.app',
    '12-14 10:11:12.103  300  300 W WifiService: network lost',
    '12-14 10:11:12.104  200  200 E AndroidRuntime: crash at com.example.app',
    '12-14 10:11:12.105  300  300 F libc: fatal signal',
  ].join('\n') + '\n');

  const byLevel = normalizeFilter({minLevel: 'W'});
  assert.deepEqual(feed.filtered(byLevel).map(entry => entry.level), ['W', 'E', 'F']);

  const byPid = normalizeFilter({pid: 200});
  assert.deepEqual(feed.filtered(byPid).map(entry => entry.pid), [200, 200]);
  assert.equal(feed.filtered(normalizeFilter({pid: '200'})).length, 2);

  const byTag = normalizeFilter({tags: 'wifi,androidruntime'});
  assert.deepEqual(feed.filtered(byTag).map(entry => entry.tag), ['WifiService', 'AndroidRuntime']);

  const byKeyword = normalizeFilter({keyword: 'COM.EXAMPLE'});
  assert.deepEqual(feed.filtered(byKeyword).map(entry => entry.pid), [200, 200]);

  const byRegex = normalizeFilter({keyword: '^(?:Wifi|libc)', regex: true});
  assert.deepEqual(feed.filtered(byRegex).map(entry => entry.tag), ['WifiService', 'libc']);

  const raw = parseLine('--------- beginning of main');
  assert.equal(matchEntry(raw, normalizeFilter({minLevel: 'F'})), true, '无法判定级别的行不按级别丢弃');
  assert.equal(matchEntry(raw, normalizeFilter({pid: 100})), false);

  assert.throws(() => normalizeFilter({keyword: '([', regex: true}), /Invalid regular expression/i);
});

test('导出文本与缓冲一致，CSV 按列转义', () => {
  const feed = new LogFeed({limit: 100});
  const input = [
    '12-14 10:11:12.100  100  100 I ActivityManager: hello, "world"',
    '12-14 10:11:12.101  100  100 I ActivityManager: second line',
  ];
  feed.write(input.join('\n') + '\n');
  const entries = feed.filtered(normalizeFilter({}));
  assert.equal(buildExport(entries, 'txt'), input.join('\n'));
  assert.equal(buildExport(entries, 'log'), input.join('\n'));

  const csv = exportCsv(entries);
  const rows = csv.split('\r\n');
  assert.equal(rows[0], '时间,PID,TID,级别,Tag,消息');
  assert.equal(rows[1], '12-14 10:11:12.100,100,100,I,ActivityManager,"hello, ""world"""');
  assert.equal(rows[2], '12-14 10:11:12.101,100,100,I,ActivityManager,second line');
  assert.throws(() => buildExport(entries, 'xml'), /未知的导出格式/);
});

test('启动参数与缓冲区清洗', () => {
  assert.deepEqual(logcatArgs({}), ['logcat', '-v', 'threadtime', '-b', 'main,system,crash']);
  assert.deepEqual(logcatArgs({buffers: 'main, crash,  bogus', format: 'brief'}), ['logcat', '-v', 'brief', '-b', 'main,crash']);
  assert.deepEqual(logcatArgs({buffers: 'bogus', format: 'verbose'}), ['logcat', '-v', 'threadtime', '-b', 'main,system,crash']);
  assert.deepEqual(cleanBuffers('kernel,events,kernel'), ['kernel', 'events']);
  assert.deepEqual(BUFFERS, ['main', 'system', 'crash', 'kernel', 'events']);
});
