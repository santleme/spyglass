import Link from "next/link";
import { Benchmark } from "@/components/benchmark";
import { BetaBanner } from "@/components/beta-banner";
import { Definition } from "@/components/definition";
import { FlowScene, type Step } from "@/components/flow-scene";
import { FrameDemo } from "@/components/frame-demo";
import { CopyButton } from "@/components/copy-button";
import { CostEstimator } from "@/components/cost-estimator";
import { OutputExplorer } from "@/components/output-explorer";
import { HeroScene } from "@/components/hero-scene";
import { Opening } from "@/components/opening";
import { ShoreScene } from "@/components/shore-scene";
import { SiteFooter } from "@/components/site-footer";
import { Why } from "@/components/why";

// Public on purpose: it is in the mail link.
const CONTACT = process.env.NEXT_PUBLIC_CONTACT_EMAIL ?? "";

const MAILTO = `mailto:${CONTACT}?subject=${encodeURIComponent("Spyglass beta access")}&body=${encodeURIComponent("Name:\nOrganization:\nWhat do you want to annotate?\n")}`;

const AGENT_PROMPT = "Read https://spyglass-roan.vercel.app/skill.md and help me set up Spyglass.";
const COMMAND = 'spyglass annotate ./video.mp4 --objects "hand" --max-credits 100';
const LD = {
  "@context": "https://schema.org", "@type": "SoftwareApplication", name: "Spyglass", url: "https://spyglass-roan.vercel.app",
  applicationCategory: "DeveloperApplication", operatingSystem: "Linux, macOS, Windows",
  description: "Turn images and video into labeled computer vision datasets by naming what to find. Private beta.",
};

const STEPS: { step: Step; title: string; text: string }[] = [
  { step: "record", title: "Point it at your footage", text: "Images, a folder or hours of video, as they are." },
  { step: "structure", title: "Say what to find", text: "Name up to ten things in plain words. Frames are sampled across the whole video." },
  { step: "review", title: "Check and train", text: "SAM 3 proposes boxes and masks. Review them, then train." },
];

function Logo({ describedBy }: { describedBy: string }) {
  return (
    <a className="logo" href="#top" aria-describedby={describedBy}>
      <svg viewBox="0 0 30 20" width="42" height="28" aria-hidden="true">
        <path fill="currentColor" d="M10.5 0h9v9h-9zM21 0h9v9h-9zM0 10.5h9v9H0zM10.5 10.5h9v9h-9z" />
      </svg>
      spyglass
    </a>
  );
}

export default function Home() {
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(LD) }} />
      <Opening />
      <main id="top">
        <section className="hero">
          <HeroScene />
          <div className="wrap">
            <header>
              <Definition id="define-top">
                <Logo describedBy="define-top" />
              </Definition>
              <nav>
                <Link href="/docs">Docs</Link>
                <a className="button" href="#demo">
                  Request access
                </a>
              </nav>
            </header>
            <h1>Name what to find. Get a labeled dataset.</h1>
            <p>Spyglass turns your images and video into boxes and masks in COCO or YOLO. You run it from a terminal, or your agent does.</p>
            <div className="command">
              <code>$ {COMMAND}</code>
              <CopyButton text={COMMAND} label="Copy" />
            </div>
            <a className="hero-cta" href="#demo">
              Request access ▷
            </a>
            <p className="hero-note">Private beta, by invitation. No payments yet.</p>
          </div>
        </section>

        <BetaBanner />

        <section className="wrap flow" id="how">
          {STEPS.map((item) => (
            <article key={item.step}>
              <FlowScene step={item.step} />
              <h2>{item.title}</h2>
              <p>{item.text}</p>
            </article>
          ))}
        </section>

        <OutputExplorer />

        <section className="wrap cli" id="cli">
          <h2>Let your agent do the labeling</h2>
          <p>Give it this one line. It reads the instructions, sets up the command and asks before spending credits.</p>
          <p className="agent">
            <code>{AGENT_PROMPT}</code>
            <CopyButton text={AGENT_PROMPT} />
          </p>
          <pre>
            <code>{`$ spyglass annotate ./video.mp4 --objects "hand,screwdriver" \\
    --frames 200 --format yolo-seg --max-credits 200`}</code>
          </pre>
          <p>
            <Link href="/docs/cli-reference">Commands</Link> · <a href="/skill.md">Agent skill</a> ·{" "}
            <a href="/llms.txt">llms.txt</a>
          </p>
        </section>

        <section className="wrap curate">
          <h2>Less footage, better labels</h2>
          <p>Video repeats itself. Sample it, drop near duplicates, and spend credits on frames that differ.</p>
          <FrameDemo />
        </section>

        <CostEstimator />

        <Benchmark />

        <Why />

        <section className="demo" id="demo">
          <div className="wrap">
            <h2>Join the private beta</h2>
            <p>Access is by invitation. Tell us what you record and what you need labeled, and we will reply with a link and credits.</p>
            {CONTACT ? (
              <a className="mail" href={MAILTO}>
                Email us for access →
              </a>
            ) : (
              <p>Access requests are closed for now.</p>
            )}
          </div>
          <ShoreScene />
        </section>
      </main>
      <SiteFooter logo={<Logo describedBy="define-footer" />} />
    </>
  );
}
