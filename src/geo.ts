export type Point = { lat: number; lng: number };

export function distanceM(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const ROAD_FACTOR = 1.3; // streets are longer than straight lines
const SPEED_MPS = 25 / 3.6; // average city two-wheeler speed
const PICKUP_SEC = 60;
const HANDOVER_SEC = 60;
const ASSIGN_SEC = 60; // allowance for finding a rider
const APPROACH_SEC = 240; // allowance for an unknown rider reaching the restaurant

export const travelSec = (meters: number) => (meters * ROAD_FACTOR) / SPEED_MPS;

/** One order on a rider's route. picked = food is already on the bike. */
export type Leg = { orderId: string; pickup: Point; drop: Point; picked: boolean };
export type Stop = { orderId: string; kind: 'pickup' | 'drop'; at: Point; arriveInSec: number };

/** Shortest stop sequence with every pickup before its own drop. Exact up to 3 orders, greedy beyond. */
export function planRoute(from: Point, legs: Leg[]): Stop[] {
  const greedy = legs.length > 3;
  let best: Stop[] = [];
  let bestSec = Infinity;
  const todo = legs.flatMap((l) => [
    ...(l.picked ? [] : [{ orderId: l.orderId, kind: 'pickup' as const, at: l.pickup }]),
    { orderId: l.orderId, kind: 'drop' as const, at: l.drop },
  ]);
  const walk = (pos: Point, left: typeof todo, sec: number, path: Stop[]) => {
    if (sec >= bestSec) return;
    if (!left.length) {
      best = path;
      bestSec = sec;
      return;
    }
    let next = left.filter((s) => s.kind === 'pickup' || !left.some((o) => o.orderId === s.orderId && o.kind === 'pickup'));
    if (greedy) next = [next.reduce((a, b) => (distanceM(pos, b.at) < distanceM(pos, a.at) ? b : a))];
    for (const s of next) {
      const arrive = sec + travelSec(distanceM(pos, s.at));
      walk(s.at, left.filter((o) => o !== s), arrive + (s.kind === 'pickup' ? PICKUP_SEC : HANDOVER_SEC), [
        ...path,
        { ...s, arriveInSec: Math.round(arrive) },
      ]);
    }
  };
  walk(from, todo, 0, []);
  return best;
}

export type EtaInput = {
  id: string;
  status: string;
  pickup: Point;
  drop: Point;
  prepMinutes: number;
  acceptedAt: Date | null;
  riderId: string | null;
};

/** Seconds until the food is at the door, or null when there is nothing left to wait for. */
export function etaSeconds(o: EtaInput, rider: Point | null, otherLegs: Leg[] = [], now = Date.now()): number | null {
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return null;
  const lastLeg = travelSec(distanceM(o.pickup, o.drop)) + HANDOVER_SEC;
  if (o.status === 'PLACED') return Math.round(o.prepMinutes * 60 + ASSIGN_SEC + APPROACH_SEC + PICKUP_SEC + lastLeg);
  if (o.status === 'ACCEPTED') {
    const prepLeft = o.prepMinutes * 60 - (now - (o.acceptedAt?.getTime() ?? now)) / 1000;
    return Math.round(Math.max(60, prepLeft) + ASSIGN_SEC + APPROACH_SEC + PICKUP_SEC + lastLeg);
  }
  if (!o.riderId) return Math.round(ASSIGN_SEC + APPROACH_SEC + PICKUP_SEC + lastLeg);
  const picked = o.status === 'PICKED_UP';
  if (!rider) return Math.round((picked ? 0 : APPROACH_SEC + PICKUP_SEC) + lastLeg);
  const legs = [...otherLegs.filter((l) => l.orderId !== o.id), { orderId: o.id, pickup: o.pickup, drop: o.drop, picked }];
  const stop = planRoute(rider, legs).find((s) => s.orderId === o.id && s.kind === 'drop')!;
  return stop.arriveInSec + HANDOVER_SEC;
}
