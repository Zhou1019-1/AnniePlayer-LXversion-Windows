'use strict';
/* Lyrics V2 纯逻辑单测（CI 无 npm ci，只引内置模块与 CommonJS/ESM 纯函数文件）
 * 跑法：node scripts/lyrics-v2-test.js */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { pathToFileURL } = require('url');

const mainDir = path.join(__dirname, '..', 'annie', 'main');
const fadePath = path.join(__dirname, '..', 'annie', 'renderer', 'lyrics-v2', 'engine', 'fade-logic.js');

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.error('  FAIL', name); }
}
function eq(a, b, name) {
  ok(a === b, name + ' (got=' + JSON.stringify(a) + ', want=' + JSON.stringify(b) + ')');
}

(async () => {
  console.log('size constants:');
  const size = require(path.join(mainDir, 'lyrics-v2-size.cjs'));
  eq(size.INITIAL_FONT_SIZE, 36, '初始字号 36');
  eq(size.INITIAL_WINDOW_WIDTH, 900, '初始宽 900');
  eq(size.INITIAL_WINDOW_HEIGHT, 150, '初始高 150');
  ok(!('classicWindowSize' in size) && !('WIDTH_BY_FONT_NUM' in size), 'AnyListen 公式死代码已移除');

  console.log('version constant (no build-time version.json needed):');
  eq(fs.existsSync(path.join(__dirname, '..', 'annie', 'renderer', 'lyrics-v2', 'version.json')), false, '仓库内不携带构建期 version.json');
  const createLyricsV2 = require(path.join(mainDir, 'lyrics-v2.js'));
  // 仅实例化模块状态对象（不调用 register()，不触 Electron 窗口/IPC）
  const fakeApp = { getPath: () => os.tmpdir() };
  const inst = createLyricsV2({ app: fakeApp, BrowserWindow: null, ipcMain: null, screen: null });
  eq(inst.version, '0.1.31', '实例版本号为源码常量 0.1.31（非 0.0.0）');

  console.log('instrumental detect:');
  const { detectInstrumental } = require(path.join(mainDir, 'lyrics-v2-detect.cjs'));
  eq(detectInstrumental({ lrc: '' }), false, '空歌词不判纯音乐');
  eq(detectInstrumental({ lrc: '[00:00.00]作词：某某\n[00:01.00]作曲：某某' }), true, '纯制作信息行判纯音乐');
  eq(detectInstrumental({ lrc: '[00:00.00]啊\n[00:01.00]嗯' }), true, '极短哼唱文本判纯音乐');
  eq(detectInstrumental({ lrc: '[00:00.00]在流光里听见你\n[00:04.00]夜风把旋律轻轻唱\n[00:08.00]每一句都有你的名字\n[00:12.00]走过四季依然清晰' }), false, '正常歌词不误判纯音乐');

  console.log('display recovery:');
  const { recoverBounds } = require(path.join(mainDir, 'lyrics-v2-display.cjs'));
  const d1 = { id: '1', workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  const d2 = { id: '2', workArea: { x: 1920, y: 0, width: 1920, height: 1080 } };
  const rec1 = { id: '1', workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  const stay = recoverBounds({ displays: [d1, d2], bounds: { x: 500, y: 800, width: 600, height: 120 }, record: rec1, primaryId: '1' });
  ok(stay && stay.changed === false && stay.bounds.x === 500, '记录屏仍在且位置可见时不搬移');
  const farAway = recoverBounds({ displays: [d1, d2], bounds: { x: -900, y: -800, width: 600, height: 120 }, record: rec1, primaryId: '1' });
  ok(farAway && farAway.relocated === true && farAway.bounds.x >= 0 && farAway.bounds.y >= 0, '可见面积不足时拉回目标屏工作区');
  eq(recoverBounds({ displays: [], bounds: { x: 0, y: 0, width: 100, height: 50 } }), null, '无显示器返回 null');

  console.log('presets bridge:');
  const presets = require(path.join(mainDir, 'lyrics-v2-presets.cjs'));
  eq(presets.COLOR_PRESETS.length, 39, '预设共 39 套');
  ok(presets.DEFAULT_V2_SETTINGS && Number.isFinite(presets.DEFAULT_V2_SETTINGS.hoverOpacity) && Number.isFinite(presets.DEFAULT_V2_SETTINGS.pauseOpacity), '默认设置含悬停/暂停透明度');
  const applied = presets.applyPreset(presets.DEFAULT_V2_SETTINGS, presets.COLOR_PRESETS[0].id);
  ok(applied && typeof applied === 'object' && applied.sungStart !== undefined, 'applyPreset 返回带高亮色的设置对象');

  console.log('fade rules (ESM dynamic import):');
  const fade = await import(pathToFileURL(fadePath).href);
  eq(fade.resolveFadeState({ controlsVisible: true, pointerInside: true, playing: true }).opacity, 1, '控制面板显示时正常亮度');
  eq(fade.resolveFadeState({ pointerInside: true, playing: true }).opacity, 0.08, '悬停时默认 8%');
  eq(fade.resolveFadeState({ pointerInside: false, playing: false }).opacity, 0.2, '暂停窗外默认 20%');
  eq(fade.resolveFadeState({ pointerInside: true, playing: false, hoverOpacity: 0.4, pauseOpacity: 0.1 }).opacity, 0.1, '暂停且悬停取更透明值 0.1');
  eq(fade.resolveFadeState({ pointerInside: false, playing: true }).opacity, 1, '正常播放窗外恢复 1');
  eq(fade.normalizeFadeOpacity(5, 0.08), 1, '越界 >1 夹取到 1');
  eq(fade.normalizeFadeOpacity('bad', 0.08), 0.08, '非法值回退默认 0.08');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
