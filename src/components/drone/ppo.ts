// PPO (Proximal Policy Optimization) from scratch: MLPs, backprop and Adam on
// plain Float32Arrays. No ML library. Small enough to train on a phone CPU.

import { ACT_DIM, DroneEnv, OBS_DIM, type Obstacle, mulberry32 } from './sim.ts';

// ---------------------------------------------------------------------------
// Multi-layer perceptron: tanh hidden layers, linear output.
// All weights live in one flat array so Adam and postMessage are trivial.
// Layer l stores W (out x in, row-major) followed by b (out).
// ---------------------------------------------------------------------------
export class MLP {
    sizes: number[];
    params: Float32Array;
    grads: Float32Array;
    offsets: number[] = [];
    acts: Float32Array[] = [];      // activations per layer for backprop
    private deltas: Float32Array[] = [];
    private cap = 0;

    constructor(sizes: number[], rng: () => number, outScale = 1) {
        this.sizes = sizes;
        let n = 0;
        for (let l = 0; l < sizes.length - 1; l++) {
            this.offsets.push(n);
            n += sizes[l] * sizes[l + 1] + sizes[l + 1];
        }
        this.params = new Float32Array(n);
        this.grads = new Float32Array(n);
        // Orthogonal-ish init via scaled uniform (Xavier), smaller last layer
        // so the initial policy is close to "do nothing in particular".
        for (let l = 0; l < sizes.length - 1; l++) {
            const fin = sizes[l], fout = sizes[l + 1];
            const last = l === sizes.length - 2;
            const scale = Math.sqrt(6 / (fin + fout)) * (last ? outScale : 1);
            const o = this.offsets[l];
            for (let i = 0; i < fin * fout; i++) this.params[o + i] = (rng() * 2 - 1) * scale;
        }
    }

    private ensure(batch: number) {
        if (batch <= this.cap) return;
        this.cap = batch;
        this.acts = this.sizes.map(s => new Float32Array(batch * s));
        this.deltas = this.sizes.map(s => new Float32Array(batch * s));
    }

    // x: batch x in. Returns a view of the output (batch x out), valid until the next call.
    forward(x: Float32Array, batch: number): Float32Array {
        this.ensure(batch);
        const p = this.params;
        this.acts[0].set(x.subarray(0, batch * this.sizes[0]));
        const L = this.sizes.length - 1;
        for (let l = 0; l < L; l++) {
            const fin = this.sizes[l], fout = this.sizes[l + 1];
            const inp = this.acts[l], out = this.acts[l + 1];
            const wo = this.offsets[l], bo = wo + fin * fout;
            const hidden = l < L - 1;
            for (let n = 0; n < batch; n++) {
                const ib = n * fin, ob = n * fout;
                for (let j = 0; j < fout; j++) {
                    let s = p[bo + j];
                    const wr = wo + j * fin;
                    for (let i = 0; i < fin; i++) s += p[wr + i] * inp[ib + i];
                    out[ob + j] = hidden ? Math.tanh(s) : s;
                }
            }
        }
        return this.acts[L].subarray(0, batch * this.sizes[L]);
    }

