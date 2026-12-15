import { readFile } from "node:fs/promises";
import path from "node:path";
import logger from "@/lib/utils/logger";
import { NO_STORE_HEADERS, preventCaching } from "@/lib/utils/api-utils";
import { readCloudflareContext } from "@/lib/utils/cloudflare-runtime";
import { type NextRequest } from "next/server";

const PRE_GENERATED_CV_ASSET_PATH = "/cv/william-callahan-cv.pdf";

// RFC 7807: `type` is a stable URI that identifies this problem class. It does not
// need to resolve to real content, but must remain consistent so clients can
// detect "CV PDF rendering failed" responses reliably.
const PROBLEM_DETAILS_TYPE = "https://williamcallahan.com/problems/cv-pdf-rendering";

function buildProblemDetails({
  title,
  detail,
  status,
  instance,
  correlationId,
}: {
  title: string;
  detail: string;
  status: number;
  instance: string;
  correlationId: string;
}) {
  return {
    type: PROBLEM_DETAILS_TYPE,
    title,
    detail,
    status,
    instance,
    correlationId,
  };
}

async function loadPreGeneratedCvPdf(requestUrl: string): Promise<Uint8Array> {
  const cfLookup = readCloudflareContext();
  if (cfLookup.available && cfLookup.context.env.ASSETS) {
    const assetUrl = new URL(PRE_GENERATED_CV_ASSET_PATH, requestUrl);
    const assetResponse = await cfLookup.context.env.ASSETS.fetch(new Request(assetUrl));
    if (!assetResponse.ok) {
      throw new Error(`Pre-generated CV PDF asset unavailable (HTTP ${assetResponse.status})`);
    }
    return new Uint8Array(await assetResponse.arrayBuffer());
  }

  const localPdfPath = path.join(process.cwd(), "public", "cv", "william-callahan-cv.pdf");
  const fileBuffer = await readFile(localPdfPath);
  return new Uint8Array(fileBuffer.buffer, fileBuffer.byteOffset, fileBuffer.byteLength);
}

export async function GET(request: NextRequest): Promise<Response> {
  preventCaching();
  const correlationId = globalThis.crypto.randomUUID();
  const url = new URL(request.url);
  const instance = url.pathname;

  try {
    const pdfArray = await loadPreGeneratedCvPdf(request.url);
    const pdfCopy = new Uint8Array(pdfArray);
    const fileSuffix = new Date().toISOString().slice(0, 10).replace(/-/g, "");

    return new Response(pdfCopy, {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="william-callahan-cv-${fileSuffix}.pdf"`,
        "X-Correlation-ID": correlationId,
      },
    });
  } catch (error) {
    const normalizedError = error instanceof Error ? error : new Error(String(error));
    const isMissingFont = /font|typeface/i.test(normalizedError.message);
    const status = isMissingFont ? 424 : 500;
    const problem = buildProblemDetails({
      title: "CV PDF rendering failed",
      detail: normalizedError.message,
      status,
      instance,
      correlationId,
    });

    logger.error(
      `[CV PDF] Rendering failure (status: ${status}, correlationId: ${correlationId})`,
      normalizedError.stack ?? normalizedError.message,
    );

    return new Response(JSON.stringify(problem), {
      status,
      headers: {
        ...NO_STORE_HEADERS,
        "Content-Type": "application/problem+json",
        "X-Correlation-ID": correlationId,
      },
    });
  }
}
