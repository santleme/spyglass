"use client";

import { useState } from "react";

/** 1 credit is 1 image, and a job takes at most 2,000 (public/docs/limits-and-errors.md). */
export function CostEstimator() {
  const [images, setImages] = useState(200);
  return (
    <section className="band" id="cost">
      <div className="wrap cost">
        <div>
          <h2>Know the most it can cost</h2>
          <p>One credit is one labeled image. You set the ceiling, and a job never goes over it.</p>
          <p className="kicker">Failed jobs are free. There are no payments yet: invited teams receive credits.</p>
        </div>
        <div className="meter">
          <label htmlFor="images">Images in this job</label>
          <output htmlFor="images">
            <strong>{images}</strong> credits at most
          </output>
          <input id="images" type="range" min={10} max={2000} step={10} value={images} onChange={(event) => setImages(Number(event.target.value))} />
          <pre>
            <code>{`spyglass annotate ./video.mp4 --objects "hand" \\
  --frames ${images} --max-credits ${images}`}</code>
          </pre>
        </div>
      </div>
    </section>
  );
}
