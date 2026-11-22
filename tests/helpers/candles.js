// Deterministic synthetic Hyperliquid candle rows (random walk) for technical / GLM tests.
export function walkRows(n, { start = 60000, t0 = Date.UTC(2026, 9, 1), iv = 4 * 3600e3, seed = 7, drift = 0, interval = '4h' } = {}) {
  let x = seed, p = start;
  const rnd = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  const rows = [];
  for (let i = 0; i < n; i++) {
    const o = p; const c = Math.max(1, o * (1 + (rnd() - 0.5) * 0.03 + drift));
    const h = Math.max(o, c) * (1 + rnd() * 0.01), l = Math.min(o, c) * (1 - rnd() * 0.01);
    rows.push({ t: t0 + i * iv, T: t0 + (i + 1) * iv - 1, s: 'BTC', i: interval, o: String(o), c: String(c), h: String(h), l: String(l), v: String(100 + i), n: 10 });
    p = c;
  }
  return rows;
}
