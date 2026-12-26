/** Everything that talks to the real API. */
export async function api(method, path, { token, body, headers } = {}) {
  let res;
  try {
    res = await fetch(path, { method, headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/json' }), ...headers }, body: body && JSON.stringify(body) });
  } catch { throw new Error('The server can’t be reached. Check that it is running, then try again.'); }
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
}
export async function must(...args) {
  const r = await api(...args);
  if (!r.ok) throw new Error(r.body.error?.message ?? `The server answered ${r.status}.`);
  return r.body;
}
export async function newActors(o) {
  const near = { lat: 12.85 + Math.random() * 0.25, lng: 77.45 + Math.random() * 0.3 };
  const r = await api('POST', '/api/eval/actors', { body: { near, rider_capacity: 2, ...o } });
  if (r.status === 404) throw new Error('The demo is switched off on this server. Start it with EVAL_HOOKS_ENABLED=true.');
  if (!r.ok) throw new Error(r.body.error?.message ?? 'The demo could not start.');
  return { ...r.body, near };
}
export const placeOrder = (who, drop, key = crypto.randomUUID()) => api('POST', '/api/orders', {
  token: who.customers[0].token, headers: { 'Idempotency-Key': key }, body: { restaurant_id: who.restaurants[0].id, items: [{ name: 'Masala Dosa', qty: 2 }], drop },
});
export const toGeo = (near, p) => ({ lat: near.lat - p.y / 111195, lng: near.lng + p.x / (111195 * Math.cos((near.lat * Math.PI) / 180)) });
/** The point a fraction of the way along the streets from a to b: across first, then up or down. */
export function along(a, b, t) {
  const across = Math.abs(b.x - a.x), total = across + Math.abs(b.y - a.y), d = t * total;
  return d <= across ? { x: a.x + Math.sign(b.x - a.x) * d, y: a.y } : { x: b.x, y: a.y + Math.sign(b.y - a.y) * (d - across) };
}

let lab; // its own little world, so the boss fights never touch the order being delivered
const getLab = () => (lab ??= newActors({ riders: 2, restaurants: 1, customers: 1 }).catch((e) => { lab = undefined; throw e; }));
async function labOrder(paid) {
  const w = await getLab(), r = await placeOrder(w);
  if (!r.ok) throw new Error(r.body.error?.message);
  if (paid) await must('POST', `/api/eval/orders/${r.body.id}/pay`, { body: {} });
  return { w, o: r.body };
}
const refused = (r, code) => ({ held: r.status === code, stamp: String(r.status), text: r.ok ? 'The server let it through.' : `The server answered ${r.status}: ${(r.body.error?.message ?? 'refused').replace(/[^.!?]$/, '$&.')}` });
export const ATTACKS = {
  async twins() {
    const w = await getLab(), key = crypto.randomUUID();
    const all = await Promise.all(Array.from({ length: 20 }, () => placeOrder(w, undefined, key)));
    const n = new Set(all.map((r) => r.body.id)).size;
    return { held: n === 1, stamp: `${n} ORDER${n === 1 ? '' : 'S'}`, text: `${all.length} copies went in, ${n} order came out. ${all.filter((r) => r.status === 201).length} created it, the rest got the same one back.` };
  },
  async forger() {
    const { o } = await labOrder(false);
    return refused(await api('POST', '/api/payments/webhook', { headers: { 'X-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'ab'.repeat(32)}` }, body: { id: 'evt_fake', type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } } }), 401);
  },
  async echo() {
    const { o } = await labOrder(false), body = { event_id: `evt_${crypto.randomUUID()}` };
    await must('POST', `/api/eval/orders/${o.id}/pay`, { body });
    const again = await must('POST', `/api/eval/orders/${o.id}/pay`, { body });
    return { held: !!again.duplicate, stamp: again.duplicate ? 'SEEN IT' : 'PAID 2X', text: again.duplicate ? `Spotted as a duplicate. The order is still ${again.order_status.toLowerCase()} and paid once.` : 'The payment was processed twice.' };
  },
  async skipper() {
    const { w, o } = await labOrder(true);
    return refused(await api('POST', `/api/orders/${o.id}/status`, { token: w.restaurants[0].token, body: { status: 'DELIVERED' } }), 409);
  },
  async snoop() {
    const { w, o } = await labOrder(false);
    return refused(await api('GET', `/api/orders/${o.id}`, { token: w.riders[0].token }), 403);
  },
};
