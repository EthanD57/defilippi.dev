import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faEye, faEyeSlash, faMinus, faPause, faPlay, faPlus, faRotateRight } from '@fortawesome/free-solid-svg-icons';
import type { Project, ProjectFile, ProjectFolder } from '../projects';
import FileTree from './FileTree';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism';
import {
    ARM, DT, DroneEnv, N_RAYS, OBS_DIM, RAY_DIRS, TARGET_R, TUNING, WORLD_H, WORLD_W, type Obstacle,
} from './drone/sim.ts';
import { PolicyRunner } from './drone/ppo.ts';
import type { FromWorker, ToWorker } from './drone/trainer.worker.ts';
import LiveChart, { type ChartPoint } from './drone/LiveChart.tsx';

// A drone learns to fly from scratch, live, on whatever device is viewing the
// page. Training (PPO) runs in a Web Worker; this component runs the latest
// policy in its own copy of the simulator in real time and draws it.

const DEFAULT_OBSTACLES: Obstacle[] = [
    { x: 3.2, y: 5.5, r: 1.0 },
    { x: 7.0, y: 3.5, r: 0.8 },
];
const MAX_OBSTACLES = 5;

const PRIMARY_BTN = 'px-4 py-2.5 bg-blue-500 hover:bg-blue-600 text-white font-semibold rounded-lg transition-colors flex items-center justify-center gap-2 text-sm';
const SECONDARY_BTN = 'px-4 py-2.5 bg-gray-100 dark:bg-[#1C1A1B] hover:bg-gray-200 dark:hover:bg-[#2a2a2a] disabled:opacity-40 text-gray-700 dark:text-gray-300 font-semibold rounded-lg transition-colors flex items-center justify-center gap-2 text-sm';

const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

interface Particle { x: number; y: number; vx: number; vy: number; life: number; max: number; color: string; size: number }
interface Ring { x: number; y: number; t: number }

