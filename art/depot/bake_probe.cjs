// Run from the repository root with Playwright and Chromium. Bake the same
// prefiltered HDR cubemap the mobile renderer would otherwise compute at startup.
const { chromium } = require('playwright');
const fs = require('node:fs');
const { gzipSync } = require('node:zlib');

async function bake() {
  const browser = await chromium.launch({channel: 'chromium', args: ['--enable-gpu']});
  try {
    const page = await browser.newPage();
    page.on('pageerror', error => { throw error; });
    const imports = fs.readFileSync('web/index.html', 'utf8').match(/<script type="importmap">[\s\S]*?<\/script>/)[0];
    await page.route('http://localhost/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({contentType: 'text/html', body: imports});
      return route.fulfill({path: 'web' + path});
    });
    await page.goto('http://localhost/');
    const encoded = await page.evaluate(async () => {
      const T = await import('three');
      const { World } = await import('/js/world.js');
      const renderer = new T.WebGLRenderer();
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = T.PCFShadowMap;
      renderer.toneMapping = T.AgXToneMapping;
      renderer.toneMappingExposure = 1.15;
      const world = new World(new T.Scene(), renderer, 0, true);
      world.sun.shadow.mapSize.set(512, 512);
      await world.load('/level.json');
      const target = world.captureProbe(renderer);
      const env = target.texture;
      const gl = renderer.getContext();
      const data = [];
      if (env.mipmaps.map(m => m.width).join() !== '256,128,64,32,16,8') throw Error('Unexpected PMREM layout');
      for (let face = 0; face < 6; face++) {
        for (const [level, {width: size}] of env.mipmaps.entries()) {
          // Three flips X for file-backed cubemaps. Reflect X here to compensate.
          renderer.setRenderTarget(target, face < 2 ? 1 - face : face, level);
          const pixels = new Float32Array(size * size * 4);
          gl.readPixels(0, 0, size, size, gl.RGBA, gl.FLOAT, pixels);
          if (gl.getError() || !pixels.some(v => v > 0)) throw Error('Could not read HDR face');
          for (let y = 0; y < size; y++) for (let x = size - 1; x >= 0; x--) {
            const p = (y * size + x) * 4;
            for (let i = 0; i < 3; i++) data.push(Math.min(255, Math.round(Math.log2(1 + 32 * Math.max(0, pixels[p + i])) * 25.5)));
          }
        }
      }
      const bytes = new Uint8Array(data);
      let text = '';
      for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return btoa(text);
    });
    fs.writeFileSync('web/models/depot-probe.bin', gzipSync(Buffer.from(encoded, 'base64'), {level: 9}));
  } finally {
    await browser.close();
  }
}
bake().catch(err => { console.error(err); process.exitCode = 1; });
