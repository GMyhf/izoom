import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBlurGuard } from '../src/blur-guard.ts';

/** 依次喂入每帧耗时，返回在第几帧放弃；一直没放弃返回 null */
function run(times: number[]): number | null {
  const guard = createBlurGuard();
  const at = times.findIndex((ms) => guard.push(ms));
  return at < 0 ? null : at + 1;
}
const repeat = (ms: number, count: number) => Array<number>(count).fill(ms);

test('有显卡的电脑：第一帧慢、偶尔卡一下都不关', () => {
  assert.equal(run([1500, ...repeat(8, 600)]), null);
  assert.equal(run([800, ...repeat(12, 50), 400, ...repeat(12, 50), 300, ...repeat(12, 500)]), null);
});

test('每帧占住页面半秒的电脑：第三帧就关', () => {
  assert.equal(run([1600, ...repeat(500, 50)]), 3);
});

test('勉强能动但一直很吃力的：观察十几帧后关；中途变慢也会关', () => {
  assert.equal(run([900, ...repeat(70, 50)]), 12);
  const at = run([900, ...repeat(10, 200), ...repeat(90, 60)]);
  assert.ok(at && at > 201 && at < 225, String(at));
});
