// 2D drone physics + the RL environment around it.
//
// The drone is a rigid bar with a thruster on each end. The policy picks how
// hard each thruster pushes; pushing one harder than the other tilts the
// drone, and tilting is the only way to move sideways. It has to fly to the
// target, hold still on it for a moment, and never touch a wall or obstacle.
//
// Shared by the training worker (many copies, as fast as possible) and the
// UI (one copy, real time), so the drone you watch lives in exactly the
// world it was trained in.

export interface Obstacle { x: number; y: number; r: number }

export const WORLD_W = 10;
export const WORLD_H = 10;
export const DT = 1 / 30;            // the policy acts 30 times a second

export const N_RAYS = 16;
export const RAY_RANGE = 3;
export const OBS_DIM = 13 + N_RAYS;
export const ACT_DIM = 2;

const G = 9.81;
const MASS = 1;
const INERTIA = 0.06;
export const ARM = 0.3;              // centre to thruster
export const DRONE_R = 0.28;         // collision radius
export const MAX_THRUST = 0.9 * G;   // per thruster: both at full = 1.8 g
const ANG_DRAG = 1.5;

export const TARGET_R = 0.45;        // "on target" radius

const TARGET_TIMEOUT = 10;           // seconds before giving up on a target
const MAX_STEPS = 900;               // 30 s episodes

// Reward weights and a few physics knobs (exported so the headless tuner
// can sweep them).
export const TUNING = {
    progress: 2.0,     // per metre closer to the target
    near: 0.0,         // bonus for hovering near the target (0: it taught loitering)
    tilt: 0.01,        // penalty on tilt^2
    spin: 0.002,       // penalty on angular velocity^2
    onTarget: 0.05,    // per step inside the target circle
    reached: 5.0,      // for holding on the target long enough
    crash: 10.0,
    holdTime: 0.3,     // seconds on target before it counts and moves
    danger: 0.2,       // max per-step penalty for flying close to things
    dangerRange: 0.6,  // metres of clearance where the danger penalty starts
    pathPad: 0.4,      // keep the "ideal route" this far from obstacles
    drag: 0.7,         // air drag: higher = gentler top speed
    targetMargin: 1.2, // targets spawn at least this far from anything
    alive: 0.02,       // per step, so surviving always beats crashing on purpose
    posObs: 0,         // 1 = also tell it its arena position (0: it memorised rooms)
    routeObs: 1,       // 1 = the network gets the planner's route direction
};

// Precomputed ray directions, evenly spaced, in world space.
const RAY_DX = new Float32Array(N_RAYS);
const RAY_DY = new Float32Array(N_RAYS);
for (let i = 0; i < N_RAYS; i++) {
    RAY_DX[i] = Math.cos((i / N_RAYS) * Math.PI * 2);
    RAY_DY[i] = Math.sin((i / N_RAYS) * Math.PI * 2);
}
export const RAY_DIRS = { dx: RAY_DX, dy: RAY_DY };

// Small seedable PRNG so headless tests are reproducible.
export function mulberry32(seed: number): () => number {
    // Scramble the seed first: raw mulberry32 gives near-identical first
    // draws for neighbouring seeds, which made parallel envs start alike.
    let a = Math.imul(seed ^ 0x9E3779B9, 0x85EBCA6B) >>> 0;
    a = Math.imul(a ^ (a >>> 13), 0xC2B2AE35) >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// ---------------------------------------------------------------------------
// Path-distance field. The reward measures progress along the shortest path
// around obstacles, not the straight line, so flying around an obstacle is
// rewarded instead of punished. (The network never sees this field; it only
// gets its sensors and where the target is.)
// ---------------------------------------------------------------------------
const GRID = 50;
const CELL = WORLD_W / GRID;
const BLOCKED_COST = 12;   // moving through an obstacle cell is 12x as long

class MinHeap {
    idx: Int32Array; key: Float32Array; n = 0;
    constructor(cap: number) { this.idx = new Int32Array(cap); this.key = new Float32Array(cap); }
    push(i: number, k: number) {
        let c = this.n++;
        while (c > 0) {
            const p = (c - 1) >> 1;
            if (this.key[p] <= k) break;
            this.idx[c] = this.idx[p]; this.key[c] = this.key[p]; c = p;
        }
        this.idx[c] = i; this.key[c] = k;
    }
    pop(): number {
        const top = this.idx[0];
        const li = this.idx[--this.n], lk = this.key[this.n];
        let c = 0;
        for (;;) {
            let m = 2 * c + 1;
            if (m >= this.n) break;
            if (m + 1 < this.n && this.key[m + 1] < this.key[m]) m++;
            if (this.key[m] >= lk) break;
            this.idx[c] = this.idx[m]; this.key[c] = this.key[m]; c = m;
        }
        this.idx[c] = li; this.key[c] = lk;
        return top;
    }
}

const NB = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
    [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2]];

