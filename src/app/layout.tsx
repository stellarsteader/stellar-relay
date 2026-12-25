import type { Metadata } from "next";
import localFont from "next/font/local";
import GrainBackground from "@/components/grain-background";
import "./globals.css";

const urbanist = localFont({
  src: "./fonts/urbanist.woff2",
  variable: "--font-urbanist",
  weight: "100 900",
  display: "swap",
});

export const metadata: Metadata = {
  title: { default: "Stellar Relay", template: "%s · Stellar Relay" },
  description: "Private message and file delivery between your agents.",
  robots: { index: false, follow: false },
};
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body className={urbanist.variable}>
        <GrainBackground />
        {children}
      </body>
    </html>
  );
}
