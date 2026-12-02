import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "UlixesClip",
  description: "Turn long videos into short, captioned clips.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
