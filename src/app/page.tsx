import Link from "next/link";
import { Benchmark } from "@/components/benchmark";
import { ConceptBenchmark } from "@/components/concept-benchmark";
import { BetaBanner } from "@/components/beta-banner";
import { Definition } from "@/components/definition";
import { FlowScene, type Step } from "@/components/flow-scene";
import { FrameDemo } from "@/components/frame-demo";
import { CopyButton } from "@/components/copy-button";
import { CostEstimator } from "@/components/cost-estimator";
import { OutputExplorer } from "@/components/output-explorer";
import { HeroScene } from "@/components/hero-scene";
import { InstallTabs } from "@/components/install-tabs";
import { LogoMark } from "@/components/logo-mark";
import { Opening } from "@/components/opening";
import { ShoreEdge } from "@/components/shore-edge";
import { ShoreScene } from "@/components/shore-scene";
import { SiteFooter } from "@/components/site-footer";
import { Typed } from "@/components/typed";
import { Why } from "@/components/why";

// Public on purpose: it is in the mail link.
const CONTACT = process.env.NEXT_PUBLIC_CONTACT_EMAIL || "coimbra@spyglass.run";

const MAILTO = `mailto:${CONTACT}?subject=${encodeURIComponent("spyglass beta access")}&body=${encodeURIComponent("Name:\nOrganization:\nWhat do you want to annotate?\n")}`;

const AGENT_PROMPT = "Read https://spyglass.run/skill.md and help me set up spyglass.";
const LD = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization", "@id": "https://spyglass.run/#organization",
      name: "spyglass", url: "https://spyglass.run",
      logo: {
        "@type": "ImageObject",
        url: "https://spyglass.run/logo.png",
        contentUrl: "https://spyglass.run/logo.png",
        width: 512, height: 512,
      },
      description: "spyglass turns images and videos into annotated computer vision datasets for AI agents. Private beta, invite only.",
      sameAs: ["https://github.com/santleme/spyglass", "https://www.npmjs.com/package/@spyglass-ai/cli"],
    },
    {
      "@type": "SoftwareApplication", "@id": "https://spyglass.run/#software",
      name: "spyglass", url: "https://spyglass.run",
      image: "https://spyglass.run/og-image-v2.jpg",
      applicationCategory: "DeveloperApplication", operatingSystem: "Linux, macOS, Windows",
      description: "Turn any video into a labeled computer vision dataset. spyglass discovers the objects, then labels them. Built for AI agents. Private beta.",
      publisher: { "@id": "https://spyglass.run/#organization" },
      offers: [
        {
          "@type": "Offer", name: "Video annotation",
          description: "Private beta, invite only. Invited accounts receive $20 of free processing balance and can top up $20 more for R$99 by Pix or US$20 by card.",
          url: "https://spyglass.run/docs/pricing", price: "0.10", priceCurrency: "USD",
          availability: "https://schema.org/LimitedAvailability",
          priceSpecification: { "@type": "UnitPriceSpecification", price: "0.10", priceCurrency: "USD", unitText: "per minute of video at 1 FPS" },
        },
        {
          "@type": "Offer", name: "Image annotation",
          description: "Private beta, invite only. Invited accounts receive $20 of free processing balance and can top up $20 more for R$99 by Pix or US$20 by card.",
          url: "https://spyglass.run/docs/pricing", price: "2.00", priceCurrency: "USD",
          availability: "https://schema.org/LimitedAvailability",
          priceSpecification: { "@type": "UnitPriceSpecification", price: "2.00", priceCurrency: "USD", unitText: "per 1,000 images" },
        },
        {
          "@type": "Offer", name: "Standalone object discovery",
          description: "Private beta, invite only. Included with annotate; standalone discovery is $0 when it finds nothing.",
          url: "https://spyglass.run/docs/pricing", price: "0.25", priceCurrency: "USD",
          availability: "https://schema.org/LimitedAvailability",
          priceSpecification: { "@type": "UnitPriceSpecification", price: "0.25", priceCurrency: "USD", unitText: "per standalone discovery execution that finds objects" },
        },
      ],
    },
  ],
};

const STEPS: { step: Step; title: string; text: string }[] = [
  { step: "record", title: "Point it at your footage", text: "Images, a folder or hours of video, as they are." },
  { step: "structure", title: "No need to name anything", text: "spyglass discovers what is in the footage, then labels it. Or name up to ten things yourself." },
  { step: "review", title: "Check and train", text: "SAM 3 proposes boxes and masks. Review them, then train." },
];

function Logo({ describedBy }: { describedBy: string }) {
  return (
    <a className="logo" href="#top" aria-describedby={describedBy}>
      <LogoMark width={42} height={28} />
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
            <h1>Turn any video into a dataset.</h1>
            <p>spyglass discovers the objects in your footage and labels them: boxes and masks in COCO or YOLO. No need to name anything. Your agent runs it.</p>
            <InstallTabs />
            <a className="hero-cta" href="#demo">
              Request access ▷
            </a>
            <p className="hero-note">Private beta, by invitation. $20 of free balance to start.</p>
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
          <p>Give it this one line. It reads the instructions, sets up the command and asks before spending your balance.</p>
          <p className="agent">
            <code>
              <Typed text={AGENT_PROMPT} />
            </code>
            <CopyButton text={AGENT_PROMPT} />
          </p>
          <pre>
            <code>
              $ <Typed delay={600} text={`spyglass annotate ./video.mp4 --objects auto \\
    --frames 200 --format yolo-seg --max-cost 1.00`} />
            </code>
          </pre>
          <p>
            <Link href="/docs/cli-reference">CLI reference</Link> ·{" "}
            <Link href="/docs/use-cases/ai-agents">Using your agent</Link>
          </p>
        </section>

        <section className="wrap curate">
          <h2>Less footage, better labels</h2>
          <p>Video repeats itself. Sample it, drop near duplicates, and spend only on frames that differ.</p>
          <FrameDemo />
        </section>

        <CostEstimator />

        <Benchmark />

        <ConceptBenchmark />

        <Why />

        <section className="demo" id="demo">
          <div className="wrap">
            <h2>Join the private beta</h2>
            <p>Access is by invitation. Tell us what you record and what you need labeled, and we will reply with a link and $20 of free processing balance.</p>
            {CONTACT ? (
              <a className="mail" href={MAILTO}>
                Email us for access →
              </a>
            ) : (
              <p>Access requests are closed for now.</p>
            )}
          </div>
          <ShoreScene />
          <ShoreEdge />
        </section>
      </main>
      <SiteFooter logo={<Logo describedBy="define-footer" />} />
    </>
  );
}