// ---------------------------------------------------------------------------
// Training view
// ---------------------------------------------------------------------------
function TrainView() {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const boxRef = useRef<HTMLDivElement>(null);
    const workerRef = useRef<Worker | null>(null);
    const runnerRef = useRef<PolicyRunner | null>(null);
    const envRef = useRef<DroneEnv | null>(null);
    const obstaclesRef = useRef<Obstacle[]>(DEFAULT_OBSTACLES.map(o => ({ ...o })));
    const dragRef = useRef<{ index: number; dx: number; dy: number; id: number } | null>(null);
    const hoverRef = useRef<number>(-1);
    const sensorsRef = useRef(true);
    const fxRef = useRef<{ particles: Particle[]; rings: Ring[]; trail: [number, number][]; respawnAt: number }>(
        { particles: [], rings: [], trail: [], respawnAt: 0 });

    const [history, setHistory] = useState<ChartPoint[]>([]);
    const [latest, setLatest] = useState<FromWorker['stats'] | null>(null);
    const [trainSec, setTrainSec] = useState(0);
    const [running, setRunning] = useState(true);
    const [showSensors, setShowSensors] = useState(true);
    const [obstacleCount, setObstacleCount] = useState(DEFAULT_OBSTACLES.length);
    const [touched, setTouched] = useState(false);

    const send = (m: ToWorker) => workerRef.current?.postMessage(m);
    const syncObstacles = () => {
        envRef.current?.setObstacles(obstaclesRef.current);
        send({ type: 'obstacles', obstacles: obstaclesRef.current });
        setObstacleCount(obstaclesRef.current.length);
    };

    // Spin up a fresh worker (= a brand new, untrained brain).
    const spawnWorker = useCallback(() => {
        workerRef.current?.terminate();
        runnerRef.current = null;
        const w = new Worker(new URL('./drone/trainer.worker.ts', import.meta.url), { type: 'module' });
        w.onmessage = (e: MessageEvent<FromWorker>) => {
            const { stats, params, sizes, trainMs } = e.data;
            if (runnerRef.current) runnerRef.current.load({ params, sizes });
            else runnerRef.current = new PolicyRunner({ params, sizes });
            const sec = trainMs / 1000;
            setLatest(stats);
            setTrainSec(sec);
            setHistory(h => [...h, {
                sec, score: stats.meanReturn, crashesPerMin: stats.crashesPerMin, targetsPerMin: stats.targetsPerMin,
            }]);
        };
        workerRef.current = w;
        const start: ToWorker = { type: 'start', obstacles: obstaclesRef.current, seed: (Math.random() * 1e9) | 0 };
        w.postMessage(start);
        envRef.current?.reset();
    }, []);

    useEffect(() => {
        const env = new DroneEnv();
        env.setObstacles(obstaclesRef.current);
        env.reset();
        envRef.current = env;
        spawnWorker();
        return () => workerRef.current?.terminate();
    }, [spawnWorker]);

    const newBrain = () => {
        setHistory([]);
        setLatest(null);
        setTrainSec(0);
        setRunning(true);
        spawnWorker();
    };

    useEffect(() => { sensorsRef.current = showSensors; }, [showSensors]);

    // ---- simulation + drawing loop ----
    useEffect(() => {
        const canvas = canvasRef.current!;
        const ctx = canvas.getContext('2d')!;
        let size = 0;
        const resize = () => {
            const css = canvas.clientWidth;
            const dpr = Math.min(window.devicePixelRatio || 1, 2);
            size = css;
            canvas.width = Math.round(css * dpr);
            canvas.height = Math.round(css * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        };
        resize();
        const ro = new ResizeObserver(resize);
        ro.observe(canvas);

        const obs = new Float32Array(OBS_DIM);
        let acc = 0;
        let last = performance.now();
        let raf = 0;

        const explode = (x: number, y: number) => {
            const fx = fxRef.current;
            for (let i = 0; i < 36; i++) {
                const a = Math.random() * Math.PI * 2, sp = 1 + Math.random() * 4;
                fx.particles.push({
                    x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp + 1, life: 0, max: 0.5 + Math.random() * 0.6,
                    color: i % 3 === 0 ? '#fde68a' : i % 3 === 1 ? '#fb923c' : '#94a3b8', size: 1.5 + Math.random() * 2.5,
                });
            }
        };

        const tick = (now: number) => {
            raf = requestAnimationFrame(tick);
            const env = envRef.current;
            if (!env || size === 0) return;
            const fx = fxRef.current;
            const frame = Math.min(0.1, (now - last) / 1000);
            last = now;

            // --- physics at a fixed 30 Hz, same as training ---
            acc += frame;
            while (acc >= DT) {
                acc -= DT;
                if (fx.respawnAt > 0) {
                    if (now >= fx.respawnAt) {
                        fx.respawnAt = 0;
                        const keep: [number, number] = [env.tx, env.ty];
                        env.reset();
                        env.setTarget(keep[0], keep[1]);
                        fx.trail = [];
                    }
                    continue;
                }
                env.observe(obs, 0);
                const runner = runnerRef.current;
                // Before the first training round there is no brain yet: random twitching.
                const [a0, a1] = runner ? runner.act(obs) : [Math.random() * 2 - 1, Math.random() * 2 - 1];
                const r = env.step(a0, a1);
                fx.trail.push([env.x, env.y]);
                if (fx.trail.length > 40) fx.trail.shift();
                if (r.reachedTarget) fx.rings.push({ x: env.tx, y: env.ty, t: 0 });
                if (r.terminal) {
                    explode(env.x, env.y);
                    fx.respawnAt = now + 800;
                } else if (r.truncated) {
                    env.steps = 0; // keep flying; the demo has no time limit
                }
            }

            // --- draw ---
            const k = size / WORLD_W;
            const X = (x: number) => x * k;
            const Y = (y: number) => (WORLD_H - y) * k;

            const bg = ctx.createLinearGradient(0, 0, 0, size);
            bg.addColorStop(0, '#0b1220');
            bg.addColorStop(1, '#111c33');
            ctx.fillStyle = bg;
            ctx.fillRect(0, 0, size, size);

            ctx.strokeStyle = 'rgba(148,163,184,0.06)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            for (let i = 1; i < WORLD_W; i++) {
                ctx.moveTo(X(i), 0); ctx.lineTo(X(i), size);
                ctx.moveTo(0, Y(i)); ctx.lineTo(size, Y(i));
            }
            ctx.stroke();

            // obstacles
            obstaclesRef.current.forEach((o, i) => {
                const active = dragRef.current?.index === i || hoverRef.current === i;
                const g = ctx.createRadialGradient(X(o.x - o.r * 0.35), Y(o.y + o.r * 0.35), o.r * k * 0.1, X(o.x), Y(o.y), o.r * k);
                g.addColorStop(0, active ? '#475569' : '#334155');
                g.addColorStop(1, active ? '#273449' : '#1e293b');
                ctx.fillStyle = g;
                ctx.beginPath();
                ctx.arc(X(o.x), Y(o.y), o.r * k, 0, Math.PI * 2);
                ctx.fill();
                ctx.strokeStyle = active ? '#94a3b8' : '#475569';
                ctx.lineWidth = active ? 2 : 1.5;
                ctx.stroke();
                // grip dots so they look draggable
                ctx.fillStyle = 'rgba(148,163,184,0.45)';
                for (let d = -1; d <= 1; d++) {
                    ctx.beginPath();
                    ctx.arc(X(o.x) + d * 6, Y(o.y), 1.6, 0, Math.PI * 2);
                    ctx.fill();
                }
            });

            // target
            const pulse = 0.5 + 0.5 * Math.sin(now / 250);
            ctx.strokeStyle = `rgba(250,204,21,${0.35 + 0.35 * pulse})`;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(X(env.tx), Y(env.ty), TARGET_R * k, 0, Math.PI * 2);
            ctx.stroke();
            ctx.fillStyle = 'rgba(250,204,21,0.08)';
            ctx.fill();
            if (env.hold > 0) {
                ctx.strokeStyle = '#facc15';
                ctx.lineWidth = 3;
                ctx.beginPath();
                ctx.arc(X(env.tx), Y(env.ty), TARGET_R * k + 4, -Math.PI / 2, -Math.PI / 2 + (env.hold / TUNING.holdTime) * Math.PI * 2);
                ctx.stroke();
            }
            ctx.fillStyle = '#facc15';
            ctx.beginPath();
            ctx.arc(X(env.tx), Y(env.ty), 3, 0, Math.PI * 2);
            ctx.fill();

            // "target reached" rings
            fx.rings = fx.rings.filter(r => (r.t += frame) < 0.6);
            for (const r of fx.rings) {
                ctx.strokeStyle = `rgba(250,204,21,${1 - r.t / 0.6})`;
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.arc(X(r.x), Y(r.y), (TARGET_R + r.t * 2) * k, 0, Math.PI * 2);
                ctx.stroke();
            }

            const alive = fx.respawnAt === 0;
            if (alive) {
                // trail
                for (let i = 1; i < fx.trail.length; i++) {
                    ctx.strokeStyle = `rgba(96,165,250,${(i / fx.trail.length) * 0.35})`;
                    ctx.lineWidth = 2;
                    ctx.beginPath();
                    ctx.moveTo(X(fx.trail[i - 1][0]), Y(fx.trail[i - 1][1]));
                    ctx.lineTo(X(fx.trail[i][0]), Y(fx.trail[i][1]));
                    ctx.stroke();
                }

                // the planner's route (the network gets its direction as a hint)
                if (sensorsRef.current) {
                    const pts = env.routePoints();
                    ctx.save();
                    ctx.setLineDash([4, 5]);
                    ctx.strokeStyle = 'rgba(250,204,21,0.35)';
                    ctx.lineWidth = 1.5;
                    ctx.beginPath();
                    pts.forEach(([px, py], i) => (i ? ctx.lineTo(X(px), Y(py)) : ctx.moveTo(X(px), Y(py))));
                    ctx.stroke();
                    ctx.restore();
                }

                // sensors: what the network actually "sees"
                if (sensorsRef.current) {
                    for (let i = 0; i < N_RAYS; i++) {
                        const d = env.rays[i];
                        const close = 1 - d / 3;
                        const hx = env.x + RAY_DIRS.dx[i] * d, hy = env.y + RAY_DIRS.dy[i] * d;
                        ctx.strokeStyle = close > 0.01 ? `rgba(244,114,182,${0.15 + 0.55 * close})` : 'rgba(56,189,248,0.07)';
                        ctx.lineWidth = 1;
                        ctx.beginPath();
                        ctx.moveTo(X(env.x), Y(env.y));
                        ctx.lineTo(X(hx), Y(hy));
                        ctx.stroke();
                        if (close > 0.01) {
                            ctx.fillStyle = `rgba(244,114,182,${0.4 + 0.6 * close})`;
                            ctx.beginPath();
                            ctx.arc(X(hx), Y(hy), 2.5, 0, Math.PI * 2);
                            ctx.fill();
                        }
                    }
                }

                // drone
                ctx.save();
                ctx.translate(X(env.x), Y(env.y));
                ctx.rotate(-env.th);
                const arm = ARM * k;
                const flame = (side: number, t: number) => {
                    const len = 4 + t * 22;
                    const fg = ctx.createLinearGradient(0, 3, 0, 3 + len);
                    fg.addColorStop(0, 'rgba(253,224,71,0.95)');
                    fg.addColorStop(0.4, 'rgba(251,146,60,0.75)');
                    fg.addColorStop(1, 'rgba(239,68,68,0)');
                    ctx.fillStyle = fg;
                    ctx.beginPath();
                    ctx.moveTo(side * arm - 4, 3);
                    ctx.quadraticCurveTo(side * arm, 3 + len * (1.1 + Math.random() * 0.15), side * arm + 4, 3);
                    ctx.fill();
                };
                flame(-1, env.thrustL);
                flame(1, env.thrustR);
                ctx.strokeStyle = '#cbd5e1';
                ctx.lineWidth = 3;
                ctx.lineCap = 'round';
                ctx.beginPath();
                ctx.moveTo(-arm, 0);
                ctx.lineTo(arm, 0);
                ctx.stroke();
                for (const s of [-1, 1]) {
                    ctx.fillStyle = '#e2e8f0';
                    ctx.fillRect(s * arm - 5, -5, 10, 6);
                    ctx.fillStyle = 'rgba(226,232,240,0.55)';
                    ctx.fillRect(s * arm - 9, -8, 18, 2);
                }
                ctx.fillStyle = '#60a5fa';
                ctx.beginPath();
                ctx.roundRect(-8, -6, 16, 10, 4);
                ctx.fill();
                ctx.fillStyle = '#dbeafe';
                ctx.fillRect(-3, -3, 6, 3);
                ctx.restore();
            }

            // explosion particles
            fx.particles = fx.particles.filter(p => (p.life += frame) < p.max);
            for (const p of fx.particles) {
                p.vy -= 6 * frame;
                p.x += p.vx * frame;
                p.y += p.vy * frame;
                ctx.globalAlpha = 1 - p.life / p.max;
                ctx.fillStyle = p.color;
                ctx.beginPath();
                ctx.arc(X(p.x), Y(p.y), p.size, 0, Math.PI * 2);
                ctx.fill();
            }
            ctx.globalAlpha = 1;
        };
        raf = requestAnimationFrame(tick);
        return () => { cancelAnimationFrame(raf); ro.disconnect(); };
    }, []);

    // ---- pointer: drag obstacles, tap to place the target ----
    const toWorld = (e: ReactPointerEvent<HTMLCanvasElement>): [number, number] => {
        const rect = e.currentTarget.getBoundingClientRect();
        return [((e.clientX - rect.left) / rect.width) * WORLD_W, (1 - (e.clientY - rect.top) / rect.height) * WORLD_H];
    };
    const hitObstacle = (x: number, y: number) =>
        obstaclesRef.current.findIndex(o => Math.hypot(x - o.x, y - o.y) < o.r + 0.25);

    const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
        const [x, y] = toWorld(e);
        setTouched(true);
        const i = hitObstacle(x, y);
        if (i >= 0) {
            const o = obstaclesRef.current[i];
            dragRef.current = { index: i, dx: o.x - x, dy: o.y - y, id: e.pointerId };
            e.currentTarget.setPointerCapture(e.pointerId);
            return;
        }
        const env = envRef.current;
        if (env && env.clearance(x, y) > 0.5) env.setTarget(x, y);
    };
    const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
        const [x, y] = toWorld(e);
        const d = dragRef.current;
        if (!d) {
            hoverRef.current = hitObstacle(x, y);
            e.currentTarget.style.cursor = hoverRef.current >= 0 ? 'grab' : 'crosshair';
            return;
        }
        e.currentTarget.style.cursor = 'grabbing';
        const o = obstaclesRef.current[d.index];
        o.x = Math.min(WORLD_W - o.r * 0.5, Math.max(o.r * 0.5, x + d.dx));
        o.y = Math.min(WORLD_H - o.r * 0.5, Math.max(o.r * 0.5, y + d.dy));
        envRef.current?.setObstacles(obstaclesRef.current);
    };
    const onPointerUp = () => {
        if (dragRef.current) {
            dragRef.current = null;
            syncObstacles();
        }
    };

    const addObstacle = () => {
        if (obstaclesRef.current.length >= MAX_OBSTACLES) return;
        const env = envRef.current!;
        const r = 0.6 + Math.random() * 0.4;
        for (let i = 0; i < 100; i++) {
            const x = 1.5 + Math.random() * (WORLD_W - 3), y = 1.5 + Math.random() * (WORLD_H - 3);
            const clearOfDrone = Math.hypot(x - env.x, y - env.y) > r + 1.2;
            if (clearOfDrone && env.clearance(x, y) > r + 0.6) {
                obstaclesRef.current.push({ x, y, r });
                break;
            }
        }
        syncObstacles();
    };
    const removeObstacle = () => {
        obstaclesRef.current.pop();
        syncObstacles();
    };
    const togglePause = () => {
        send({ type: running ? 'pause' : 'resume' });
        setRunning(!running);
    };

    const flownHours = latest ? latest.totalSteps * DT / 3600 : 0;
    const phase = !latest ? 'Waking up…'
        : latest.update < 15 ? 'Flailing around'
        : latest.crashesPerMin > 3 ? 'Learning not to crash'
        : latest.targetsPerMin < 6 ? 'Learning to steer'
        : 'Getting good';

    return (
        <div className="flex flex-col lg:flex-row gap-4 lg:gap-6 p-2 md:p-4">
            {/* Arena */}
            <div ref={boxRef} className="lg:flex-1 flex justify-center">
                <div className="relative w-full max-w-[min(36rem,calc(85vh-9rem))]">
                    <canvas
                        ref={canvasRef}
                        className="w-full aspect-square rounded-2xl touch-none block"
                        onPointerDown={onPointerDown}
                        onPointerMove={onPointerMove}
                        onPointerUp={onPointerUp}
                        onPointerCancel={onPointerUp}
                    />
                    <div className="absolute top-3 left-3 flex items-center gap-2 px-2.5 py-1 rounded-full bg-black/40 backdrop-blur text-[11px] text-white/90 pointer-events-none">
                        <span className={`h-1.5 w-1.5 rounded-full ${running ? 'bg-emerald-400 animate-pulse' : 'bg-gray-400'}`}/>
                        <span className="tabular-nums">
                            {running ? 'Training on your device' : 'Paused'} · brain v{latest?.update ?? 0}
                        </span>
                    </div>
                    {!touched && (
                        <div className="absolute bottom-3 inset-x-0 flex justify-center pointer-events-none">
                            <span className="px-3 py-1.5 rounded-full bg-black/45 backdrop-blur text-xs text-white/90">
                                Drag the obstacles · tap to move the target
                            </span>
                        </div>
                    )}
                </div>
            </div>

            {/* Panel */}
            <div className="lg:w-[22rem] shrink-0 flex flex-col gap-4">
                <div>
                    <p className="text-xs uppercase tracking-wider text-[#86868b] font-semibold">Status</p>
                    <p className="text-2xl font-semibold tracking-tight">{phase}</p>
                </div>

                <div className="grid grid-cols-2 gap-2">
                    {[
                        ['Training time', fmtTime(trainSec)],
                        ['Practice flown', flownHours < 1 ? `${Math.round(flownHours * 60)} min` : `${flownHours.toFixed(1)} hrs`],
                        ['Crashes / min', latest ? latest.crashesPerMin.toFixed(1) : '–'],
                        ['Targets / min', latest ? latest.targetsPerMin.toFixed(1) : '–'],
                    ].map(([label, value]) => (
                        <div key={label} className="rounded-xl bg-gray-50 dark:bg-[#151415] px-3 py-2.5">
                            <p className="text-[11px] text-[#86868b]">{label}</p>
                            <p className="text-lg font-semibold tabular-nums">{value}</p>
                        </div>
                    ))}
                </div>

                <div className="rounded-xl bg-gray-50 dark:bg-[#151415] p-3">
                    <p className="text-sm font-semibold mb-1">Average score per flight</p>
                    <LiveChart data={history}/>
                </div>

                <div className="grid grid-cols-2 gap-2">
                    <button onClick={togglePause} className={PRIMARY_BTN}>
                        <FontAwesomeIcon icon={running ? faPause : faPlay}/> {running ? 'Pause' : 'Resume'}
                    </button>
                    <button onClick={newBrain} className={SECONDARY_BTN}>
                        <FontAwesomeIcon icon={faRotateRight}/> New brain
                    </button>
                    <button onClick={addObstacle} disabled={obstacleCount >= MAX_OBSTACLES} className={SECONDARY_BTN}>
                        <FontAwesomeIcon icon={faPlus}/> Obstacle
                    </button>
                    <button onClick={removeObstacle} disabled={obstacleCount === 0} className={SECONDARY_BTN}>
                        <FontAwesomeIcon icon={faMinus}/> Obstacle
                    </button>
                    <button onClick={() => setShowSensors(s => !s)} className={`${SECONDARY_BTN} col-span-2`}>
                        <FontAwesomeIcon icon={showSensors ? faEyeSlash : faEye}/> {showSensors ? 'Hide' : 'Show'} sensors & route
                    </button>
                </div>

                <div className="text-sm text-[#86868b] space-y-2 leading-relaxed">
                    <p>
                        This drone starts with a random brain. A small neural network learns to fly it with
                        <span className="text-[#1d1d1f] dark:text-[#f5f5f7]"> PPO</span>, the same reinforcement-learning
                        algorithm used to train robots, running right here in your browser. No server, no pre-trained model.
                    </p>
                    <p>
                        16 drones practice in the background, much faster than real time, and half of them get a
                        freshly shuffled room every flight so it can't just memorise yours. The one you see flies with
                        the latest brain.
                    </p>
                    <p>
                        It sees what a real drone would: its own motion, where the target is, 16 pink distance
                        sensors, and the dashed route from a path planner (Dijkstra) telling it which way around
                        obstacles is shortest. The network still has to learn all the actual flying: tilting, braking,
                        holding steady and not clipping anything. Move an obstacle and watch it cope.
                    </p>
                </div>
            </div>
        </div>
    );
}

