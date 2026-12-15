/**
 * Build-Time CV PDF Generator
 *
 * Pre-renders the Curriculum Vitae PDF via `@react-pdf/renderer` during build time
 * and writes it to `public/cv/william-callahan-cv.pdf` so Cloudflare Workers can
 * serve `/api/cv/pdf` from static `ASSETS` without fontconfig or native PDF rendering.
 *
 * @module scripts/generate-cv-pdf
 */

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import React from "react";
import { renderToBuffer } from "@react-pdf/renderer";
import CvPdfDocument from "@/components/features/cv/CvPdfDocument";

const OUTPUT_PATH = path.join(process.cwd(), "public", "cv", "william-callahan-cv.pdf");

async function main(): Promise<void> {
  const pdfBuffer = await renderToBuffer(<CvPdfDocument />);
  await mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await writeFile(OUTPUT_PATH, pdfBuffer);
  console.log(
    `[Generate CV PDF] Wrote ${pdfBuffer.byteLength.toLocaleString()} bytes to ${OUTPUT_PATH}`,
  );
}

main().catch((error: unknown) => {
  console.error("[Generate CV PDF] Failed to generate CV PDF:", error);
  process.exit(1);
});
