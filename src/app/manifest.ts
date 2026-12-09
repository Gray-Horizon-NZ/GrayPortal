import type { MetadataRoute } from "next";

// What Windows, Android and Chrome use when Gray Portal is installed as an app.
// The ?v= tag makes installed copies refetch the icons after a change (10 Dec 2026).
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Gray Portal",
    short_name: "Gray Portal",
    description: "Gray Portal by Gray Horizon",
    id: "/",
    start_url: "/",
    display: "standalone",
    background_color: "#141414",
    theme_color: "#141414",
    icons: [
      { src: "/icon-192.png?v=20261210", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png?v=20261210", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-maskable-512.png?v=20261210", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
