"use client";

import { useMemo } from "react";
import { useCanvasLoop, type CanvasScene, type LoopContext } from "./use-canvas-loop";

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  colour: string;
}

function makeScene(intensity: number): CanvasScene {
  let sparks: Spark[] = [];
  let untilNext = 0.4;
  const burst = (c: LoopContext, x: number, y: number) => {
    const palette = [c.colours.accent, c.colours.spotlight, c.colours.ink];
    const colour = palette[Math.floor(Math.random() * palette.length)];
    const n = 34 + Math.floor(Math.random() * 18);
    const power = 70 + Math.random() * 70;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.2;
      const v = power * (0.6 + Math.random() * 0.4);
      sparks.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 1, colour });
    }
  };
  return {
    init(c) {
      sparks = [];
      c.ctx.fillStyle = c.colours.bg;
      c.ctx.fillRect(0, 0, c.width, c.height);
    },
    frame(c) {
      const { ctx } = c;
      // Fade the previous frame toward the background: cheap trails.
      ctx.globalAlpha = 0.22;
      ctx.fillStyle = c.colours.bg;
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.globalAlpha = 1;

      untilNext -= c.dt;
      if (untilNext <= 0 && sparks.length < 600) {
        burst(c, c.width * (0.08 + Math.random() * 0.84), c.height * (0.1 + Math.random() * 0.45));
        untilNext = (0.9 + Math.random() * 1.6) / Math.max(intensity, 0.1);
      }
      const next: Spark[] = [];
      for (const s of sparks) {
        s.vy += 60 * c.dt;
        s.vx *= 0.985;
        s.vy *= 0.985;
        s.x += s.vx * c.dt;
        s.y += s.vy * c.dt;
        s.life -= c.dt * 0.7;
        if (s.life <= 0) continue;
        ctx.globalAlpha = Math.min(1, s.life * 1.4);
        ctx.fillStyle = s.colour;
        ctx.fillRect(s.x, s.y, 2.2, 2.2);
        next.push(s);
      }
      ctx.globalAlpha = 1;
      sparks = next;
    },
    still(c) {
      // A few fixed gold points instead of motion.
      c.ctx.fillStyle = c.colours.bg;
      c.ctx.fillRect(0, 0, c.width, c.height);
      c.ctx.fillStyle = c.colours.accent;
      for (let i = 0; i < 60; i++) {
        c.ctx.globalAlpha = 0.25 + ((i * 37) % 50) / 100;
        c.ctx.fillRect(
          (((i * 997) % 1000) / 1000) * c.width,
          (((i * 613) % 500) / 1000) * c.height,
          2,
          2,
        );
      }
      c.ctx.globalAlpha = 1;
    },
  };
}

export function Fireworks({ intensity }: { intensity: number }) {
  const scene = useMemo(() => makeScene(intensity), [intensity]);
  const ref = useCanvasLoop(scene);
  return (
    <canvas ref={ref} aria-hidden="true" className="theme-canvas" data-animation="fireworks" />
  );
}
