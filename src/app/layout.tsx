import type { Metadata, Viewport } from "next";
import Script from "next/script";
import { Funnel_Display, IBM_Plex_Mono, Inter } from "next/font/google";
import { Analytics } from "@vercel/analytics/next";
import "./globals.css";
import "./scrollbars.css";

const display = Funnel_Display({ variable: "--font-funnel", subsets: ["latin"] });
const body = Inter({ variable: "--font-inter", subsets: ["latin"] });
const mono = IBM_Plex_Mono({ variable: "--font-plex", subsets: ["latin"], weight: "400" });

export const metadata: Metadata = {
  metadataBase: new URL("https://spyglass.run"),
  title: "spyglass",
  description: "Turn images and video into labeled datasets by naming what to find. Boxes and masks in COCO and YOLO, from the command line. Private beta.",
  alternates: { canonical: "/", types: { "text/markdown": "/index.md" } },
  openGraph: { title: "spyglass: let your agent see more", description: "Turn any video into a labeled dataset. Discovery included. Built for AI agents.", url: "/", siteName: "spyglass", type: "website", images: [{ url: "/og-image-v2.jpg", width: 1200, height: 630, alt: "spyglass: From footage to datasets. A photo of a bald eagle shown raw on the left and annotated by spyglass on the right, with a bounding box and a segmentation mask.", type: "image/jpeg" }] },
  twitter: { card: "summary_large_image", title: "spyglass: let your agent see more", description: "Turn any video into a labeled dataset. Discovery included. Built for AI agents.", images: [{ url: "/og-image-v2.jpg", width: 1200, height: 630, alt: "spyglass: From footage to datasets. A photo of a bald eagle shown raw on the left and annotated by spyglass on the right, with a bounding box and a segmentation mask." }] },
};

export const viewport: Viewport = { themeColor: "#3F3DA1" };

// Runs before first paint, so the page never flashes ahead of the opening.
// Automated browsers (agents) skip it.
const intro = `try{if(!navigator.webdriver&&!sessionStorage.getItem("spyglass-opening")&&!matchMedia("(prefers-reduced-motion: reduce)").matches)document.documentElement.dataset.intro="1"}catch(e){}`;

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${display.variable} ${body.variable} ${mono.variable} antialiased`} suppressHydrationWarning>
      <body>
        <Script id="intro" strategy="beforeInteractive">
          {intro}
        </Script>
        {children}
        <Analytics />
      </body>
    </html>
  );
}
