// Local smoke grid. Only built on ignition, never per frame. R holds the
// distance travelled around cover, G sunlight, B sky access and A indirect sunlight.
const N = 33, H = 16, ROW = N * N, COUNT = ROW * N;
const CELL = .32;
export const GRID = N;
export const EXTENT = CELL * N;
const steps = [-1, 1, -N, N, -ROW, ROW];
const solid = new Uint8Array(COUNT);
const queue = new Uint16Array(COUNT);
const arrival = new Float32Array(COUNT);
const queued = new Uint8Array(COUNT);

// Upwind solution of |grad T| = 1 in cell units. Only air on the
// incoming side of a wave contributes, so a corner cannot be crossed
// diagonally through a solid texel.
function crossing(i) {
  let a=Math.min(arrival[i-1],arrival[i+1]);
  let b=Math.min(arrival[i-N],arrival[i+N]);
  let c=Math.min(arrival[i-ROW],arrival[i+ROW]);
  if (a>b) { const t=a; a=b; b=t; }
  if (b>c) { const t=b; b=c; c=t; }
  if (a>b) { const t=a; a=b; b=t; }
  if (a+1<=b) return a+1;
  const ab=a-b;
  const two=(a+b+Math.sqrt(2-ab*ab))*.5;
  if (two<=c) return two;
  return (a+b+c+Math.sqrt(Math.max(0,3-ab*ab-(b-c)**2-(c-a)**2)))/3;
}

// The solver slightly overestimates the cost of moving away from a point
// source. Tabulate its unobstructed solution once to preserve radial speed.
const correction = new Float32Array(COUNT);
const origin = 1+N+ROW;
arrival.fill(Infinity);
arrival[origin]=0;
for (let z=0;z<=H+1;z++) for (let y=0;y<=H+6;y++) for (let x=0;x<=H+1;x++) {
  if (!x && !y && !z) continue;
  const j=origin+x+y*N+z*ROW;
  arrival[j]=crossing(j);
  correction[j]=arrival[j]-Math.sqrt(x*x+y*y+z*z);
}

function propagate(source) {
  arrival.fill(Infinity);
  queued.fill(0);
  let head=0, tail=1;
  queue[0]=source;
  arrival[source]=0;
  while (head<tail) {
    const i=queue[(head++) % COUNT];
    queued[i]=0;
    const x=i%N, y=Math.floor(i/N)%N, z=Math.floor(i/ROW);
    if (!x || !y || !z || x===N-1 || y===N-1 || z===N-1) continue;
    if (i!==source) {
      const t=crossing(i);
      if (t>21 || t>=arrival[i]-.02) continue;
      arrival[i]=t;
    }
    for (let k=0;k<6;k++) {
      const j=i+steps[k];
      if (!solid[j] && !queued[j] && arrival[j]>arrival[i]+.02) {
        queue[(tail++) % COUNT]=j;
        queued[j]=1;
      }
    }
  }
}

