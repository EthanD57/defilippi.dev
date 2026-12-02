import { useEffect, useRef, useState, type PointerEvent } from 'react';

export interface ChartPoint {
    sec: number;          // seconds of training
    score: number;        // average score per flight
    crashesPerMin: number;
    targetsPerMin: number;
}

const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// Rounded tick step (1, 2, 5 x 10^n) giving roughly `count` ticks.
function niceStep(span: number, count: number): number {
    const raw = span / Math.max(1, count);
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const n = raw / mag;
    return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
}

// Single-series line chart with a crosshair tooltip. One hue, 2px line,
// 10% area wash, hairline grid. Sized to its container in real pixels so
// text never stretches.
export default function LiveChart({ data }: { data: ChartPoint[] }) {
    const wrapRef = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(320);
    const [hover, setHover] = useState<number | null>(null);
    const height = 150;

    useEffect(() => {
        const el = wrapRef.current;
        if (!el) return;
        const ro = new ResizeObserver(([e]) => setWidth(Math.max(200, e.contentRect.width)));
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    const pad = { l: 34, r: 10, t: 10, b: 22 };
    const iw = width - pad.l - pad.r, ih = height - pad.t - pad.b;

    if (data.length < 2) {
        return (
            <div ref={wrapRef} className="h-[150px] flex items-center justify-center text-sm text-[#86868b]">
                The curve appears after the first couple of training rounds…
            </div>
        );
    }

    const xMax = Math.max(10, data[data.length - 1].sec);
    let yMin = Math.min(0, ...data.map(d => d.score));
    let yMax = Math.max(10, ...data.map(d => d.score));
    const step = niceStep(yMax - yMin, 3);
    yMin = Math.floor(yMin / step) * step;
    yMax = Math.ceil(yMax / step) * step;
    const yTicks: number[] = [];
    for (let v = yMin; v <= yMax + 1e-9; v += step) yTicks.push(v);
    const xStep = niceStep(xMax, Math.max(2, Math.floor(iw / 70)));
    const xTicks: number[] = [];
    for (let v = 0; v <= xMax + 1e-9; v += xStep) xTicks.push(v);

    const sx = (s: number) => pad.l + (s / xMax) * iw;
    const sy = (v: number) => pad.t + (1 - (v - yMin) / (yMax - yMin)) * ih;

    const line = data.map((d, i) => `${i ? 'L' : 'M'}${sx(d.sec).toFixed(1)},${sy(d.score).toFixed(1)}`).join('');
    const base = sy(Math.max(yMin, Math.min(yMax, 0)));
    const area = `${line}L${sx(data[data.length - 1].sec).toFixed(1)},${base}L${sx(data[0].sec).toFixed(1)},${base}Z`;

    const onMove = (e: PointerEvent<SVGSVGElement>) => {
        const rect = e.currentTarget.getBoundingClientRect();
        const s = ((e.clientX - rect.left - pad.l) / iw) * xMax;
        let best = 0;
        for (let i = 1; i < data.length; i++) {
            if (Math.abs(data[i].sec - s) < Math.abs(data[best].sec - s)) best = i;
        }
        setHover(best);
    };

    const h = hover !== null && hover < data.length ? data[hover] : null;

    return (
        <div ref={wrapRef} className="relative">
            <svg
                width={width} height={height}
                className="block touch-pan-y select-none"
                onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setHover(null)}
                role="img" aria-label="Average score per flight over training time"
            >
                {yTicks.map(v => (
                    <g key={v}>
                        <line x1={pad.l} x2={width - pad.r} y1={sy(v)} y2={sy(v)}
                              className={v === 0 ? 'stroke-gray-300 dark:stroke-[#3a3a3c]' : 'stroke-gray-100 dark:stroke-[#262628]'} strokeWidth={1}/>
                        <text x={pad.l - 6} y={sy(v)} dy="0.32em" textAnchor="end"
                              className="fill-[#86868b] text-[10px] tabular-nums">{Math.round(v)}</text>
                    </g>
                ))}
                {xTicks.map(v => (
                    <text key={v} x={sx(v)} y={height - 6} textAnchor="middle"
                          className="fill-[#86868b] text-[10px] tabular-nums">{fmtTime(v)}</text>
                ))}
                <path d={area} className="fill-[#257de0]/10 dark:fill-[#338ced]/10"/>
                <path d={line} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round"
                      className="stroke-[#257de0] dark:stroke-[#338ced]"/>
                {h && (
                    <g pointerEvents="none">
                        <line x1={sx(h.sec)} x2={sx(h.sec)} y1={pad.t} y2={pad.t + ih}
                              className="stroke-gray-300 dark:stroke-[#48484a]" strokeWidth={1}/>
                        <circle cx={sx(h.sec)} cy={sy(h.score)} r={5} strokeWidth={2}
                                className="fill-[#257de0] dark:fill-[#338ced] stroke-white dark:stroke-[#0D0C0C]"/>
                    </g>
                )}
            </svg>
            {h && (
                <div
                    className="absolute top-0 pointer-events-none px-3 py-2 rounded-lg text-xs shadow-lg bg-white dark:bg-[#1C1A1B] border border-gray-100 dark:border-[#2a2a2c] whitespace-nowrap"
                    style={{
                        left: Math.min(Math.max(sx(h.sec) - 70, 0), width - 150),
                    }}
                >
                    <div className="font-semibold mb-0.5">{fmtTime(h.sec)} of training</div>
                    <div className="text-[#86868b] tabular-nums">Score {h.score.toFixed(1)}</div>
                    <div className="text-[#86868b] tabular-nums">{h.crashesPerMin.toFixed(1)} crashes / min</div>
                    <div className="text-[#86868b] tabular-nums">{h.targetsPerMin.toFixed(1)} targets / min</div>
                </div>
            )}
            {/* Same data for screen readers */}
            <table className="sr-only">
                <caption>Average score per flight over training time</caption>
                <thead><tr><th>Training time</th><th>Score</th><th>Crashes per minute</th><th>Targets per minute</th></tr></thead>
                <tbody>
                    {data.filter((_, i) => i % Math.ceil(data.length / 20) === 0).map(d => (
                        <tr key={d.sec}><td>{fmtTime(d.sec)}</td><td>{d.score.toFixed(1)}</td>
                            <td>{d.crashesPerMin.toFixed(1)}</td><td>{d.targetsPerMin.toFixed(1)}</td></tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}