// ---------------------------------------------------------------------------
// Modal (Source Code / Train tabs)
// ---------------------------------------------------------------------------
function findFirstFile(items: (ProjectFile | ProjectFolder)[]): ProjectFile | null {
    for (const item of items) {
        if (item.type === 'file') return item;
        const found = findFirstFile(item.children);
        if (found) return found;
    }
    return null;
}

function flattenFiles(items: (ProjectFile | ProjectFolder)[], prefix = ''): { file: ProjectFile; path: string }[] {
    const result: { file: ProjectFile; path: string }[] = [];
    for (const item of items) {
        if (item.type === 'file') result.push({ file: item, path: prefix + item.name });
        else result.push(...flattenFiles(item.children, prefix + item.name + '/'));
    }
    return result;
}

export default function DroneTrainerModal({ project }: { project: Project }) {
    const [activeTab, setActiveTab] = useState<'code' | 'train'>('train');
    const [selectedFile, setSelectedFile] = useState<ProjectFile | null>(() => findFirstFile(project.files));
    const flatFiles = flattenFiles(project.files);
    const selectedPath = selectedFile ? flatFiles.find(f => f.file === selectedFile)?.path ?? selectedFile.name : '';
    const tabClass = (tab: typeof activeTab) =>
        `px-3 sm:px-6 py-1.5 rounded-lg text-sm transition-all ${activeTab === tab ? 'bg-white dark:bg-gray-600 shadow-sm' : 'opacity-50'}`;

    return (
        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col p-2 bg-white dark:bg-[#0D0C0C] rounded-xl overflow-x-hidden">
            <div className="flex justify-center p-2">
                <div className="flex bg-gray-100 dark:bg-[#1C1A1B] p-1 rounded-xl">
                    <button onClick={() => setActiveTab('code')} className={tabClass('code')}>Source Code</button>
                    <button onClick={() => setActiveTab('train')} className={tabClass('train')}>Train</button>
                </div>
            </div>

            {/* Training keeps running while you read the code. */}
            <div className={activeTab === 'train' ? '' : 'hidden'}>
                <TrainView/>
            </div>

            {activeTab === 'code' && (
                <div className="flex flex-col md:flex-row h-full">
                    <div className="md:hidden px-3 py-2 border-b border-gray-200 dark:border-[#1C1A1B] bg-gray-50 dark:bg-[#0D0C0C]">
                        <select
                            value={selectedPath}
                            onChange={(e) => {
                                const match = flatFiles.find(f => f.path === e.target.value);
                                if (match) setSelectedFile(match.file);
                            }}
                            className="w-full px-3 py-2 rounded-lg border border-gray-200 dark:border-[#1C1A1B] bg-white dark:bg-[#1C1A1B] text-sm text-gray-900 dark:text-white"
                        >
                            {flatFiles.map(({ path }) => <option key={path} value={path}>{path}</option>)}
                        </select>
                    </div>
                    <aside className="hidden md:flex flex-col w-max shrink-0 border-r border-gray-100 dark:border-[#1C1A1B] bg-gray-50/50 dark:bg-[#0D0C0C] p-4 overflow-y-auto">
                        <h4 className="text-[11px] font-bold text-gray-400 uppercase tracking-wider mb-3">Files</h4>
                        <FileTree items={project.files} onFileClick={(file) => setSelectedFile(file)} selectedFile={selectedFile?.name ?? null}/>
                    </aside>
                    <main className="flex-1 min-w-0 flex flex-col bg-white dark:bg-[#0D0C0C] overflow-hidden">
                        <div className="flex overflow-auto bg-[#282c34] rounded-xl m-2">
                            <div style={{ width: 'max-content', minWidth: '100%', paddingRight: '12px', boxSizing: 'border-box' }}>
                                <SyntaxHighlighter
                                    language={selectedFile?.language || 'tsx'}
                                    style={oneDark}
                                    customStyle={{ margin: 0, padding: '24px', fontSize: '14px', lineHeight: '1.5', backgroundColor: 'transparent', overflow: 'visible', minHeight: '100%' }}
                                >
                                    {selectedFile?.content || ''}
                                </SyntaxHighlighter>
                            </div>
                        </div>
                    </main>
                </div>
            )}
        </div>
    );
}