// Project the static level onto the XY plane along the sun
// rays. Keeping the sunward intersection per texel includes distant walls
// without tracing from every voxel of every grenade.
export function sunVisibility(obstacles, sun, scale=8) {
  // The fixed port sun points toward positive Z. Only the slope is needed.
  const sx=sun.x/sun.z, sy=sun.y/sun.z;
  const planes=[];
  let left=Infinity, right=-Infinity, bottom=Infinity, top=-Infinity;
  for (const {p,h,q,m} of obstacles) {
    if (m==='ground') continue;
    const [a,b,c,w]=q;
    const axes = [
      [1-2*(b*b+c*c),2*(a*b+c*w),2*(a*c-b*w)],
      [2*(a*b-c*w),1-2*(a*a+c*c),2*(b*c+a*w)],
      [2*(a*c+b*w),2*(b*c-a*w),1-2*(a*a+b*b)],
    ];
    const u=(p[0]-sx*p[2])*scale, v=(p[1]-sy*p[2])*scale;
    let rx=0, ry=0;
    for (const [i,[x,y,z]] of axes.entries()) {
      rx+=Math.abs(x-sx*z)*h[i]*scale;
      ry+=Math.abs(y-sy*z)*h[i]*scale;
    }
    const x0=Math.floor(u-rx), x1=Math.ceil(u+rx), y0=Math.floor(v-ry), y1=Math.ceil(v+ry);
    left=Math.min(left,x0); right=Math.max(right,x1);
    bottom=Math.min(bottom,y0); top=Math.max(top,y1);
    planes.push({u,v,x0,x1,y0,y1,axes,p,h});
  }
  if (!planes.length) return () => 255;
  // Include the filter footprint even for the outermost blocker.
  left-=2; right+=2; top+=2; bottom-=2;
  const width=right-left+1;
  const depth=new Float32Array(width*(top-bottom+1)).fill(-Infinity);
  for (const {u,v,x0,x1,y0,y1,axes,p,h} of planes) {
    for (let y=y0;y<=y1;y++) for (let x=x0;x<=x1;x++) {
      let near=-Infinity, far=Infinity;
      for (let i=0;i<3;i++) {
        const axis=axes[i];
        const d=axis[0]*sx+axis[1]*sy+axis[2];
        const o=((u-x)*axis[0]+(v-y)*axis[1])/scale;
        if (Math.abs(d)<1e-6) {
          if (Math.abs(o)>h[i]) { far=-Infinity; break; }
          continue;
        }
        const extent=h[i]/Math.abs(d);
        near=Math.max(near,o/d-extent);
        far=Math.min(far,o/d+extent);
        if (near>far) break;
      }
      const index=x-left+(y-bottom)*width;
      if (near<=far) depth[index]=Math.max(depth[index],p[2]+far);
    }
  }
  // Filter visibility, not blocker depth. Project the smoke voxel's
  // footprint once when its field is built. Fractional weights keep the
  // penumbra anchored in the yard as the canister moves between cells.
  function visible(i,z) { return depth[i]>z ? 0 : 1; }
  function row(i,z,fx) {
    return visible(i-1,z)*(.5-fx)+visible(i,z)+visible(i+1,z)*(.5+fx);
  }
  const sample = (x,y,z,volume=false) => {
    const px=(x-sx*z)*scale, py=(y-sy*z)*scale;
    const u=Math.round(px), v=Math.round(py);
    if (u<left || u>right || v<bottom || v>top) return 255;
    const i=u-left+(v-bottom)*width;
    if (!volume || u===left || u===right || v===bottom || v===top) return 255*visible(i,z+.08);
    const fx=px-u, fy=py-v;
    z+=.08;
    return Math.round(63.75*(row(i-width,z,fx)*(.5-fy)+row(i,z,fx)+row(i+width,z,fx)*(.5+fy)));
  };
  sample.projection={depth,width,height:top-bottom+1,left,bottom,scale};
  return sample;
}

// Integrate diffuse sky down through successive horizontal layers. The
// stencil widens the penumbra with distance below an overhang and also
// shades smoke beside tall cover. Keep unreachable air in the lighting
// calculation, independently of the gas propagation limit.
const skylight = new Uint8Array(COUNT);
function diffuseSky() {
  for (let y=N-1;y>=0;y--) for (let z=0;z<N;z++) {
    const base=z*ROW+y*N;
    for (let x=0;x<N;x++) {
      const i=base+x;
      if (solid[i]) { skylight[i]=0; continue; }
      if (y===N-1) { skylight[i]=255; continue; }
      const j=i+N;
      const side=(x ? skylight[j-1] : 255)+(x<N-1 ? skylight[j+1] : 255)
                +(z ? skylight[j-ROW] : 255)+(z<N-1 ? skylight[j+ROW] : 255);
      // A small indirect component keeps deep recesses above code 1
      // (reserved for solids in the packed field).
      skylight[i]=Math.round(12+.953*(.5*skylight[j]+.125*side));
    }
  }
}

// Spread warm irradiance from lit surfaces and sunlit aerosol. A pair
// of exponential sweeps per axis approximates diffuse transport without
// a new sample in the draw loop. Solid and unreachable cells stop a sweep.
const warmth = new Uint8Array(COUNT);
function indirectSun(data) {
  for (let i=0;i<COUNT;i++) {
    if (!data[4*i+1]) { warmth[i]=0; continue; }
    warmth[i]=solid[i-N] || solid[i-1] || solid[i+1] || solid[i-ROW] ||
      solid[i+ROW] || solid[i+N] ? data[4*i+1] : Math.round(data[4*i+1]*90/255);
  }
  // propagate() leaves the outermost layer unreachable on every
  // axis. Its zero warmth separates rows and planes during each sweep.
  for (const stride of [1,N,ROW]) {
    for (let i=stride;i<COUNT;i++) {
      if (data[i*4]===255) continue;
      warmth[i]=(warmth[i]*3+warmth[i-stride]*5+4)>>3;
    }
    for (let i=COUNT-stride-1;i>=0;i--) {
      if (data[i*4]===255) continue;
      warmth[i]=(warmth[i]*3+warmth[i+stride]*5+4)>>3;
    }
  }
  for (let i=0;i<COUNT;i++) {
    const at=i*4;
    if (data[at+1]<255 && data[at+2]>1) {
      const indirect=Math.min(255,Math.max(0,warmth[i]-5)*2);
      data[at+3]=Math.round(indirect*(1-data[at+1]/255));
    }
  }
}

