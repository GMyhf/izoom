import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLoadGuard, isWeakHardware, shouldSave } from '../src/load-guard.ts';

const ok = { cpuLimited: false, lagMs: 20 };
const cpu = { cpuLimited: true, lagMs: 20 };
const lag = { cpuLimited: false, lagMs: 900 };
const run = (samples: { cpuLimited: boolean; lagMs: number }[]) => {
  const guard = createLoadGuard();
  const at = samples.findIndex((s) => guard.push(s));
  return at < 0 ? null : at + 1;
};

test('偶尔卡一下、刚入会时的短暂吃力都不触发', () => {
  assert.equal(run([lag, cpu, lag, ok, ok, ok, lag, ok, ok, cpu, cpu, ok, ok]), null);
});

test('持续吃力约 12 秒后触发，编码受限和页面卡顿都算', () => {
  assert.equal(run([cpu, cpu, cpu, cpu]), 4);
  assert.equal(run([ok, ok, lag, cpu, ok, lag, cpu]), 7);
});

test('低配判断只看电脑，不看手机', () => {
  const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
  assert.equal(isWeakHardware({ hardwareConcurrency: 4, userAgent: windows }), true);
  assert.equal(isWeakHardware({ hardwareConcurrency: 8, userAgent: windows }), false);
  assert.equal(isWeakHardware({ hardwareConcurrency: 4, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0)' }), false);
  assert.equal(isWeakHardware({ userAgent: windows }), false);
});

test('手动设置优先于自动判断', () => {
  assert.deepEqual([shouldSave('off', true, true), shouldSave('on', false, false), shouldSave('auto', false, false), shouldSave('auto', true, false), shouldSave('auto', false, true)], [false, true, false, true, true]);
});
