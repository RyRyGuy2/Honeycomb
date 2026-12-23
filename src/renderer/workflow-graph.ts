export const CARD_WIDTH = 220;
export const CARD_HEIGHT = 110;
const GAP = 100;
const ROW_GAP = 80;

function dimensions(count: number) {
  const columns = Math.max(1, count <= 4 ? count : Math.min(5, Math.ceil(Math.sqrt(count))));
  const rows = Math.max(1, Math.ceil(count / columns));
  return { columns, width: Math.min(count || 1, columns) * (CARD_WIDTH + GAP) - GAP,
    height: rows * (CARD_HEIGHT + ROW_GAP) - ROW_GAP };
}

function position(index: number, columns: number) {
  return { x: (index % columns) * (CARD_WIDTH + GAP), y: Math.floor(index / columns) * (CARD_HEIGHT + ROW_GAP) };
}

/** Keep existing positions and place newly observed agents in unoccupied slots. */
export function placeGraphNodes(ids: readonly string[], previous: ReadonlyMap<string, { x: number; y: number }>) {
  const allowed = new Set(ids);
  const result = new Map([...previous].filter(([id]) => allowed.has(id)));
  const { columns } = dimensions(ids.length);
  ids.forEach((id, index) => {
    if (result.has(id)) return;
    let slot = index;
    let point = position(slot, columns);
    while ([...result.values()].some((other) => point.x < other.x + CARD_WIDTH && point.x + CARD_WIDTH > other.x &&
        point.y < other.y + CARD_HEIGHT && point.y + CARD_HEIGHT > other.y)) point = position(++slot, columns);
    result.set(id, point);
  });
  return result;
}

export interface GraphPoint { x: number; y: number }

/** The rectangle around every placed card. */
export function graphBounds(points: readonly GraphPoint[]) {
  if (!points.length) return { x: 0, y: 0, width: CARD_WIDTH, height: CARD_HEIGHT };
  const left = Math.min(...points.map((point) => point.x));
  const top = Math.min(...points.map((point) => point.y));
  return {
    x: left, y: top,
    width: Math.max(...points.map((point) => point.x + CARD_WIDTH)) - left,
    height: Math.max(...points.map((point) => point.y + CARD_HEIGHT)) - top,
  };
}

/** The curve between two cards: side to side in one row, otherwise bottom to top. */
export function graphEdgePath(source: GraphPoint, target: GraphPoint) {
  const middle = CARD_HEIGHT / 2;
  const center = CARD_WIDTH / 2;
  if (Math.abs(source.y - target.y) < middle) {
    const forward = target.x >= source.x;
    const start = source.x + (forward ? CARD_WIDTH : 0);
    const end = target.x + (forward ? 0 : CARD_WIDTH);
    const bend = forward ? 40 : -40;
    return `M ${start} ${source.y + middle} C ${start + bend} ${source.y + middle}, ${end - bend} ${target.y + middle}, ${end} ${target.y + middle}`;
  }
  const forward = target.y > source.y;
  const startY = source.y + (forward ? CARD_HEIGHT : 0);
  const endY = target.y + (forward ? 0 : CARD_HEIGHT);
  const bend = forward ? 40 : -40;
  return `M ${source.x + center} ${startY} C ${source.x + center} ${startY + bend}, ${target.x + center} ${endY - bend}, ${target.x + center} ${endY}`;
}