// Use the same oriented cover for diffusion and lamp visibility.
function rasterize(mask, obstacles, cell, ox, oy, oz, nx, ny, nz, tag=false) {
  let id=0;
  const low = n => Math.max(0, Math.floor(n / cell));
  const high = (n,size) => Math.min(size-1, Math.ceil(n / cell));
  for (const {p, h, q} of obstacles) {
    id++;
    const [a,b,c,w] = q;
    const xx = 1-2*(b*b+c*c), xy = 2*(a*b-c*w), xz = 2*(a*c+b*w);
    const yx = 2*(a*b+c*w), yy = 1-2*(a*a+c*c), yz = 2*(b*c-a*w);
    const zx = 2*(a*c-b*w), zy = 2*(b*c+a*w), zz = 1-2*(a*a+b*b);
    // Even a thin plate midway between sample points must block a
    // six-connected crossing. Do not dilate thick cover by a full cell.
    const u=Math.max(h[0]+.05,cell*.501);
    const v=Math.max(h[1]+.05,cell*.501);
    const t=Math.max(h[2]+.05,cell*.501);
    const rx = Math.abs(xx)*u + Math.abs(xy)*v + Math.abs(xz)*t;
    const ry = Math.abs(yx)*u + Math.abs(yy)*v + Math.abs(yz)*t;
    const rz = Math.abs(zx)*u + Math.abs(zy)*v + Math.abs(zz)*t;
    const x0 = p[0]-ox, y0 = p[1]-oy, z0 = p[2]-oz;
    const xmin = low(x0-rx), xmax = high(x0+rx,nx);
    const ymin = low(y0-ry), ymax = high(y0+ry,ny);
    const zmin = low(z0-rz), zmax = high(z0+rz,nz);
    if (xmin>xmax || ymin>ymax || zmin>zmax) continue;
    for (let z=zmin;z<=zmax;z++) for (let y=ymin;y<=ymax;y++) {
      const dy = y*cell-y0, dz = z*cell-z0;
      for (let x=xmin;x<=xmax;x++) {
        const dx = x*cell-x0;
        if (Math.abs(xx*dx+yx*dy+zx*dz)<=u && Math.abs(xy*dx+yy*dy+zy*dz)<=v &&
            Math.abs(xz*dx+yz*dy+zz*dz)<=t) mask[x+nx*(y+z*ny)] = tag ? id : 1;
      }
    }
  }
}

function clearPath(mask,nx,ny,x,y,z,dx,dy,dz,steps) {
  for (let k=1;k<steps;k++) {
    const f=k/steps;
    const a=Math.round(x+f*dx), b=Math.round(y+f*dy), c=Math.round(z+f*dz);
    if (mask[a+nx*(b+ny*c)]) return false;
  }
  return true;
}

