import { existsSync } from "node:fs";
import path from "node:path";
import { Font } from "@react-pdf/renderer";
import logger from "@/lib/utils/logger";

const PRIMARY_FAMILY = "IBM Plex Mono";
const FALLBACK_FAMILY = "Courier";

// Each font path is a fixed literal under public/ so Turbopack traces only these files
// (not the whole project) and the Docker image, which copies public/, still resolves them.
const REGULAR_FONT_PATH = path.join(
  process.cwd(),
  "public/fonts/ibm-plex-mono/IBMPlexMono-Regular.ttf",
);
const ITALIC_FONT_PATH = path.join(
  process.cwd(),
  "public/fonts/ibm-plex-mono/IBMPlexMono-Italic.ttf",
);
const SEMIBOLD_FONT_PATH = path.join(
  process.cwd(),
  "public/fonts/ibm-plex-mono/IBMPlexMono-SemiBold.ttf",
);

let cachedFamily: string | null = null;
let hasAttempted = false;

/** Registers IBM Plex Mono once and returns the family name, or Courier when registration fails. */
export function resolveCvPdfFontFamily(): string {
  if (hasAttempted && cachedFamily) {
    return cachedFamily;
  }

  hasAttempted = true;

  const isServer = typeof window === "undefined";

  try {
    if (isServer) {
      const missingFiles = [
        existsSync(REGULAR_FONT_PATH) ? null : "IBMPlexMono-Regular.ttf",
        existsSync(ITALIC_FONT_PATH) ? null : "IBMPlexMono-Italic.ttf",
        existsSync(SEMIBOLD_FONT_PATH) ? null : "IBMPlexMono-SemiBold.ttf",
      ].filter((filename): filename is string => filename !== null);

      if (missingFiles.length > 0) {
        logger.error(
          "[CV PDF] Missing IBM Plex Mono font files, falling back to system font:",
          missingFiles,
        );
        cachedFamily = FALLBACK_FAMILY;
        return cachedFamily;
      }

      Font.register({
        family: PRIMARY_FAMILY,
        fonts: [
          { src: REGULAR_FONT_PATH, fontWeight: "normal", fontStyle: "normal" },
          { src: ITALIC_FONT_PATH, fontWeight: "normal", fontStyle: "italic" },
          { src: SEMIBOLD_FONT_PATH, fontWeight: 600, fontStyle: "normal" },
        ],
      });
    } else {
      Font.register({
        family: PRIMARY_FAMILY,
        fonts: [
          {
            src: "/fonts/ibm-plex-mono/IBMPlexMono-Regular.ttf",
            fontWeight: "normal",
            fontStyle: "normal",
          },
          {
            src: "/fonts/ibm-plex-mono/IBMPlexMono-Italic.ttf",
            fontWeight: "normal",
            fontStyle: "italic",
          },
          {
            src: "/fonts/ibm-plex-mono/IBMPlexMono-SemiBold.ttf",
            fontWeight: 600,
            fontStyle: "normal",
          },
        ],
      });
    }

    cachedFamily = PRIMARY_FAMILY;
    return cachedFamily;
  } catch (error) {
    logger.error(
      `[CV PDF] Failed to register font family "${PRIMARY_FAMILY}"; reverting to fallback ${FALLBACK_FAMILY}.`,
      error instanceof Error ? error.message : error,
    );
    cachedFamily = FALLBACK_FAMILY;
    return cachedFamily;
  }
}