export interface StepResult {
    reward: number;
    terminal: boolean;   // crashed: no future reward
    truncated: boolean;  // ran out of time: future reward still counts
    reachedTarget: boolean;
}

export class DroneEnv {
    x = 0; y = 0; vx = 0; vy = 0; th = 0; om = 0;
    tx = 0; ty = 0;
    thrustL = 0; thrustR = 0;            // last applied, 0..1, for drawing flames
    steps = 0;
    hold = 0;
    targetTime = 0;
    prevDist = 0;
    rays = new Float32Array(N_RAYS);     // hit distance per ray, for drawing
    obstacles: Obstacle[] = [];
    // When set, every reset shuffles these obstacles to random spots, so the
    // drone can't just memorise one room and has to read its sensors.
    layoutTemplate: Obstacle[] | null = null;
    rng: () => number;
    private blocked = new Uint8Array(GRID * GRID);
    private field = new Float32Array(GRID * GRID);
    private heap = new MinHeap(GRID * GRID * 8);

    constructor(rng: () => number = Math.random) {
        this.rng = rng;
    }

    // Distance from (x, y) to the nearest solid thing (negative = inside it).
    clearance(x: number, y: number): number {
        let d = Math.min(x, WORLD_W - x, y, WORLD_H - y);
        for (const o of this.obstacles) {
            d = Math.min(d, Math.hypot(x - o.x, y - o.y) - o.r);
        }
        return d;
    }

    setObstacles(obstacles: Obstacle[]) {
        this.obstacles = obstacles.map(o => ({ ...o }));
        for (let j = 0; j < GRID; j++) {
            for (let i = 0; i < GRID; i++) {
                const x = (i + 0.5) * CELL, y = (j + 0.5) * CELL;
                let near = Math.min(x, WORLD_W - x, y, WORLD_H - y) < DRONE_R;
                for (const o of this.obstacles) {
                    if (Math.hypot(x - o.x, y - o.y) - o.r < DRONE_R + TUNING.pathPad) near = true;
                }
                this.blocked[j * GRID + i] = near ? 1 : 0;
            }
        }
        this.buildField();
        this.prevDist = this.pathDist(this.x, this.y);
    }

    // Dijkstra from the target cell over the grid.
    private buildField() {
        const f = this.field, h = this.heap;
        f.fill(Infinity);
        const ti = Math.min(GRID - 1, Math.max(0, Math.floor(this.tx / CELL)));
        const tj = Math.min(GRID - 1, Math.max(0, Math.floor(this.ty / CELL)));
        h.n = 0;
        f[tj * GRID + ti] = 0;
        h.push(tj * GRID + ti, 0);
        while (h.n > 0) {
            const k = h.key[0];
            const c = h.pop();
            if (k > f[c]) continue;
            const ci = c % GRID, cj = (c / GRID) | 0;
            for (const [di, dj, len] of NB) {
                const ni = ci + di, nj = cj + dj;
                if (ni < 0 || nj < 0 || ni >= GRID || nj >= GRID) continue;
                const n = nj * GRID + ni;
                const nd = k + len * CELL * (this.blocked[n] ? BLOCKED_COST : 1);
                if (nd < f[n]) { f[n] = nd; h.push(n, nd); }
            }
        }
    }

    // Shortest-path distance to the target, bilinearly interpolated.
    pathDist(x: number, y: number): number {
        const gx = Math.min(GRID - 1.001, Math.max(0, x / CELL - 0.5));
        const gy = Math.min(GRID - 1.001, Math.max(0, y / CELL - 0.5));
        const i = Math.floor(gx), j = Math.floor(gy);
        const fx = gx - i, fy = gy - j;
        const f = this.field, k = j * GRID + i;
        const top = f[k] * (1 - fx) + f[k + 1] * fx;
        const bot = f[k + GRID] * (1 - fx) + f[k + GRID + 1] * fx;
        // Near the target the grid is coarse; the straight line is exact there.
        return Math.max(top * (1 - fy) + bot * fy, Math.hypot(this.tx - x, this.ty - y));
    }

