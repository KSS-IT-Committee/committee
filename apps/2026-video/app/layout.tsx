import "./globals.css";

import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "映像配信委員会 動画共有",
  description: "映像配信委員会の委員会内向け動画共有サイト",
  robots: {
    index: false,
    follow: false,
    googleBot: {
      index: false,
      follow: false,
      noimageindex: true,
    },
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ja">
      <body>
        <main>{children}</main>
      </body>
    </html>
  );
}
