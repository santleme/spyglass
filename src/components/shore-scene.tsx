"use client";

import { useEffect, useRef } from "react";
import { drawShore, LANDING } from "./shore-draw";

/** Closes the page: a lighthouse sweeps the night sea where the datasets sail. */
export function ShoreScene() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    return drawShore(canvas, LANDING);
  }, []);

  return <canvas ref={ref} className="shore-scene" aria-hidden="true" />;
}