    // Unit vector pointing down the path-distance field: the direction the
    // planner's shortest safe route heads from here.
    routeDir(): [number, number] {
        const h = CELL;
        const gx = this.pathDist(this.x - h, this.y) - this.pathDist(this.x + h, this.y);
        const gy = this.pathDist(this.x, this.y - h) - this.pathDist(this.x, this.y + h);
        const n = Math.hypot(gx, gy);
        return n > 1e-6 ? [gx / n, gy / n] : [0, 0];
    }

    // The planner's route from the drone to the target, for drawing.
    routePoints(maxPts = 120): [number, number][] {
        const pts: [number, number][] = [[this.x, this.y]];
        let x = this.x, y = this.y;
        const saved = [this.x, this.y];
        for (let i = 0; i < maxPts && Math.hypot(this.tx - x, this.ty - y) > 0.25; i++) {
            this.x = x; this.y = y;
            const [gx, gy] = this.routeDir();
            if (gx === 0 && gy === 0) break;
            x += gx * 0.15; y += gy * 0.15;
            pts.push([x, y]);
        }
        [this.x, this.y] = saved;
        pts.push([this.tx, this.ty]);
        return pts;
    }

    randomFreePoint(margin: number): [number, number] {
        for (let i = 0; i < 200; i++) {
            const x = 0.6 + this.rng() * (WORLD_W - 1.2);
            const y = 0.6 + this.rng() * (WORLD_H - 1.2);
            if (this.clearance(x, y) > margin) return [x, y];
        }
        return [WORLD_W / 2, WORLD_H / 2];
    }

    newTarget() {
        // Prefer targets a decent distance away so every trip is a real trip.
        let best: [number, number] = this.randomFreePoint(TUNING.targetMargin);
        for (let i = 0; i < 6; i++) {
            const p = this.randomFreePoint(TUNING.targetMargin);
            if (Math.hypot(p[0] - this.x, p[1] - this.y) > 2.5) { best = p; break; }
        }
        this.setTarget(best[0], best[1]);
    }

    setTarget(x: number, y: number) {
        this.tx = x;
        this.ty = y;
        this.hold = 0;
        this.targetTime = 0;
        this.buildField();
        this.prevDist = this.pathDist(this.x, this.y);
    }

    randomizeLayout() {
        const placed: Obstacle[] = [];
        for (const t of this.layoutTemplate ?? []) {
            for (let i = 0; i < 50; i++) {
                const x = t.r + 0.4 + this.rng() * (WORLD_W - 2 * t.r - 0.8);
                const y = t.r + 0.4 + this.rng() * (WORLD_H - 2 * t.r - 0.8);
                if (placed.every(o => Math.hypot(o.x - x, o.y - y) > o.r + t.r + 0.5)) {
                    placed.push({ x, y, r: t.r });
                    break;
                }
            }
        }
        this.setObstacles(placed);
    }

    reset() {
        if (this.layoutTemplate) this.randomizeLayout();
        [this.x, this.y] = this.randomFreePoint(1.0);
        this.vx = (this.rng() - 0.5) * 1.0;
        this.vy = (this.rng() - 0.5) * 1.0;
        this.th = (this.rng() - 0.5) * 0.6;
        this.om = (this.rng() - 0.5) * 1.0;
        this.steps = 0;
        this.thrustL = this.thrustR = 0.5;
        this.newTarget();
        this.castRays();
    }

    castRays() {
        for (let i = 0; i < N_RAYS; i++) {
            const dx = RAY_DX[i], dy = RAY_DY[i];
            let t = RAY_RANGE;
            // Walls
            if (dx > 1e-6) t = Math.min(t, (WORLD_W - this.x) / dx);
            if (dx < -1e-6) t = Math.min(t, -this.x / dx);
            if (dy > 1e-6) t = Math.min(t, (WORLD_H - this.y) / dy);
            if (dy < -1e-6) t = Math.min(t, -this.y / dy);
            // Circles
            for (const o of this.obstacles) {
                const ox = this.x - o.x, oy = this.y - o.y;
                const b = ox * dx + oy * dy;
                const c = ox * ox + oy * oy - o.r * o.r;
                const disc = b * b - c;
                if (disc < 0) continue;
                const hit = -b - Math.sqrt(disc);
                if (hit >= 0 && hit < t) t = hit;
                else if (c < 0) t = 0; // inside
            }
            this.rays[i] = Math.max(0, t);
        }
    }

