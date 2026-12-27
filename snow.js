// Seasonal snow: drifting flakes, a drift that piles up along the bottom of the
// viewport, and a cursor you can plow through the drift with — sweep the mouse
// along the bottom and the snow flattens and tosses up chunks that fall back.
// Gusts of wind and the odd flurry blow the falling snow around.
// Self-contained — every page just needs <script src="snow.js">.
//
// - Active only December 1 – January 31. Outside that window nothing renders and
//   no toggle appears (the toggle only overrides the default *within* the season).
// - A "Snow" switch is injected into the shared settings menu (next to Dark
//   Mode). Turning it off is remembered; the preference is only stored when it
//   differs from the seasonal default, so an override never leaks into the rest
//   of the year.
// - Honours prefers-reduced-motion by staying off entirely.
// - Theme-aware: white flakes in dark mode, cool slate-blue flakes on light
//   backgrounds so they stay visible.
//
// Created by Daniel Caldwell; released to the public domain.
(() => {
	'use strict';

	// --- Seasonal + motion gating ------------------------------------------
	const month = new Date().getMonth(); // 0 = Jan, 11 = Dec
	const inSeason = month === 11 || month === 0;
	if (!inSeason) return;

	if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

	// --- Preference (default on during the season) -------------------------
	const STORAGE_KEY = 'snow';
	const isEnabled = () => localStorage.getItem(STORAGE_KEY) !== 'off';
	const setEnabled = (on) => {
		// Store only the non-default value so toggling in December doesn't make
		// it snow in July.
		if (on) localStorage.removeItem(STORAGE_KEY);
		else localStorage.setItem(STORAGE_KEY, 'off');
	};

	// --- Theme-aware colours -----------------------------------------------
	const prefersDark = window.matchMedia('(prefers-color-scheme: dark)');
	const isDark = () => {
		const t = document.documentElement.getAttribute('data-theme');
		if (t) return t === 'dark';
		return prefersDark.matches;
	};
	// Re-read each frame so live theme switches (from head script / nav.js) apply.
	const flakeColor = () => (isDark() ? 'rgba(255, 255, 255, ' : 'rgba(120, 142, 176, ');
	// Drift colours as [r, g, b]: lit snow, and the shadow stippled over it.
	const DRIFT_DARK = { lit: [236, 236, 234], shade: [176, 182, 196] };
	const DRIFT_LIGHT = { lit: [240, 245, 252], shade: [160, 180, 210] };

	// --- Canvas ------------------------------------------------------------
	const canvas = document.createElement('canvas');
	canvas.setAttribute('aria-hidden', 'true');
	Object.assign(canvas.style, {
		position: 'fixed',
		inset: '0',
		width: '100%',
		height: '100%',
		pointerEvents: 'none',
		zIndex: '60', // above page content, below menus (1000) and dialogs (700+)
	});
	const ctx = canvas.getContext('2d');

	// The nav bar is opaque and sits above the main canvas, so it would hide the
	// top of the snowfall. This strip repeats the snow inside the bar: in front of
	// its background, but behind its buttons and menu.
	const nav = document.querySelector('.site-nav');
	const navCanvas = document.createElement('canvas');
	navCanvas.setAttribute('aria-hidden', 'true');
	Object.assign(navCanvas.style, {
		position: 'absolute',
		inset: '0',
		width: '100%',
		height: '100%',
		pointerEvents: 'none',
		zIndex: '-1',
	});
	const navCtx = navCanvas.getContext('2d');

	let width = 0;
	let height = 0;
	let prevWidth = 0;
	let dpr = 1;

	// --- Accumulation heightmap --------------------------------------------
	const COL_W = 8;              // px per heightmap column
	const BASELINE = 10;          // px of drift present from the start
	const FILL_FRACTION = 0.38;   // the tallest drift peaks at this much of the viewport height
	const GROWTH_PER_SEC = 0.75;  // px/second the tallest drift rises
	const SETTLE = 0.8;           // px/frame a heap relaxes back down toward the cap
	const GRAVITY = 0.16;         // for tossed chunks
	let cols = 0;
	let heights = new Float32Array(0);
	let profile = new Float32Array(0); // back drifts: 0-1 share of the full height
	let front = new Float32Array(0);   // front drifts: 0-1 share of the back drift

	// Wind-blown mounds: a long slope on the left, a steeper one on the right.
	const makeMounds = (n, base, spacing) => {
		const out = new Float32Array(n).fill(base);
		for (let x = -Math.random() * spacing; x < width + spacing; x += spacing * (0.6 + Math.random() * 0.8)) {
			const amp = 0.3 + Math.random() * 0.7;
			const left = spacing * (0.35 + Math.random() * 0.25);
			const right = spacing * (0.16 + Math.random() * 0.14);
			for (let i = 0; i < n; i++) {
				const d = i * COL_W - x;
				out[i] += amp * Math.exp(-((d / (d < 0 ? left : right)) ** 2));
			}
		}
		const max = Math.max(...out);
		return out.map((v) => v / max);
	};

	// --- Flakes & tossed chunks --------------------------------------------
	let flakes = [];
	let chunks = [];
	const flakeTarget = () => Math.max(50, Math.min(240, Math.round((width * height) / 8500)));

	const makeFlake = (atTop) => {
		const r = 0.8 + Math.random() * 1.6;
		return {
			x: Math.random() * width,
			y: atTop ? -10 - Math.random() * 60 : Math.random() * height,
			r,
			speed: (0.35 + Math.random() * 0.7) * (0.6 + r / 3),
			drift: 0.25 + Math.random() * 0.6,
			phase: Math.random() * Math.PI * 2,
			sway: 0.4 + Math.random() * 0.9,
			alpha: 0.4 + Math.random() * 0.45,
			catch: 0.6 + Math.random() * 0.8, // how readily the wind carries it
			vx: 0, // velocity picked up from the cursor
			vy: 0,
		};
	};

	// --- Wind --------------------------------------------------------------
	// Now and then a gust shoves the snow sideways. Every few gusts is a flurry:
	// a stronger blow that also sweeps a crowd of extra flakes in from one side.
	const GUST_GAP = [7, 16];       // seconds of calm between gusts
	const GUST_SPEED = [1.5, 3.5];  // px/frame at the peak
	const GUST_LENGTH = [2, 4];     // seconds
	const FLURRY_CHANCE = 0.25;     // share of gusts that are flurries
	const FLURRY_SPEED = [6, 9];
	const FLURRY_LENGTH = [4, 5.5];
	const FLURRY_DENSITY = 1.6;     // extra flakes, relative to the usual number
	const between = ([lo, hi]) => lo + Math.random() * (hi - lo);

	let wind = 0;       // px/frame, positive blows right
	let gust = null;    // { speed, length, age, toSpawn, spawnRate }
	let calm = between(GUST_GAP);
	let flurryFlakes = []; // extras: they land or blow away, and aren't replaced

	const updateWind = (dt) => {
		const secs = dt / 60;
		if (!gust) {
			calm -= secs;
			if (calm > 0) return;
			const flurry = Math.random() < FLURRY_CHANCE;
			const dir = Math.random() < 0.5 ? -1 : 1;
			const length = between(flurry ? FLURRY_LENGTH : GUST_LENGTH);
			const count = flurry ? flakeTarget() * FLURRY_DENSITY : 0;
			gust = {
				speed: dir * between(flurry ? FLURRY_SPEED : GUST_SPEED),
				length,
				age: 0,
				toSpawn: count,
				spawnRate: count / (length * 0.5), // all in during the first half
			};
		}
		gust.age += secs;
		const t = gust.age / gust.length;
		if (t >= 1) {
			gust = null;
			wind = 0;
			calm = between(GUST_GAP);
			return;
		}
		// Whoosh: builds quickly, dies away slowly.
		const swell = t < 0.25 ? t / 0.25 : (1 - t) / 0.75;
		wind = gust.speed * swell * swell * (3 - 2 * swell);

		let n = Math.min(gust.toSpawn, gust.spawnRate * secs);
		gust.toSpawn -= n;
		n = Math.floor(n + Math.random()); // carry fractions as odds
		for (let i = 0; i < n; i++) {
			const f = makeFlake(false);
			f.x = gust.speed > 0 ? -5 - Math.random() * 60 : width + 5 + Math.random() * 60;
			f.y = Math.random() * height * 0.7 - height * 0.1;
			flurryFlakes.push(f);
		}
	};

	// --- Cursor breeze -----------------------------------------------------
	// Moving the cursor gently drags nearby falling flakes along with it.
	const BREEZE_R = 110;
	const BREEZE_MAX = 2.5; // px/frame

	const stirFlakes = (px, py, dx, dy) => {
		const lenSq = dx * dx + dy * dy;
		if (!lenSq) return;
		const limit = (v) => Math.max(-BREEZE_MAX, Math.min(BREEZE_MAX, v));
		for (const f of [...flakes, ...flurryFlakes]) {
			// Distance to the path just travelled, so fast swipes don't skip flakes.
			const t = Math.max(0, Math.min(1, ((f.x - px + dx) * dx + (f.y - py + dy) * dy) / lenSq));
			const dist = Math.hypot(f.x - (px - dx + dx * t), f.y - (py - dy + dy * t));
			if (dist >= BREEZE_R) continue;
			const pull = (1 - dist / BREEZE_R) * 0.05;
			f.vx = limit(f.vx + dx * pull);
			f.vy = limit(f.vy + dy * pull);
		}
	};

	const resample = (src, n) => {
		const dst = new Float32Array(n);
		if (src.length <= 1) { dst.fill(BASELINE); return dst; }
		for (let i = 0; i < n; i++) dst[i] = src[Math.round((i / (n - 1)) * (src.length - 1))];
		return dst;
	};

	const resize = () => {
		dpr = Math.min(window.devicePixelRatio || 1, 2);
		width = document.documentElement.clientWidth; // excludes the scrollbar
		height = window.innerHeight;
		canvas.width = Math.round(width * dpr);
		canvas.height = Math.round(height * dpr);
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

		const newCols = Math.ceil(width / COL_W) + 1;
		if (!heights.length) {
			heights = new Float32Array(newCols);
			heights.fill(BASELINE); // a gentle drift is there immediately, then deepens
		} else if (Math.abs(width - prevWidth) > 1) {
			heights = resample(heights, newCols); // width changed: keep the drift shape
		}
		if (profile.length !== newCols) {
			profile = makeMounds(newCols, 0.4, 420);
			front = makeMounds(newCols, 0.45, 300).map((v) => v * 0.72);
		}
		if (nav) {
			navCanvas.width = Math.round(nav.clientWidth * dpr);
			navCanvas.height = Math.round(nav.clientHeight * dpr);
		}
		cols = newCols;
		prevWidth = width;

		// Grow/trim the flake pool toward the size-appropriate target.
		const target = flakeTarget();
		while (flakes.length < target) flakes.push(makeFlake(false));
		if (flakes.length > target) flakes.length = target;
	};

	// --- Drift shading -----------------------------------------------------
	// Drawn as coarse grains: the darker a spot should be, the more of its grains
	// are shadow. Light comes from the left, so right-hand slopes fall into shade,
	// and the front drifts cast a soft shadow on the ones behind.
	const GRAIN = 2;         // px per grain
	const SHADE_EVERY = 8;   // frames between shading updates
	const NOISE = 256;
	const noise = new Float32Array(NOISE * NOISE).map(() => Math.random());
	const shadeCanvas = document.createElement('canvas');
	const shadeCtx = shadeCanvas.getContext('2d');
	let shadeImage = null;
	let frame = 0;

	const clamp01 = (v) => Math.max(0, Math.min(1, v));
	const sample = (arr, x) => {
		const c = Math.min(cols - 1.001, x / COL_W);
		const i = Math.floor(c);
		return arr[i] + (arr[i + 1] - arr[i]) * (c - i);
	};

	const shadeDrift = () => {
		const w = Math.ceil(width / GRAIN);
		const h = Math.ceil((Math.max(...heights) + 12) / GRAIN);
		if (!shadeImage || shadeImage.width !== w || shadeImage.height < h) {
			shadeCanvas.width = w;
			shadeCanvas.height = h + 40; // headroom, so growth doesn't reallocate every time
			shadeImage = shadeCtx.createImageData(w, h + 40);
		}
		const rows = shadeImage.height;
		const data = shadeImage.data;
		const { lit, shade } = isDark() ? DRIFT_DARK : DRIFT_LIGHT;
		const frontH = heights.map((v, i) => v * front[i]);
		const SPAN = 28; // px either side used to measure a slope

		for (let gx = 0; gx < w; gx++) {
			const x = gx * GRAIN;
			const back = sample(heights, x);
			const fore = sample(frontH, x);
			const x0 = Math.max(0, x - SPAN);
			const x1 = Math.min(width, x + SPAN);
			const backLee = clamp01((sample(heights, x0) - sample(heights, x1)) / (x1 - x0) * 1.1 + 0.12);
			const foreLee = clamp01((sample(frontH, x0) - sample(frontH, x1)) / (x1 - x0) * 1.3 + 0.1);
			for (let gy = 0; gy < rows; gy++) {
				const up = (rows - gy) * GRAIN; // height above the bottom edge
				let s;
				if (up > fore) {
					const depth = back - up;
					const contact = clamp01(1 - (up - fore) / 45) ** 2 * 0.5 * clamp01((back - fore) / 30);
					s = backLee * clamp01(depth / 14 + 0.25) * clamp01(1.1 - depth / 150) + contact;
				} else {
					// Slope shadows fade with depth, giving way to an even, faint shade.
					const depth = fore - up;
					s = foreLee * clamp01(depth / 14) * clamp01(1.1 - depth / 100) + 0.2 * clamp01(depth / 120);
				}
				s = Math.min(0.85, s);
				const grain = noise[(gy - rows + NOISE * 64) % NOISE * NOISE + gx % NOISE] < s ? 1 : 0;
				const mix = s * 0.45 + grain * 0.4;
				const k = (gy * w + gx) * 4;
				data[k] = lit[0] + (shade[0] - lit[0]) * mix;
				data[k + 1] = lit[1] + (shade[1] - lit[1]) * mix;
				data[k + 2] = lit[2] + (shade[2] - lit[2]) * mix;
				data[k + 3] = 255;
			}
		}
		shadeCtx.putImageData(shadeImage, 0, 0);
	};

	const traceSurface = () => {
		ctx.moveTo(0, height - heights[0]);
		for (let i = 1; i < cols - 1; i++) {
			const y = height - heights[i];
			ctx.quadraticCurveTo(i * COL_W, y, (i + 0.5) * COL_W, (y + height - heights[i + 1]) / 2);
		}
		ctx.lineTo((cols - 1) * COL_W, height - heights[cols - 1]);
	};

	// --- Cursor plowing ----------------------------------------------------
	const BRUSH_R = 28;
	let lastPx = null;
	let lastPy = null;

	const brushAt = (x, y, dir) => {
		const c0 = Math.floor((x - BRUSH_R) / COL_W);
		const c1 = Math.floor((x + BRUSH_R) / COL_W);
		for (let ci = c0; ci <= c1; ci++) {
			if (ci < 0 || ci >= cols) continue;
			const colX = ci * COL_W;
			const surfaceY = height - heights[ci];
			if (y < surfaceY - 6) continue; // cursor is above the drift: no contact
			const falloff = 1 - Math.abs(colX - x) / BRUSH_R;
			if (falloff <= 0) continue;
			const removed = heights[ci] * falloff * 0.7;
			if (removed < 0.4) continue;
			heights[ci] -= removed;
			// Heap some snow onto the leading edge of the stroke.
			const pushCol = ci + (dir >= 0 ? 3 : -3);
			if (pushCol >= 0 && pushCol < cols) {
				heights[pushCol] += removed * 0.55;
			}
			// Toss a little into the air.
			if (Math.random() < 0.3 && chunks.length < 400) {
				chunks.push({
					x: colX,
					y: surfaceY,
					vx: dir * 0.12 + (Math.random() - 0.5) * 1.4,
					vy: -1.4 - Math.random() * 2.2,
					r: 1.4 + Math.random() * 2,
				});
			}
		}
	};

	const plow = (px, py) => {
		if (lastPx === null) { lastPx = px; lastPy = py; return; }
		const dx = px - lastPx;
		const dy = py - lastPy;
		const dist = Math.hypot(dx, dy);
		const steps = Math.max(1, Math.ceil(dist / 8)); // interpolate so fast swipes leave no gaps
		for (let s = 1; s <= steps; s++) {
			brushAt(lastPx + (dx * s) / steps, lastPy + (dy * s) / steps, dx);
		}
		stirFlakes(px, py, dx, dy);
		lastPx = px;
		lastPy = py;
	};

	// --- Animation ---------------------------------------------------------
	let rafId = 0;
	let lastTime = 0;

	const step = (now) => {
		rafId = requestAnimationFrame(step);
		// Clamp delta so a backgrounded tab doesn't make everything jump.
		const dt = lastTime ? Math.min((now - lastTime) / 16.67, 3) : 1;
		lastTime = now;

		ctx.clearRect(0, 0, width, height);
		const colorBase = flakeColor();

		updateWind(dt);

		// Falling flakes. moveFlake returns true once a flake has landed.
		const drag = 0.96 ** dt;
		const moveFlake = (f) => {
			f.vx *= drag;
			f.vy *= drag;
			f.phase += 0.01 * f.sway * dt;
			f.x += (Math.sin(f.phase) * f.drift + wind * f.catch + f.vx) * dt;
			f.y += (f.speed + f.vy) * dt;
			const col = Math.max(0, Math.min(cols - 1, Math.floor(f.x / COL_W)));
			if (f.y + f.r < height - heights[col]) return false;
			// Small local bump; the bulk of the drift comes from steady growth.
			if (f.x >= 0 && f.x <= width) heights[col] += f.r * 0.6;
			return true;
		};
		const drawFlake = (f) => {
			ctx.beginPath();
			ctx.fillStyle = colorBase + f.alpha + ')';
			ctx.ellipse(f.x, f.y, f.r, f.r * 0.65, f.phase, 0, Math.PI * 2);
			ctx.fill();
		};
		for (const f of flakes) {
			if (moveFlake(f)) {
				Object.assign(f, makeFlake(true));
				continue;
			}
			if (f.x < -10) f.x = width + 10;
			else if (f.x > width + 10) f.x = -10;
			drawFlake(f);
		}
		flurryFlakes = flurryFlakes.filter((f) => !moveFlake(f) && f.x > -80 && f.x < width + 80);
		flurryFlakes.forEach(drawFlake);

		// Tossed chunks: arc up, fall, land back into the drift.
		for (let i = chunks.length - 1; i >= 0; i--) {
			const c = chunks[i];
			c.vy += GRAVITY * dt;
			c.x += c.vx * dt;
			c.y += c.vy * dt;
			const col = Math.max(0, Math.min(cols - 1, Math.floor(c.x / COL_W)));
			if (c.y >= height - heights[col] || c.x < -20 || c.x > width + 20) {
				if (c.x >= 0 && c.x <= width) heights[col] += c.r;
				chunks.splice(i, 1);
			}
		}

		// Each spot grows in proportion to its place in the drift profile, so mounds
		// take shape from the first flakes. A slow ripple varies where snow lands.
		const next = new Float32Array(cols);
		for (let i = 0; i < cols; i++) {
			const cap = height * FILL_FRACTION * profile[i];
			const flow = 1 + 0.7 * Math.sin(i * 0.09 + now * 0.0004) * Math.sin(i * 0.037 - now * 0.00023);
			let h = heights[i];
			if (h < cap) h = Math.min(cap, h + GROWTH_PER_SEC * profile[i] * flow * (dt / 60));
			else if (h > cap) h = Math.max(cap, h - SETTLE * dt);
			// Round off sharp kinks only; broad mounds must keep their shape.
			const bend = (heights[i - 1] ?? heights[i]) + (heights[i + 1] ?? heights[i]) - 2 * heights[i];
			const excess = Math.sign(bend) * Math.max(0, Math.abs(bend) - 1.2);
			next[i] = Math.max(3, h + excess * 0.25);
		}
		heights = next;

		// Draw the drift: the shaded texture, clipped to the surface.
		if (frame++ % SHADE_EVERY === 0) shadeDrift();
		ctx.save();
		ctx.beginPath();
		traceSurface();
		ctx.lineTo(width + COL_W, height + 2);
		ctx.lineTo(0, height + 2);
		ctx.closePath();
		ctx.clip();
		const shadeH = shadeCanvas.height * GRAIN;
		ctx.drawImage(shadeCanvas, 0, height - shadeH, shadeCanvas.width * GRAIN, shadeH);
		ctx.restore();

		// On a white page the crest needs an outline to stand out.
		if (!isDark()) {
			ctx.beginPath();
			traceSurface();
			ctx.lineWidth = 1.25;
			ctx.strokeStyle = 'rgba(140, 162, 196, 0.8)';
			ctx.stroke();
		}

		// Chunks on top
		for (const c of chunks) {
			ctx.beginPath();
			ctx.fillStyle = colorBase + '0.85)';
			ctx.arc(c.x, c.y, c.r, 0, Math.PI * 2);
			ctx.fill();
		}

		if (nav && navCanvas.width && navCanvas.height) {
			const { width: nw, height: nh } = navCanvas;
			navCtx.clearRect(0, 0, nw, nh);
			navCtx.drawImage(canvas, 0, 0, nw, nh, 0, 0, nw, nh);
		}
	};

	const start = () => {
		if (rafId) return;
		if (!canvas.isConnected) document.body.appendChild(canvas);
		if (nav && !navCanvas.isConnected) nav.appendChild(navCanvas);
		resize();
		lastTime = 0;
		rafId = requestAnimationFrame(step);
	};

	const stop = () => {
		if (rafId) cancelAnimationFrame(rafId);
		rafId = 0;
		chunks = [];
		flurryFlakes = [];
		gust = null;
		wind = 0;
		ctx.clearRect(0, 0, width, height);
		canvas.remove();
		navCanvas.remove();
	};

	// --- Settings-menu toggle ----------------------------------------------
	const injectToggle = () => {
		const menu = document.getElementById('settingsMenu');
		if (!menu || document.getElementById('snowToggle')) return;
		const row = document.createElement('div');
		row.className = 'settings-option';
		row.innerHTML =
			'<label for="snowToggle">Snow</label>' +
			'<label class="switch"><input type="checkbox" id="snowToggle">' +
			'<span class="slider round"></span></label>';
		const darkRow = menu.querySelector('#darkModeToggle');
		const anchor = darkRow && darkRow.closest('.settings-option');
		if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(row, anchor.nextSibling);
		else menu.appendChild(row);

		const cb = row.querySelector('#snowToggle');
		cb.checked = isEnabled();
		cb.addEventListener('change', () => {
			setEnabled(cb.checked);
			if (cb.checked) start();
			else stop();
		});
	};

	// --- Wire up -----------------------------------------------------------
	window.addEventListener('pointermove', (e) => {
		if (rafId) plow(e.clientX, e.clientY);
	}, { passive: true });

	let resizeTimer = 0;
	window.addEventListener('resize', () => {
		if (!rafId) return;
		clearTimeout(resizeTimer);
		resizeTimer = setTimeout(resize, 150);
	});

	const init = () => {
		injectToggle();
		if (isEnabled()) start();
	};

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', init);
	} else {
		init();
	}
})();
