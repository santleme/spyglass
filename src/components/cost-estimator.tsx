"use client";

import { useState } from "react";
import { Typed } from "@/components/typed";

/**
 * Video is $0.10/min at 1 FPS ($6/hour), charged per processed frame; one job
 * takes at most 2,000 frames, so the slider tops out at 33 minutes
 * (public/docs/pricing.md, public/docs/limits-and-errors.md).
 */
const command = (frames: number, cost: string) => `spyglass annotate ./video.mp4 --objects "hand" \\
  --interval 1 --frames ${frames} --max-cost ${cost}`;

export function CostEstimator() {
  const [minutes, setMinutes] = useState(10);
  const frames = minutes * 60;
  const cost = (minutes * 0.1).toFixed(2);
  return (
    <section className="band" id="cost">
      <div className="wrap cost">
        <div>
          <h2>Know the most it can cost</h2>
          <p>Video is $0.10 per minute at 1 frame per second, images $2 per 1,000, and object discovery is included with annotation. You pay only for processed frames, and a job never goes over the ceiling you set.</p>
          <p className="kicker">Failed jobs and datasets with zero objects are free. Invited teams receive $20 of free processing balance, and can top up $20 more for R$99 by Pix or US$20 by card.</p>
        </div>
        <div className="meter">
          <label htmlFor="minutes">Minutes of video at 1 FPS</label>
          <output htmlFor="minutes">
            <strong>${cost}</strong> at most · {frames.toLocaleString("en-US")} frames
          </output>
          <input id="minutes" type="range" min={1} max={33} step={1} value={minutes} onChange={(event) => setMinutes(Number(event.target.value))} />
          <pre>
            <code>
              {/* The longest command holds the cell, unseen, so the slider never changes the height. */}
              <span className="meter-size" aria-hidden="true">{command(1980, "3.30")}</span>
              <span>
                <Typed text={command(frames, cost)} />
              </span>
            </code>
          </pre>
          <p className="kicker">If the video is longer than the minutes selected, frames are spaced further apart to stay within {frames.toLocaleString("en-US")}.</p>
        </div>
      </div>
    </section>
  );
}
