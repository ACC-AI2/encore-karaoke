"use client";

import { useMemo } from "react";
import { useCanvasLoop, type CanvasScene, type LoopContext } from "./use-canvas-loop";

interface Flake {
  x: number;
  y: number;
  r: number;
  speed: number;
  phase: number;
  alpha: number;
}

function makeScene(intensity: number): CanvasScene {
  let flakes: Flake[] = [];
  const spawn = (c: LoopContext, y?: number): Flake => {
    const r = 1 + Math.random() * 2.8;
    return {
      x: Math.random() * c.width,
      y: y ?? Math.random() * c.height,
      r,
      speed: 18 + r * 14,
      phase: Math.random() * Math.PI * 2,
      alpha: 0.35 + Math.random() * 0.5,
    };
  };
  const draw = (c: LoopContext) => {
    const { ctx } = c;
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.fillStyle = c.colours.ink;
    for (const f of flakes) {
      ctx.globalAlpha = f.alpha;
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  };
  return {
    init(c) {
      const count = Math.round(((c.width * c.height) / 9000) * intensity);
      flakes = Array.from({ length: Math.min(count, 260) }, () => spawn(c));
    },
    frame(c) {
      for (const f of flakes) {
        f.phase += c.dt * 0.8;
        f.y += f.speed * c.dt;
        f.x += Math.sin(f.phase) * 12 * c.dt;
        if (f.y - f.r > c.height) Object.assign(f, spawn(c, -4));
      }
      draw(c);
    },
    still: draw,
  };
}

export function Snowfall({ intensity }: { intensity: number }) {
  const scene = useMemo(() => makeScene(intensity), [intensity]);
  const ref = useCanvasLoop(scene);
  return <canvas ref={ref} aria-hidden="true" className="theme-canvas" data-animation="snowfall" />;
}
