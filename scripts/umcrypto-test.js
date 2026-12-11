'use strict';
/* um_crypto wasm 桥的自测：与 Android 端同一份夹具，逐字节比对。
 * 固件来源：samples/sample.mflac（真机拿到的 QQ mflac）+ 接口给的 ekey。 */

const fs = require('fs');
const path = require('path');
const umcrypto = require('../annie/main/streaming/umcrypto');

const FIXTURES = path.join(__dirname, '..', 'native', 'umcrypto', 'test');

let failed = 0;
function ok(name) { console.log('  PASS ' + name); }
function bad(name, detail) { failed++; console.log('  FAIL ' + name + (detail ? ' -> ' + detail : '')); }

(async () => {
  const enc = fs.readFileSync(path.join(FIXTURES, 'qmc_head_enc.bin'));
  const dec = fs.readFileSync(path.join(FIXTURES, 'qmc_head_dec.bin'));
  const ekey = fs.readFileSync(path.join(FIXTURES, 'qmc_head.ekey'), 'utf8').trim();

  console.log('[umcrypto] wasm = ' + umcrypto.DEFAULT_WASM);
  await umcrypto.load();

  const kinds = umcrypto.supportedKinds();
  if (kinds.length && kinds.indexOf(1) >= 0) ok('wasm 报告支持的 kind: ' + kinds.join(','));
  else bad('kinds', JSON.stringify(kinds));

  const crypto = await umcrypto.open({ kind: 1 }, ekey);
  const whole = Buffer.from(enc);
  crypto.decrypt(whole, 0);
  if (whole.equals(dec)) ok('前 64 KiB 整段解密与参考明文一致'); else bad('整段解密不一致');

  const offset = 16384;
  const slice = Buffer.from(enc.slice(offset, offset + 4096));
  crypto.decrypt(slice, offset);
  if (slice.equals(dec.slice(offset, offset + 4096))) ok('按明文偏移解密（seek）一致'); else bad('偏移解密不一致');

  const again = Buffer.from(enc.slice(0, 256));
  crypto.decrypt(again, 0);
  if (again.equals(dec.slice(0, 256))) ok('句柄可重入（连续两次解密一致）'); else bad('句柄重入不一致');
  crypto.close();

  if (umcrypto.plainExtension(dec.slice(0, 16)) === 'flac') ok('明文魔数识别为 flac');
  else bad('魔数识别');

  const tail = Buffer.from(enc.slice(enc.length - Math.min(1024, enc.length)));
  const probed = await umcrypto.probeTail(tail);
  if (!probed) ok('无页脚时 probeTail 返回空（key 必须由接口给）');
  else bad('probeTail 结果异常', JSON.stringify(probed));

  const byHead = await umcrypto.probe({ head: enc.slice(0, 16), tail, total: 0 });
  if (byHead && byHead.kind === 1 && byHead.footerLen === 0) ok('带头探测认出 qmc（kind=1，无页脚）');
  else bad('带头探测', JSON.stringify(byHead));

  const fmt = umcrypto.formatOf('http://x/y.mflac?vkey=1');
  if (fmt && fmt.id === 'qmc2' && fmt.kind === 1) ok('后缀 → 格式表命中 mflac');
  else bad('格式表', JSON.stringify(fmt));
  if (!umcrypto.formatOf('http://x/y.flac')) ok('明文后缀不命中格式表');
  else bad('明文后缀误判');

  const parsed = umcrypto.parseMediaUrl('http://x/y.mflac?vkey=1#ekey=ABC%2B');
  if (parsed.url === 'http://x/y.mflac?vkey=1' && parsed.ekey === 'ABC+') ok('#ekey fragment 被拆出且不进播放地址');
  else bad('fragment 解析', JSON.stringify(parsed));

  const plainOnly = umcrypto.parseMediaUrl('http://x/y.flac?t=1');
  if (plainOnly.url === 'http://x/y.flac?t=1' && !plainOnly.ekey) ok('无 fragment 的地址原样返回');
  else bad('无 fragment 解析', JSON.stringify(plainOnly));

  const noKey = umcrypto.describeFailure('no-key', 'qmc2');
  if (noKey.includes('没有携带 ekey') && noKey.includes('#ekey=') && noKey.includes('qmc2')) ok('缺 ekey 的文案点明插件该做什么');
  else bad('缺 ekey 文案', noKey);

  const noComp = umcrypto.describeFailure('component', 'qmc2');
  if (noComp.includes('缺少解密组件') && noComp.includes('umcrypto.wasm')) ok('缺组件时指向安装包');
  else bad('缺组件文案', noComp);

  const decrypt = umcrypto.describeFailure('decrypt', 'qmc2', 'EKey is too short');
  if (decrypt === '加密音频解密失败（qmc2）：EKey is too short') ok('底层原因原样带出');
  else bad('解密失败文案', decrypt);

  console.log(failed === 0 ? '\n[umcrypto] ALL PASS' : '\n[umcrypto] ' + failed + ' FAILED');
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
  console.error('[umcrypto] ERROR ' + (e && e.message));
  process.exit(1);
});
