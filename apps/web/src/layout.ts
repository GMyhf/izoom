/** 在 width×height 里放 count 个 16:9 画面，返回能让单个画面最大的列数 */
export function bestColumns(count: number, width: number, height: number, gap = 8): number {
  let best = 1;
  let bestWidth = 0;
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const cellWidth = (width - gap * (columns - 1)) / columns;
    const cellHeight = (height - gap * (rows - 1)) / rows;
    const tileWidth = Math.min(cellWidth, (cellHeight * 16) / 9);
    if (tileWidth > bestWidth + 0.5) {
      best = columns;
      bestWidth = tileWidth;
    }
  }
  return best;
}