    // Writes the observation the network sees into out[offset..offset+OBS_DIM].
    observe(out: Float32Array, offset: number) {
        const clip = (v: number) => (v > 2 ? 2 : v < -2 ? -2 : v);
        out[offset] = clip((this.tx - this.x) / 4);
        out[offset + 1] = clip((this.ty - this.y) / 4);
        out[offset + 2] = clip(this.vx / 4);
        out[offset + 3] = clip(this.vy / 4);
        out[offset + 4] = Math.sin(this.th);
        out[offset + 5] = Math.cos(this.th);
        out[offset + 6] = clip(this.om / 4);
        // Where it is in the arena, so it can learn the room's layout.
        out[offset + 7] = TUNING.posObs ? (this.x / WORLD_W) * 2 - 1 : 0;
        out[offset + 8] = TUNING.posObs ? (this.y / WORLD_H) * 2 - 1 : 0;
        // Zoomed-in view of the target: very sensitive in the last metre, so
        // small misses are a loud signal instead of a rounding error.
        out[offset + 9] = Math.tanh((this.tx - this.x) * 2);
        out[offset + 10] = Math.tanh((this.ty - this.y) * 2);
        // Route hint from the planner: which way the shortest safe path goes.
        const [gx, gy] = this.routeDir();
        out[offset + 11] = TUNING.routeObs ? gx : 0;
        out[offset + 12] = TUNING.routeObs ? gy : 0;
        for (let i = 0; i < N_RAYS; i++) out[offset + 13 + i] = 1 - this.rays[i] / RAY_RANGE;
    }

    // a0, a1 in roughly [-1, 1]: left and right thruster commands.
    step(a0: number, a1: number): StepResult {
        const l = Math.min(1, Math.max(0, (a0 + 1) / 2));
        const r = Math.min(1, Math.max(0, (a1 + 1) / 2));
        this.thrustL = l;
        this.thrustR = r;
        const fl = l * MAX_THRUST, fr = r * MAX_THRUST;

        // Thrust points along the drone's "up" axis.
        const ux = -Math.sin(this.th), uy = Math.cos(this.th);
        const ax = ((fl + fr) * ux) / MASS - TUNING.drag * this.vx;
        const ay = ((fl + fr) * uy) / MASS - G - TUNING.drag * this.vy;
        const alpha = ((fr - fl) * ARM) / INERTIA - ANG_DRAG * this.om;

        // Semi-implicit Euler
        this.vx += ax * DT;
        this.vy += ay * DT;
        this.om += alpha * DT;
        this.x += this.vx * DT;
        this.y += this.vy * DT;
        this.th += this.om * DT;
        this.steps++;
        this.targetTime += DT;

        this.castRays();

        const dist = Math.hypot(this.tx - this.x, this.ty - this.y);
        const pd = this.pathDist(this.x, this.y);
        // Progress along the shortest path (potential-based, so it can't be
        // farmed), a small bonus for being close, and a nudge to stay level.
        let reward = TUNING.alive + TUNING.progress * (this.prevDist - pd)
            + TUNING.near / (1 + dist * dist)
            - TUNING.tilt * this.th * this.th
            - TUNING.spin * this.om * this.om;
        this.prevDist = pd;

        let reachedTarget = false;
        if (dist < TARGET_R) {
            this.hold += DT;
            reward += TUNING.onTarget;
            if (this.hold >= TUNING.holdTime) {
                reward += TUNING.reached;
                reachedTarget = true;
                this.newTarget();
            }
        } else {
            this.hold = 0;
            if (this.targetTime > TARGET_TIMEOUT) this.newTarget();
        }

        const clear = this.clearance(this.x, this.y) - DRONE_R;
        if (clear < TUNING.dangerRange) {
            const k = 1 - Math.max(0, clear) / TUNING.dangerRange;
            reward -= TUNING.danger * k * k;
        }

        if (clear < 0 || Math.abs(this.th) > Math.PI * 0.75) {
            return { reward: reward - TUNING.crash, terminal: true, truncated: false, reachedTarget };
        }
        return { reward, terminal: false, truncated: this.steps >= MAX_STEPS, reachedTarget };
    }
}
