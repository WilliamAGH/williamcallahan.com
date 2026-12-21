import type { NextConfig } from "next";
import type { RemotePattern } from "next/dist/shared/lib/image-config";
import { parseS3Endpoint } from "../../../types/schemas/s3-config";

const THIRTY_DAYS_SECONDS = 60 * 60 * 24 * 30;

const CALLAHAN_IMAGE_HOSTS = [
  "s3-storage.callahan.cloud",
  "williamcallahan.com",
  "*.williamcallahan.com",
  "*.callahan.cloud",
  "*.digitaloceanspaces.com",
  "*.sfo3.digitaloceanspaces.com",
];

function buildRemotePattern(url: URL, hostnamePrefix = ""): RemotePattern {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("[next.config] Image CDN URLs must use HTTP or HTTPS.");
  }
  const protocol = url.protocol === "http:" ? "http" : "https";
  return {
    protocol,
    hostname: `${hostnamePrefix}${url.hostname}`,
    port: url.port,
    pathname: "/**",
  };
}

export function buildCdnRemotePatterns(): RemotePattern[] {
  const patterns = CALLAHAN_IMAGE_HOSTS.map<RemotePattern>((hostname) => ({
    protocol: "https",
    hostname,
    pathname: "/**",
  }));
  const cdnUrl = process.env.NEXT_PUBLIC_S3_CDN_URL?.trim();
  if (cdnUrl) patterns.push(buildRemotePattern(new URL(cdnUrl)));

  const serverUrl = parseS3Endpoint(process.env.S3_SERVER_URL);
  if (serverUrl) {
    const endpoint = new URL(serverUrl);
    patterns.push(buildRemotePattern(endpoint));
    const bucket = process.env.S3_BUCKET?.trim();
    if (bucket) patterns.push(buildRemotePattern(endpoint, `${bucket}.`));
  }
  return patterns;
}

export function createNextImagesConfig(
  openNextWorkerBuild: boolean,
  localPatterns: NonNullable<NonNullable<NextConfig["images"]>["localPatterns"]>,
): NonNullable<NextConfig["images"]> {
  return {
    ...(openNextWorkerBuild ? { unoptimized: true } : {}),
    dangerouslyAllowSVG: true,
    contentDispositionType: "inline",
    formats: ["image/webp", "image/avif"],
    qualities: [75, 80, 85, 90, 100],
    minimumCacheTTL: THIRTY_DAYS_SECONDS,
    // Absolute in deployed builds so a copy of the HTML rendered from another origin (TRMNL)
    // still resolves image URLs; the optimizer route itself stays /_next/image.
    path: `${(process.env.NODE_ENV === "production" && process.env.NEXT_PUBLIC_SITE_URL) || ""}/_next/image`,
    localPatterns,
    remotePatterns: [
      ...buildCdnRemotePatterns(),
      { protocol: "https", hostname: "cdn.discordapp.com" },
      { protocol: "https", hostname: "media.discordapp.net" },
      { protocol: "https", hostname: "avatars.githubusercontent.com" },
      { protocol: "https", hostname: "github.githubassets.com" },
      { protocol: "https", hostname: "raw.githubusercontent.com" },
      { protocol: "https", hostname: "pbs.twimg.com" },
      { protocol: "https", hostname: "abs.twimg.com" },
      { protocol: "https", hostname: "media.licdn.com" },
      { protocol: "https", hostname: "static.licdn.com" },
      { protocol: "https", hostname: "cdn.bsky.app" },
      { protocol: "https", hostname: "cdn.bsky.social" },
      { protocol: "https", hostname: "images.unsplash.com" },
      { protocol: "https", hostname: "icons.duckduckgo.com" },
      { protocol: "https", hostname: "www.google.com" },
      { protocol: "https", hostname: "external-content.duckduckgo.com" },
    ],
    deviceSizes: [640, 750, 800, 828, 1080, 1200, 1600, 1920],
    imageSizes: [48, 64, 96, 128, 256, 384],
  };
}
