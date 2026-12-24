// Local smoke grid. Only built on ignition, never per frame. R holds the
// distance travelled around cover, G holds sunlight reaching the cell.
const N = 33, H = 16, ROW = N * N, COUNT = ROW * N;
const CELL = .32;
export const GRID = N;
export const EXTENT = CELL * N;
const steps = [-1, 1, -N, N, -ROW, ROW];
const solid = new Uint8Array(COUNT);
const queue = new Uint16Array(COUNT);
const distance = new Uint8Array(COUNT);

export function smokeField(center, obstacles, sun, data) {
  solid.fill(0);
  distance.fill(255);
  data.fill(255);
  const ox = center.x - H*CELL, oy = center.y - H*CELL, oz = center.z - H*CELL;
  const low = n => Math.max(0, Math.floor(n / CELL));
  const high = n => Math.min(N-1, Math.ceil(n / CELL));
  for (const {p, h, q} of obstacles) {
    const [a,b,c,w] = q;
    const xx = 1-2*(b*b+c*c), xy = 2*(a*b-c*w), xz = 2*(a*c+b*w);
    const yx = 2*(a*b+c*w), yy = 1-2*(a*a+c*c), yz = 2*(b*c-a*w);
    const zx = 2*(a*c-b*w), zy = 2*(b*c+a*w), zz = 1-2*(a*a+b*b);
    const u = h[0]+.05, v = h[1]+.05, t = h[2]+.05;
    const rx = Math.abs(xx)*u + Math.abs(xy)*v + Math.abs(xz)*t;
    const ry = Math.abs(yx)*u + Math.abs(yy)*v + Math.abs(yz)*t;
    const rz = Math.abs(zx)*u + Math.abs(zy)*v + Math.abs(zz)*t;
    const x0 = p[0]-ox, y0 = p[1]-oy, z0 = p[2]-oz;
    const xmin = low(x0-rx), xmax = high(x0+rx);
    const ymin = low(y0-ry), ymax = high(y0+ry);
    const zmin = low(z0-rz), zmax = high(z0+rz);
    if (xmin>xmax || ymin>ymax || zmin>zmax) continue;
    for (let z=zmin;z<=zmax;z++) for (let y=ymin;y<=ymax;y++) {
      const dy = y*CELL-y0, dz = z*CELL-z0;
      for (let x=xmin;x<=xmax;x++) {
        const dx = x*CELL-x0;
        if (Math.abs(xx*dx+yx*dy+zx*dz)<=u && Math.abs(xy*dx+yy*dy+zy*dz)<=v &&
            Math.abs(xz*dx+yz*dy+zz*dz)<=t) solid[x+y*N+z*ROW] = 1;
      }
    }
  }
  // Find air nearest the canister, including when the shell rests against a wall.
  let head = 0, tail = 0, nearest = Infinity;
  for (let z=-1;z<=1;z++) for (let y=-1;y<=2;y++) for (let x=-1;x<=1;x++) {
    const i = H+x+(H-4+y)*N+(H+z)*ROW;
    const d = x*x+y*y+z*z;
    if (!solid[i] && d<nearest) { nearest=d; queue[0]=i; tail=1; }
  }
  if (!tail) return;
  distance[queue[0]]=0;
  while (head<tail) {
    const i = queue[head++];
    const x = i%N, y = Math.floor(i/N)%N, z = Math.floor(i/ROW);
    if (!x || !y || !z || x===N-1 || y===N-1 || z===N-1 || distance[i]>28) continue;
    const dx=x-H, dy=y-H+4, dz=z-H;
    // Penalize detours without giving unobstructed clouds a diamond silhouette.
    const detour = Math.max(0, distance[i]-Math.abs(dx)-Math.abs(dy)-Math.abs(dz));
    const travel = (Math.sqrt(dx*dx+dy*dy+dz*dz)+detour*.8)*CELL;
    data[2*i] = Math.min(255, Math.round(travel*32));
    // The map sun points predominantly along +Z.
    if (travel > 5.9) continue;
    for (let k=1;z+k<N;k++) {
      const sx=x+Math.round(k*sun.x/sun.z), sy=y+Math.round(k*sun.y/sun.z);
      if (sx>=N || sy>=N || sx<0 || sy<0) break;
      if (solid[sx+sy*N+(z+k)*ROW]) {
        data[2*i+1]=Math.min(210, k*10);
        break;
      }
    }
    for (const step of steps) {
      const j=i+step;
      if (solid[j] || distance[j]!==255) continue;
      distance[j]=distance[i]+1;
      queue[tail++]=j;
    }
  }
}