    // dOut: dLoss/dOutput for the last forward() batch. Adds into this.grads.
    backward(dOut: Float32Array, batch: number) {
        const p = this.params, g = this.grads;
        const L = this.sizes.length - 1;
        this.deltas[L].set(dOut.subarray(0, batch * this.sizes[L]));
        for (let l = L - 1; l >= 0; l--) {
            const fin = this.sizes[l], fout = this.sizes[l + 1];
            const inp = this.acts[l], dz = this.deltas[l + 1], din = this.deltas[l];
            const wo = this.offsets[l], bo = wo + fin * fout;
            const hidden = l < L - 1;
            if (hidden) {
                // through tanh: d/dz = d/da * (1 - a^2)
                const a = this.acts[l + 1];
                for (let k = 0; k < batch * fout; k++) dz[k] *= 1 - a[k] * a[k];
            }
            if (l > 0) din.fill(0, 0, batch * fin);
            for (let n = 0; n < batch; n++) {
                const ib = n * fin, ob = n * fout;
                for (let j = 0; j < fout; j++) {
                    const d = dz[ob + j];
                    if (d === 0) continue;
                    g[bo + j] += d;
                    const wr = wo + j * fin;
                    for (let i = 0; i < fin; i++) {
                        g[wr + i] += d * inp[ib + i];
                        if (l > 0) din[ib + i] += d * p[wr + i];
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Adam with global gradient-norm clipping.
// ---------------------------------------------------------------------------
class Adam {
    m: Float32Array; v: Float32Array; t = 0;
    lr: number; maxNorm: number;
    constructor(n: number, lr: number, maxNorm: number) {
        this.lr = lr;
        this.maxNorm = maxNorm;
        this.m = new Float32Array(n);
        this.v = new Float32Array(n);
    }
    step(params: Float32Array, grads: Float32Array) {
        let sq = 0;
        for (let i = 0; i < grads.length; i++) sq += grads[i] * grads[i];
        const norm = Math.sqrt(sq);
        const clip = norm > this.maxNorm ? this.maxNorm / norm : 1;
        this.t++;
        const b1 = 0.9, b2 = 0.999, eps = 1e-8;
        const c1 = 1 - Math.pow(b1, this.t), c2 = 1 - Math.pow(b2, this.t);
        for (let i = 0; i < params.length; i++) {
            const gi = grads[i] * clip;
            this.m[i] = b1 * this.m[i] + (1 - b1) * gi;
            this.v[i] = b2 * this.v[i] + (1 - b2) * gi * gi;
            params[i] -= (this.lr * (this.m[i] / c1)) / (Math.sqrt(this.v[i] / c2) + eps);
        }
        grads.fill(0);
    }
}

// Standard normal via Box-Muller.
function gaussian(rng: () => number): number {
    const u = 1 - rng(), v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const LOG_2PI = Math.log(2 * Math.PI);

export interface PPOConfig {
    nEnvs: number;
    nSteps: number;       // per env per update
    epochs: number;
    minibatch: number;
    gamma: number;
    lambda: number;
    clip: number;
    lr: number;
    entCoef: number;
    hidden: number;
    seed: number;
    shuffledEnvs: number;  // how many envs practice on randomly shuffled layouts
}

export const DEFAULT_CONFIG: PPOConfig = {
    nEnvs: 16,
    nSteps: 128,
    epochs: 10,
    minibatch: 256,
    gamma: 0.99,
    lambda: 0.95,
    clip: 0.2,
    lr: 1e-3,
    entCoef: 0.0,
    hidden: 48,
    seed: 1,
    shuffledEnvs: 8,
};

export interface UpdateStats {
    update: number;
    totalSteps: number;
    episodes: number;
    meanReturn: number;       // recent finished episodes
    targetsPerMin: number;    // recent
    crashRate: number;        // fraction of recent episodes ending in a crash
    crashesPerMin: number;    // recent, per minute of practice flying
    std: number;              // exploration noise
}

// Everything the UI needs to run the current policy itself.
export interface PolicySnapshot {
    sizes: number[];
    params: Float32Array;
}

export class PPOTrainer {
    cfg: PPOConfig;
    rng: () => number;
    pi: MLP;
    vf: MLP;
    logStd: Float32Array;
    logStdGrad: Float32Array;
    piOpt: Adam;
    vfOpt: Adam;
    stdOpt: Adam;
    envs: DroneEnv[];
    totalSteps = 0;
    updates = 0;
    episodes = 0;

    // Rollout storage
    private obs: Float32Array;
    private act: Float32Array;
    private logp: Float32Array;
    private rew: Float32Array;
    private done: Float32Array;
    private val: Float32Array;
    private adv: Float32Array;
    private ret: Float32Array;
    private curObs: Float32Array;
    private epReturn: Float32Array;
    private epTargets: Float32Array;
    private epSteps: Float32Array;
    private recent: { ret: number; targets: number; secs: number; crashed: boolean }[] = [];

    constructor(cfg: Partial<PPOConfig> = {}, obstacles: Obstacle[] = []) {
        this.cfg = { ...DEFAULT_CONFIG, ...cfg };
        const c = this.cfg;
        this.rng = mulberry32(c.seed);
        this.pi = new MLP([OBS_DIM, c.hidden, c.hidden, ACT_DIM], this.rng, 0.1);
        this.vf = new MLP([OBS_DIM, c.hidden, c.hidden, 1], this.rng, 1);
        this.logStd = new Float32Array(ACT_DIM).fill(-0.5);
        this.logStdGrad = new Float32Array(ACT_DIM);
        this.piOpt = new Adam(this.pi.params.length, c.lr, 0.5);
        this.vfOpt = new Adam(this.vf.params.length, c.lr, 0.5);
        this.stdOpt = new Adam(ACT_DIM, c.lr, 0.5);

        this.envs = Array.from({ length: c.nEnvs }, (_, i) => new DroneEnv(mulberry32(c.seed * 1000 + i)));
        const N = c.nEnvs * c.nSteps;
        this.obs = new Float32Array(N * OBS_DIM);
        this.act = new Float32Array(N * ACT_DIM);
        this.logp = new Float32Array(N);
        this.rew = new Float32Array(N);
        this.done = new Float32Array(N);
        this.val = new Float32Array(N);
        this.adv = new Float32Array(N);
        this.ret = new Float32Array(N);
        this.curObs = new Float32Array(c.nEnvs * OBS_DIM);
        this.epReturn = new Float32Array(c.nEnvs);
        this.epTargets = new Float32Array(c.nEnvs);
        this.epSteps = new Float32Array(c.nEnvs);
        this.setObstacles(obstacles);
        this.envs.forEach((e, i) => { e.reset(); e.observe(this.curObs, i * OBS_DIM); });
    }

    setObstacles(obstacles: Obstacle[]) {
        this.envs.forEach((e, i) => {
            if (i < this.cfg.shuffledEnvs) e.layoutTemplate = obstacles.map(o => ({ ...o }));
            else e.setObstacles(obstacles);
        });
    }

    snapshot(): PolicySnapshot {
        return { sizes: this.pi.sizes.slice(), params: this.pi.params.slice() };
    }

    private finishEpisode(i: number, crashed: boolean) {
        this.episodes++;
        this.recent.push({
            ret: this.epReturn[i],
            targets: this.epTargets[i],
            secs: this.epSteps[i] / 30,
            crashed,
        });
        if (this.recent.length > 64) this.recent.shift();
        this.epReturn[i] = 0;
        this.epTargets[i] = 0;
        this.epSteps[i] = 0;
    }

    private collect() {
        const c = this.cfg, E = c.nEnvs;
        const std = [Math.exp(this.logStd[0]), Math.exp(this.logStd[1])];
        const lastObs = new Float32Array(OBS_DIM);
        for (let t = 0; t < c.nSteps; t++) {
            const mean = this.pi.forward(this.curObs, E);
            const v = this.vf.forward(this.curObs, E);
            for (let i = 0; i < E; i++) {
                const k = t * E + i;   // time-major layout
                this.obs.set(this.curObs.subarray(i * OBS_DIM, (i + 1) * OBS_DIM), k * OBS_DIM);
                let lp = 0;
                for (let d = 0; d < ACT_DIM; d++) {
                    const z = gaussian(this.rng);
                    this.act[k * ACT_DIM + d] = mean[i * ACT_DIM + d] + std[d] * z;
                    lp += -0.5 * z * z - this.logStd[d] - 0.5 * LOG_2PI;
                }
                this.logp[k] = lp;
                this.val[k] = v[i];
            }
            for (let i = 0; i < E; i++) {
                const k = t * E + i;
                const env = this.envs[i];
                const r = env.step(this.act[k * ACT_DIM], this.act[k * ACT_DIM + 1]);
                let reward = r.reward;
                this.epReturn[i] += r.reward;
                this.epSteps[i]++;
                if (r.reachedTarget) this.epTargets[i]++;
                if (r.truncated && !r.terminal) {
                    // Out of time, not a failure: bootstrap the value of where it got to.
                    env.observe(lastObs, 0);
                    reward += c.gamma * this.vf.forward(lastObs, 1)[0];
                }
                this.rew[k] = reward;
                this.done[k] = r.terminal || r.truncated ? 1 : 0;
                if (r.terminal || r.truncated) {
                    this.finishEpisode(i, r.terminal);
                    env.reset();
                }
                env.observe(this.curObs, i * OBS_DIM);
            }
        }
        // GAE
        const lastV = this.vf.forward(this.curObs, E).slice();
        for (let i = 0; i < E; i++) {
            let gae = 0;
            let nextV = lastV[i];
            for (let t = c.nSteps - 1; t >= 0; t--) {
                const k = t * E + i;
                const nonTerm = 1 - this.done[k];
                const delta = this.rew[k] + c.gamma * nextV * nonTerm - this.val[k];
                gae = delta + c.gamma * c.lambda * nonTerm * gae;
                this.adv[k] = gae;
                this.ret[k] = gae + this.val[k];
                nextV = this.val[k];
            }
        }
        this.totalSteps += E * c.nSteps;
    }

    private train() {
        const c = this.cfg;
        const N = c.nEnvs * c.nSteps;
        // Normalize advantages
        let mu = 0;
        for (let k = 0; k < N; k++) mu += this.adv[k];
        mu /= N;
        let vs = 0;
        for (let k = 0; k < N; k++) vs += (this.adv[k] - mu) ** 2;
        const sd = Math.sqrt(vs / N) + 1e-8;
        for (let k = 0; k < N; k++) this.adv[k] = (this.adv[k] - mu) / sd;

        const idx = new Uint32Array(N);
        for (let k = 0; k < N; k++) idx[k] = k;
        const M = c.minibatch;
        const xb = new Float32Array(M * OBS_DIM);
        const dMean = new Float32Array(M * ACT_DIM);
        const dV = new Float32Array(M);

        for (let ep = 0; ep < c.epochs; ep++) {
            for (let k = N - 1; k > 0; k--) {
                const j = Math.floor(this.rng() * (k + 1));
                const tmp = idx[k]; idx[k] = idx[j]; idx[j] = tmp;
            }
            for (let start = 0; start + M <= N; start += M) {
                for (let b = 0; b < M; b++) {
                    const k = idx[start + b];
                    xb.set(this.obs.subarray(k * OBS_DIM, (k + 1) * OBS_DIM), b * OBS_DIM);
                }
                // ---- policy ----
                const mean = this.pi.forward(xb, M);
                const invVar = [Math.exp(-2 * this.logStd[0]), Math.exp(-2 * this.logStd[1])];
                this.logStdGrad.fill(0);
                for (let b = 0; b < M; b++) {
                    const k = idx[start + b];
                    let lp = 0;
                    for (let d = 0; d < ACT_DIM; d++) {
                        const diff = this.act[k * ACT_DIM + d] - mean[b * ACT_DIM + d];
                        lp += -0.5 * diff * diff * invVar[d] - this.logStd[d] - 0.5 * LOG_2PI;
                    }
                    const ratio = Math.exp(lp - this.logp[k]);
                    const A = this.adv[k];
                    // Clipped surrogate: gradient only flows when the unclipped term is active.
                    const active = A >= 0 ? ratio < 1 + c.clip : ratio > 1 - c.clip;
                    const g = active ? (-A * ratio) / M : 0; // dLoss/dlogp
                    for (let d = 0; d < ACT_DIM; d++) {
                        const diff = this.act[k * ACT_DIM + d] - mean[b * ACT_DIM + d];
                        dMean[b * ACT_DIM + d] = g * diff * invVar[d];
                        this.logStdGrad[d] += g * (diff * diff * invVar[d] - 1);
                    }
                }
                for (let d = 0; d < ACT_DIM; d++) this.logStdGrad[d] -= c.entCoef;
                this.pi.backward(dMean, M);
                this.piOpt.step(this.pi.params, this.pi.grads);
                this.stdOpt.step(this.logStd, this.logStdGrad);
                for (let d = 0; d < ACT_DIM; d++) {
                    this.logStd[d] = Math.min(0.5, Math.max(-2.5, this.logStd[d]));
                }
                // ---- value ----
                const v = this.vf.forward(xb, M);
                for (let b = 0; b < M; b++) dV[b] = (v[b] - this.ret[idx[start + b]]) / M;
                this.vf.backward(dV, M);
                this.vfOpt.step(this.vf.params, this.vf.grads);
            }
        }
    }

    // One full PPO iteration: gather experience, then learn from it.
    update(): UpdateStats {
        this.collect();
        this.train();
        this.updates++;
        const r = this.recent;
        const n = r.length || 1;
        const secs = r.reduce((s, e) => s + e.secs, 0) || 1;
        return {
            update: this.updates,
            totalSteps: this.totalSteps,
            episodes: this.episodes,
            meanReturn: r.reduce((s, e) => s + e.ret, 0) / n,
            targetsPerMin: (r.reduce((s, e) => s + e.targets, 0) / secs) * 60,
            crashRate: r.filter(e => e.crashed).length / n,
            crashesPerMin: (r.filter(e => e.crashed).length / secs) * 60,
            std: Math.exp((this.logStd[0] + this.logStd[1]) / 2),
        };
    }
}

// Run a policy snapshot on one observation without the training machinery.
export class PolicyRunner {
    private net: MLP;
    constructor(snap: PolicySnapshot) {
        this.net = new MLP(snap.sizes, Math.random);
        this.net.params.set(snap.params);
    }
    load(snap: PolicySnapshot) {
        this.net.params.set(snap.params);
    }
    act(obs: Float32Array): [number, number] {
        const out = this.net.forward(obs, 1);
        return [out[0], out[1]];
    }
}
