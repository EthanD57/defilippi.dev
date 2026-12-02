// Runs PPO training off the main thread so the page stays smooth.
// After every update it posts stats plus a copy of the policy weights,
// which the page loads into the drone you're watching.

import { PPOTrainer } from './ppo.ts';
import type { Obstacle } from './sim.ts';

export type ToWorker =
    | { type: 'start'; obstacles: Obstacle[]; seed: number }
    | { type: 'obstacles'; obstacles: Obstacle[] }
    | { type: 'pause' }
    | { type: 'resume' };

export type FromWorker = {
    type: 'update';
    stats: ReturnType<PPOTrainer['update']>;
    params: Float32Array;
    sizes: number[];
    trainMs: number;
};

let trainer: PPOTrainer | null = null;
let running = false;
let scheduled = false;
let trainMs = 0;

function loop() {
    scheduled = false;
    if (!trainer || !running) return;
    const t0 = performance.now();
    const stats = trainer.update();
    trainMs += performance.now() - t0;
    const snap = trainer.snapshot();
    const msg: FromWorker = { type: 'update', stats, params: snap.params, sizes: snap.sizes, trainMs };
    postMessage(msg, { transfer: [snap.params.buffer] });
    schedule();
}

// Yield between updates so incoming messages (pause, moved obstacles) land.
function schedule() {
    if (scheduled || !running) return;
    scheduled = true;
    setTimeout(loop, 0);
}

onmessage = (e: MessageEvent<ToWorker>) => {
    const m = e.data;
    if (m.type === 'start') {
        trainer = new PPOTrainer({ seed: m.seed }, m.obstacles);
        trainMs = 0;
        running = true;
        schedule();
    } else if (m.type === 'obstacles') {
        trainer?.setObstacles(m.obstacles);
    } else if (m.type === 'pause') {
        running = false;
    } else if (m.type === 'resume') {
        running = true;
        schedule();
    }
};
