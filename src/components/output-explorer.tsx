"use client";

import { useState } from "react";

const FORMATS = [
  { id: "coco", name: "COCO", note: "One annotations file with boxes and masks. The default.", tree: ["images/", "annotations.json"] },
  { id: "yolo", name: "YOLO", note: "Detection labels, one text file per image.", tree: ["images/", "labels/", "data.yaml"] },
  { id: "yolo-seg", name: "YOLO-seg", note: "Segmentation labels. Keeps the largest outline of each instance.", tree: ["images/", "labels/", "data.yaml"] },
];

export function OutputExplorer() {
  const [format, setFormat] = useState(FORMATS[0]);
  return (
    <section className="wrap output" id="output">
      <div>
        <h2>A dataset, ready to check</h2>
        <p>Pick the format your training code reads. Every run also records where each image came from and what went wrong.</p>
      </div>
      <div className="terminal">
        <div className="tabs" role="group" aria-label="Output format">
          {FORMATS.map((item) => (
            <button key={item.id} type="button" aria-pressed={item === format} onClick={() => setFormat(item)}>
              {item.name}
            </button>
          ))}
        </div>
        <p className="terminal-command">--format {format.id}</p>
        <div className="screen" aria-live="polite">
          <ul>
            {[...format.tree, "manifest.json", "report.json"].map((file) => (
              <li key={`${format.id}-${file}`}>{file}</li>
            ))}
          </ul>
          <p>{format.note}</p>
        </div>
      </div>
    </section>
  );
}