// Scatter the colour of exposed faces into nearby air. Stop each ray at
// the next solid so opposite sides of thin cover stay independently lit.
function bounceLight({data,nx,ny,nz,cell,ox,oy,oz},mask,obstacles,{materials,sun,sunlight}) {
  const faces=[[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];
  for (const [dx,dy,dz] of faces) {
    const stride=dx+nx*(dy+ny*dz);
    const cosine=Math.max(0,-dx*sun.x-dy*sun.y-dz*sun.z);
    for (let z=0;z<nz;z++) for (let y=0;y<ny;y++) for (let x=0;x<nx;x++) {
      const i=x+nx*(y+ny*z);
      if (!mask[i] || mask[i+stride]) continue;
      const material=materials[obstacles[mask[i]-1].m];
      if (!material) continue;
      const reach=Math.min(8,dx ? (dx>0 ? nx-1-x : x) :
                             dy ? (dy>0 ? ny-1-y : y) : (dz>0 ? nz-1-z : z));
      if (!reach) continue;
      const direct=cosine && cosine*sunlight(ox+(x+dx)*cell,oy+(y+dy)*cell,oz+(z+dz)*cell)/255;
      const diffuse=1-.48*(material.metal || 0);
      const [r,g,b]=material.base;
      const tint=[r*(.17+.57*direct),g*(.135+.40*direct),b*(.115+.24*direct)];
      for (let k=1;k<=reach;k++) {
        const j=i+k*stride;
        if (mask[j]) break;
        const power=255*255*diffuse*((9-k)/8)**2;
        for (let c=0;c<3;c++) {
          const index=4*j+c;
          data[index]=Math.min(255,Math.round(Math.sqrt(data[index]**2+power*tint[c])));
        }
      }
    }
  }
}

// Baked once at level load. Half-metre cells span the yard, including
// the space above the roofs. RGB stores additive irradiance in linear
// light with a square-root encoding for dim falloff.
export function lampField(obstacles, lights, bounce) {
  const cell=.5, nx=112, ny=20, nz=112;
  const ox=-27.75, oy=.25, oz=-27.75;
  const mask=new Uint16Array(nx*ny*nz);
  const data=new Uint8Array(mask.length*4);
  rasterize(mask,obstacles,cell,ox,oy,oz,nx,ny,nz,!!bounce);
  // Share the level occupancy with the slice shader. Linear filtering
  // turns the solid-air boundary into a sub-cell contact weight.
  for (let i=0;i<mask.length;i++) if (mask[i]) data[4*i+3]=255;
  if (bounce) bounceLight({data,nx,ny,nz,cell,ox,oy,oz},mask,obstacles,bounce);
  // First angular moment of the unobstructed lamps. Diffuse bounce
  // contributes energy but has no preferred incoming direction.
  const moment=new Float32Array(mask.length*3);
  for (const {p,range,energy,color} of lights) {
    const cx=(p[0]-ox)/cell, cy=(p[1]-oy)/cell, cz=(p[2]-oz)/cell;
    const r=Math.min(7,range)/cell;
    const tint=color.map(c=>c<=.04045 ? c/12.92 : ((c+.055)/1.055)**2.4);
    for (let z=Math.max(0,Math.ceil(cz-r));z<=Math.min(nz-1,cz+r);z++)
      for (let y=Math.max(0,Math.ceil(cy-r));y<=Math.min(ny-1,cy+r);y++)
        for (let x=Math.max(0,Math.ceil(cx-r));x<=Math.min(nx-1,cx+r);x++) {
          const i=x+nx*(y+ny*z);
          if (mask[i]) continue;
          const dx=cx-x, dy=cy-y, dz=cz-z;
          const d2=dx*dx+dy*dy+dz*dz;
          if (d2>=r*r) continue;
          const steps=Math.ceil(Math.sqrt(d2)*1.5);
          if (!clearPath(mask,nx,ny,x,y,z,dx,dy,dz,steps)) continue;
          const light=energy*(1-d2/(r*r))**2/(1+d2*cell*cell);
          const w=.25*light*(tint[0]+tint[1]+tint[2])/Math.sqrt(Math.max(.01,d2));
          moment[3*i]+=dx*w;
          moment[3*i+1]+=dy*w;
          moment[3*i+2]+=dz*w;
          for (let channel=0;channel<3;channel++) {
            const j=4*i+channel;
            data[j]=Math.min(255,Math.round(Math.sqrt(data[j]**2+light*tint[channel]*255*255/4)));
          }
        }
  }
  const directions=new Uint8Array(data.length);
  directions.fill(128);
  for (let i=0;i<mask.length;i++) {
    const at=4*i;
    const energy=data[at]**2+data[at+1]**2+data[at+2]**2;
    if (!energy) continue;
    const scale=127*255*255/energy;
    for (let c=0;c<3;c++) directions[at+c]=Math.round(128+Math.max(-127,Math.min(127,moment[3*i+c]*scale)));
  }
  return {data,directions,nx,ny,nz,cell,ox,oy,oz};
}

// Per detonation, measure how far the pressure front must travel beyond
// the direct radius. A coarser grid spans the whole 7.24 m upper front.
// Zero extra distance preserves the free-air shape, 255 means unreachable.
export const PRESSURE_CELL = .5;
// Resolve sub-cell contact with thin cover only when the coarse source
// is blocked. Test the six short paths at 5 cm intervals before seeding.
const contact = new Uint8Array(21**3);
function contactOffset(center, obstacles, mid) {
  contact.fill(0);
  rasterize(contact,obstacles,PRESSURE_CELL/10,center.x-PRESSURE_CELL,
            center.y-PRESSURE_CELL,center.z-PRESSURE_CELL,21,21,21);
  for (const [offset,stride] of [[N,21],[1,1],[-1,-1],[ROW,441],[-ROW,-441],[-N,-21]]) {
    if (solid[mid+offset]) continue;
    let i=1;
    while (i<=10 && !contact[10*(1+21+441)+i*stride]) i++;
    if (i>10) return offset;
  }
  return 0;
}

export function pressureField(center, obstacles, data) {
  const step=PRESSURE_CELL;
  solid.fill(0);
  rasterize(solid,obstacles,step,center.x-H*step,center.y-H*step,center.z-H*step,N,N,N);
  const mid=H*(1+N+ROW);
  // The grenade can be closer to a thin floor than half a voxel. Start
  // on its own side without punching through a sealed wall.
  data.fill(255);
  let source=mid;
  if (solid[mid]) {
    const offset=contactOffset(center,obstacles,mid);
    if (!offset) return;
    source+=offset;
  }
  propagate(source);
  const sx=source%N, sy=Math.floor(source/N)%N, sz=Math.floor(source/ROW);
  for (let i=0;i<COUNT;i++) {
    if (arrival[i]===Infinity) continue;
    const x=Math.abs(i%N-sx), y=Math.abs(Math.floor(i/N)%N-sy), z=Math.abs(Math.floor(i/ROW)-sz);
    const extra=arrival[i]-correction[origin+x+y*N+z*ROW]-Math.sqrt(x*x+y*y+z*z);
    data[i]=Math.min(254,Math.max(0,Math.round(extra*step*32)));
  }
}

// Find the nearest reachable, lintelled gap in the waist-high slice.
// Requiring open air on both faces excludes thin insets and blind pockets.
// The port's doorways run along X or Z. Store the throat and outward axis.
function outletAt(source, out, passage, data, windowOut, windowPass) {
  const sx=source%N, sz=Math.floor(source/ROW);
  let nearest=5.1, raised=5.1;
  for (const axis of [1,ROW]) {
    const side=axis===1 ? ROW : 1;
    for (let plane=2;plane<N-2;plane++) {
      let jamb=-1;
      for (let j=0;j<N;j++) {
        const i=plane*axis+H*N+j*side;
        if (!solid[i]) continue;
        const width=j-jamb-1;
        if (jamb>=0 && width>=2 && width<=7) {
          const mid=(j+jamb)/2;
          const k=plane*axis+H*N+Math.floor(mid)*side;
          const x=axis===1 ? plane : mid, z=axis===1 ? mid : plane;
          const d=axis===1 ? x-sx : z-sz;
          // A window and a doorway may both vent the same cloud. The
          // sill blocks the lower cells, so use the first open row above
          // it and keep the two arrival times independent.
          const sill=solid[k-2*N]!==0;
          const dist=arrival[k]*CELL;
          if (d && dist<(sill ? raised : nearest) && !solid[k-2*axis] && !solid[k+2*axis]
              && (solid[k+3*N] || solid[k+4*N] || solid[k+5*N])
              && (!sill || (windowOut && !solid[k+N] && !solid[k+2*N]))) {
            const target=sill ? windowOut : out;
            const route=sill ? windowPass : passage;
            if (sill) raised=dist;
            else nearest=dist;
            if (route) {
              const low=sill ? k : k-2*N;
              const other=width%2 ? low : low+side;
              route[0]=width*CELL*.5;
              route[1]=Math.min(data[4*low],data[4*other])/32;
            }
            target[0]=(x-H)*CELL;
            target[1]=(z-H)*CELL;
            target[2]=axis===1 ? Math.sign(d) : 0;
            target[3]=axis===ROW ? Math.sign(d) : 0;
          }
        }
        jamb=j;
      }
    }
  }
}

export function smokeField(center, obstacles, sunlight, data, outlet, passage, windowOut, windowPass) {
  if (windowOut) windowOut.fill(0);
  if (windowPass) windowPass.fill(0);
  if (passage) passage.fill(0);
  if (outlet) outlet.fill(0);
  solid.fill(0);

  // Unreachable cells have no light. Linear filtering must not create
  // glowing borders on the floor or on the silhouette of a crate.
  data.fill(0);
  for (let i=0;i<COUNT;i++) data[4*i]=255;
  const ox = center.x - H*CELL, oy = center.y - H*CELL, oz = center.z - H*CELL;
  rasterize(solid,obstacles,CELL,ox,oy,oz,N,N,N);
  // Find air nearest the canister, including when the shell rests against a wall.
  let source = -1, nearest = Infinity;
  for (let z=-1;z<=1;z++) for (let y=-1;y<=2;y++) for (let x=-1;x<=1;x++) {
    const i = H+x+(H-4+y)*N+(H+z)*ROW;
    const d = x*x+y*y+z*z;
    if (!solid[i] && d<nearest) { nearest=d; source=i; }
  }
  // Reserve sky code 1 for solid voxels. Unreachable air stays 0 and
  // reachable sky starts at 12. Flash rays read unfiltered texels.
  for (let i=0;i<COUNT;i++) if (solid[i]) data[4*i+2]=1;
  if (source<0) return;
  propagate(source);
  diffuseSky();
  const startX=source%N, startY=Math.floor(source/N)%N, startZ=Math.floor(source/ROW);
  for (let i=0;i<COUNT;i++) {
    if (arrival[i]===Infinity) continue;
    const x=i%N, y=Math.floor(i/N)%N, z=Math.floor(i/ROW);
    const dx=Math.abs(x-startX), dy=Math.abs(y-startY), dz=Math.abs(z-startZ);
    const travel=(arrival[i]-correction[origin+dx+dy*N+dz*ROW])*CELL;
    const offset=4*i;
    data[offset]=Math.min(255,Math.round(travel*32));
    if (travel>5.9) continue;
    const wx=ox+x*CELL, wy=oy+y*CELL, wz=oz+z*CELL;
    data[offset+1]=sunlight(wx,wy,wz,true);
    data[offset+2]=skylight[i];
  }
  if (outlet) outletAt(source,outlet,passage,data,windowOut,windowPass);
  indirectSun(data);
}


// One ground map shared by all clouds. Project a sparse sample of the
// existing arrival grid onto the port floor along the sunlight direction.
// Each step covers two voxels. Bilinear splats keep the field continuous
// between clouds whose local grids start at different world positions.
const SIDE=88, STEP=2*CELL;
export const SHADE_SPAN=SIDE*STEP;
function splat(grid,x,z,value) {
  const i=Math.floor(x), j=Math.floor(z);
  if (i<0 || j<0 || i>=SIDE-1 || j>=SIDE-1) return;
  const at=i+j*SIDE, u=x-i, v=z-j;
  grid[at]+=value*(1-u)*(1-v);
  grid[at+1]+=value*u*(1-v);
  grid[at+SIDE]+=value*(1-u)*v;
  grid[at+SIDE+1]+=value*u*v;
}

// Sun-space view of the yard. One channel per cloud, so each receiver
// can ignore its own shadow. Accumulate optical thickness before filtering.
const W=128, V=48;
function cast(depth,x,y,channel,mass) {
  const i=Math.floor(x), j=Math.floor(y);
  if (i<0 || i>=W-1 || j<0 || j>=V-1) return;
  const at=4*(i+W*j)+channel, u=x-i, v=y-j;
  depth[at]+=mass*(1-u)*(1-v);
  depth[at+4]+=mass*u*(1-v);
  depth[at+4*W]+=mass*(1-u)*v;
  depth[at+4*W+4]+=mass*u*v;
}

function smooth(a,b,x) {
  const t=Math.min(1,Math.max(0,(x-a)/(b-a)));
  return t*t*(3-2*t);
}

// Sample the same periodic RGBA flow as the volume shader. Project the
// curl onto the shock normal before filtering, avoiding temporary vectors.
function returningFlow(image,x,y,z,nx,ny,nz) {
  const n=image.width, data=image.data;
  x=(x-Math.floor(x))*n-.5;
  y=(y-Math.floor(y))*n-.5;
  z=(z-Math.floor(z))*n-.5;
  const ix=Math.floor(x), iy=Math.floor(y), iz=Math.floor(z);
  x-=ix; y-=iy; z-=iz;
  let sum=0;
  for (let k=0;k<2;k++) for (let j=0;j<2;j++) {
    const row=n*((iy+j+n)%n+n*((iz+k+n)%n));
    const weight=(k?z:1-z)*(j?y:1-y);
    for (let i=0;i<2;i++) {
      const p=4*(row+(ix+i+n)%n);
      const curl=nx*data[p]+ny*data[p+1]+nz*data[p+2];
      sum+=weight*(i?x:1-x)*(.62*data[p+3]+.32*curl);
    }
  }
  const shift=sum/255-.62*.66-.16*(nx+ny+nz);
  return Math.min(.21,Math.max(-.18,shift))-.105;
}

export class GroundShade {
  constructor(sunlight, sun) {
    this.side=SIDE;
    this.projection={width:W,height:V,step:STEP,offset:.375,data:new Uint8Array(W*V*4)};
    this.depth=new Float32Array(W*V*4);
    this.dx=sun.x/sun.z;
    this.dy=sun.y/sun.z;
    this.data=new Uint8Array(SIDE*SIDE);
    this.direct=new Float32Array(SIDE*SIDE);
    this.contact=new Float32Array(SIDE*SIDE);
    this.receiver=new Uint8Array(SIDE*SIDE);
    this.sx=sun.x/sun.y;
    this.sz=sun.z/sun.y;
    for (let z=0;z<SIDE;z++) for (let x=0;x<SIDE;x++) {
      this.receiver[x+z*SIDE]=sunlight((x+.5-SIDE/2)*STEP,.06,(z+.5-SIDE/2)*STEP);
    }
  }

  clear(mutual=false) {
    this.mutual=mutual;
    if (mutual) this.depth.fill(0);
    this.direct.fill(0);
    this.contact.fill(0);
  }

  add(center, field, growth, drift, heads, opacity, pressure, channel=-1, vent=null, age=0) {
    if (opacity<=.001 || growth.x<.05) return;
    const size=growth.x, reach=5.15*size;
    const X=center.x/STEP+SIDE/2-.5, Z=center.z/STEP+SIDE/2-.5;
    const fade=drift.w;
    const opening=vent?.windowOut.value;
    const passage=vent?.windowPass.value;
    const elevated=vent ? 1-smooth(.24,1.04,vent.age.value-.055*passage[1])
                       *smooth(-.25,1.9,reach-passage[1]) : 0;
    for (let y=-4;y<=10;y+=2) {
      const height=center.y+y*CELL;
      if (height<0) continue;
      const px=X-height*this.sx/STEP, pz=Z-height*this.sz/STEP;
      const lift=.26+.74*Math.min(1,(y+4)/10);
      const qy=((y*CELL+1.28*(1-size))/size-lift*drift.y)*.302;
      if (qy>1.05) break;
      const l=Math.max(0,Math.min(1,(y*CELL+.38)/1.86));
      const loft=l*l*(3-2*l);
      const columns=smooth(.18,.66,qy)*smooth(.73,1.38,age);
      const layerOpacity=opacity*(1+fade*fade*(1.32*loft-.81));
      const loss = fade*(.46-.29*loft
                       +.29*Math.max(0,Math.min(1,(-.4-y*CELL)/.72)));
      for (let z=-14;z<=14;z+=2) for (let x=-14;x<=14;x+=2) {
        const at=4*(H+x+N*(H+y+N*(H+z)));
        let travel=field[at]/32;
        // A raised jet only casts a contact shadow once its lower
        // curtain reaches the ground. Follow the shader's return time.
        if (elevated>0 && travel<reach+.4 && y<=0) {
          const dx=x*CELL-opening[0], dz=z*CELL-opening[1];
          const along=dx*opening[2]+dz*opening[3];
          const across=Math.abs(dz*opening[2]-dx*opening[3]);
          const wake=smooth(-.32,.5,along)*(1-smooth(2.6,4.3,across))
                    *(1-smooth(2.,3.6,along));
          travel+=1.45*elevated*wake*(1-smooth(-1.05,.2,y*CELL));
        }
        if (travel>=reach+.4 || (!field[at+1] && height>.8)) continue;
        const qx=(x*CELL/size-lift*drift.x)*.21;
        const qz=(z*CELL/size-lift*drift.z)*.21;
        const r2=qx*qx+qz*qz;
        // Match the shader's moving troughs in both shadow projections.
        // The coarse grid averages away the high-frequency curls.
        let trough=0;
        if (columns>0) {
          let nearest=1;
          for (let j=0;j<heads.length;j++) {
            const h=heads[j];
            nearest=Math.min(nearest,(qx-h.x)**2+(qz-h.z)**2+.395*(.4-h.y));
          }
          trough=columns*smooth(0,.24,nearest);
        }
        const yCap=qy+.39*trough-.115*columns;
        let edge=Math.min(r2+(yCap+.28)**2*2.5,r2+yCap*yCap+.247);
        if (qy>-.3) for (let j=0;j<heads.length;j++) {
          const h=heads[j];
          edge=Math.min(edge,(qx-h.x)**2+(yCap-h.y)**2+(qz-h.z)**2+.46);
        }
        let mass=layerOpacity*Math.min(1,(reach+.4-travel)/.8)
                  *Math.min(1,(.84-edge-loss)*2.3);
        if (columns>0) {
          const rim=Math.sqrt(r2+qy*qy)+.415*trough+.008*columns;
          // Integrate the boundary across a 64 cm sample footprint.
          // Bring it in continuously as the column forms.
          mass*=1-columns*smooth(.89,1.105,rim);
        }
        if (height>.8) mass*=field[at+1]/255;
        if (mass<=0) continue;
        if (pressure) {
          // The sheltered side retains its shadow when a blast opens
          // only one side of the cloud. Reuse the pressure travel maps.
          let gap=1.25, ring=0;
          for (let j=0;j<2;j++) {
            const wave=pressure.waves.value[j];
            if (!wave.w) break;
            const dx=x*CELL-wave.x, dy=y*CELL-wave.y, dz=z*CELL-wave.z;
            const recover=j ? pressure.waveTimes.value.y : pressure.waveTimes.value.x;
            const low=1-smooth(-1.19,.31,y*CELL);
            const high=smooth(-.41,1.3,y*CELL);
            const radius=wave.w*(1+.14*high-(.45*low+.085*high)*recover);
            const dist=Math.sqrt(dx*dx+dy*dy+dz*dz);
            if (dist>1.12*radius) continue;
            const map=j ? pressure.secondPath : pressure.firstPath;
            const ix=H+Math.round(dx/PRESSURE_CELL), iy=H+Math.round(dy/PRESSURE_CELL);
            const iz=H+Math.round(dz/PRESSURE_CELL);
            const extra=map.value.image.data[ix+N*(iy+N*iz)]/32;
            if (extra>255*.94/32) continue;
            let d=(dist+extra)/Math.max(.001,radius);
            if (d>=1.12) continue;
            if (recover>0 && radius>.4 && d>.49) {
              const inv=1/Math.max(.01,dist);
              const nx=dx*inv, ny=dy*inv, nz=dz*inv;
              const flow=recover*smooth(.4,2.5,radius)*(1-smooth(.83,1.12,d));
              d+=flow*returningFlow(pressure.noiseMap.value.image,
                (center.x+x*CELL)*.063+nx*.085*recover,
                height*.063+(ny*.085-.047)*recover,
                (center.z+z*CELL)*.063+nz*.085*recover,nx,ny,nz);
            }
            gap=Math.min(gap,d);
            ring=Math.max(ring,(1-smooth(.025,.35,Math.abs(d-.88)))*smooth(0,1.5,radius));
          }
          // The union of two cavities clears a parcel only once.
          mass*=smooth(.67,1,gap)*(1+.36*ring);
        }
        if (height<.8) splat(this.contact,X+x/2,Z+z/2,mass*(1-height/.8));
        if (field[at+1]) {
          splat(this.direct,px+x/2,pz+z/2,mass);
          if (this.mutual && channel>=0 && channel<4) {
            const wz=center.z+z*CELL;
            const u=(center.x+x*CELL-this.dx*wz)/STEP+W*.5-.5;
            const v=(height-this.dy*wz)/STEP+V*this.projection.offset-.5;
            cast(this.depth,u,v,channel,mass);
          }
        }
      }
    }
  }

  finish() {
    if (this.mutual) {
      const data=this.projection.data;
      for (let i=0;i<data.length;i++) {
        const mass=this.depth[i];
        data[i]=Math.round(255*mass/(mass+2.4));
      }
    }
    const d=this.direct, c=this.contact;
    for (let i=SIDE+1;i<d.length-SIDE-1;i++) {
      // Do not subtract sunlight twice under a roof or behind cover.
      const shade=this.receiver[i] ? .4*d[i]+.15*(d[i-1]+d[i+1]+d[i-SIDE]+d[i+SIDE]) : 0;
      this.data[i]=Math.round(255*Math.min(1,.37*Math.min(1,c[i])+.86*shade/(1.25+shade)));
    }
  }
}
