const g = __game, G = g.game, P = g.player;
const r = {};
const bySp = {};
for (const t of G.targets) { (bySp[t.sp.id] ||= { name: t.sp.name, range: t.sp.range, n: 0, list: [] }); bySp[t.sp.id].n++; bySp[t.sp.id].list.push(t); }
const start = P.start;
r.tree = G.tree.toArray().map((v) => +v.toFixed(1));
r.start = start.toArray().map((v) => +v.toFixed(1));
r.ship = g.voyage.at.toArray().map((v) => +v.toFixed(1));
r.padYaw = g.voyage.pad.yaw;
r.species = {};
for (const [id, s] of Object.entries(bySp)) {
  const l = s.list.map((t) => ({ d: Math.hypot(t.base.x - start.x, t.base.z - start.z), x: +t.base.x.toFixed(1), y: +t.base.y.toFixed(1), z: +t.base.z.toFixed(1), h: +t.h.toFixed(1), w: +t.w.toFixed(1), name: t.name })).sort((a, b) => a.d - b.d);
  r.species[id] = { name: s.name, range: s.range, n: s.n, nearest: l.slice(0, 4) };
}
r.mantas = g.mantas.list.slice(0, 6).map((m) => ({ vis: m.mesh.visible, p: m.mesh.position.toArray().map((v) => +v.toFixed(1)), size: +m.size.toFixed(1) }));
r.mantaCount = g.mantas.list.length;
r.heights = [];
for (const [x, z] of [[0, 0], [0, -10], [0, -20], [0, -40], [-10, -10], [10, -10], [0, 10], [7, 10.5], [-20, -20], [20, -20], [G.tree.x, G.tree.z]]) r.heights.push([x, z, +g.world.heightAt(x, z).toFixed(2)]);
r.sun = g.U.uSun.value.toArray().map((v) => +v.toFixed(2));
r.night = g.U.uNight.value;
r.camFov = g.camera.fov;
return r;
