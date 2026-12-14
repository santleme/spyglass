// Browser entry for the invite page: draws the shared shore into the page's canvas, with the falling blocks.
import { reducedMotion } from "../../src/components/pixels";
import { drawShore, NIGHT } from "../../src/components/shore-draw";
import { tetrisRain } from "../../src/components/tetris-rain";

const canvas = document.getElementById("scene");
// With reduced motion the shore is one still frame, and nothing falls.
if (canvas instanceof HTMLCanvasElement) drawShore(canvas, NIGHT, reducedMotion() ? undefined : tetrisRain());
