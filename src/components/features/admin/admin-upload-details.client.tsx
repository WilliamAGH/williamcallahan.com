/**
 * Admin Upload Details & Recent Uploads Panel
 *
 * Displays target S3 path, size limit, post-upload indexing behavior, and
 * recent session uploads beside the destination uploader.
 */

"use client";

import Link from "next/link";
import { ExternalLink as ExternalLinkIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { AdminUploadedAsset, UploadDestinationConfig } from "@/types/schemas/upload";

const BYTES_PER_MIB = 1024 * 1024;

const PANEL_CLASS =
  "rounded-[18px] bg-white dark:bg-gray-900 shadow-[0_0_0_1px_rgba(0,0,0,0.08),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04)] dark:shadow-[0_0_0_1px_rgba(255,255,255,0.16)]";

export function AdminUploadDetailsPanel({
  activeConfig,
  selectedFileName,
  recentUploads,
}: {
  activeConfig: UploadDestinationConfig;
  selectedFileName: string | null;
  recentUploads: AdminUploadedAsset[];
}) {
  const maxSizeMiB = Math.round(activeConfig.maxSizeBytes / BYTES_PER_MIB);

  return (
    <section data-first-screen="supporting" aria-labelledby="upload-details-heading">
      <h2
        id="upload-details-heading"
        className="mb-[12px] text-[0.9375rem] font-semibold leading-[1.35] text-gray-950 dark:text-gray-50"
      >
        {recentUploads.length > 0 ? "Recent uploads" : "Destination details"}
      </h2>
      {recentUploads.length > 0 ? (
        <div className={cn(PANEL_CLASS, "overflow-hidden")}>
          <ul className="divide-y divide-gray-200 dark:divide-gray-800">
            {recentUploads.map((item) => (
              <li
                key={item.s3Key}
                className="flex flex-col gap-[8px] px-[16px] py-[12px] sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex min-w-0 flex-col gap-[2px]">
                  <span className="break-all text-sm font-medium leading-[1.35] text-gray-950 dark:text-gray-100">
                    {item.fileName}
                  </span>
                  <span className="break-all font-mono text-xs leading-[1.35] text-gray-600 dark:text-gray-400">
                    {item.s3Key}
                  </span>
                  {item.ingestion && (
                    <span className="text-xs leading-[1.35] text-gray-600 dark:text-gray-400">
                      {item.ingestion.status === "complete"
                        ? `Indexed ${item.ingestion.chunksIndexed ?? 0} passages`
                        : item.ingestion.status === "cached"
                          ? `Already indexed (${item.ingestion.chunksIndexed ?? 0} passages)`
                          : item.ingestion.status === "skipped"
                            ? `Parsed ${item.ingestion.totalWords ?? 0} words`
                            : (item.ingestion.error ?? "Indexing failed")}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-[12px]">
                  {item.ingestion?.bookSlug && (
                    <Link
                      href={`/books/${item.ingestion.bookSlug}`}
                      className="inline-flex min-h-[44px] items-center text-sm font-medium text-blue-700 hover:underline dark:text-blue-400"
                    >
                      Open book
                    </Link>
                  )}
                  <a
                    href={item.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] items-center gap-[4px] text-sm font-medium text-blue-700 hover:underline dark:text-blue-400"
                  >
                    <span>Open file</span>
                    <ExternalLinkIcon aria-hidden="true" className="h-[14px] w-[14px]" />
                  </a>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div className={cn(PANEL_CLASS, "p-[16px]")}>
          <dl className="flex flex-col gap-[12px] text-sm leading-[1.4]">
            <div className="flex flex-col gap-[2px]">
              <dt className="text-xs font-medium text-gray-600 dark:text-gray-400">Target path</dt>
              <dd className="break-all font-mono text-xs text-gray-950 dark:text-gray-100">
                {selectedFileName
                  ? `${activeConfig.destination}${selectedFileName}`
                  : activeConfig.destination}
              </dd>
            </div>
            <div className="flex flex-col gap-[2px]">
              <dt className="text-xs font-medium text-gray-600 dark:text-gray-400">Max size</dt>
              <dd className="tabular-nums text-sm text-gray-950 dark:text-gray-100">
                {maxSizeMiB} MB
              </dd>
            </div>
            <div className="flex flex-col gap-[2px]">
              <dt className="text-xs font-medium text-gray-600 dark:text-gray-400">After upload</dt>
              <dd className="text-sm text-gray-950 dark:text-gray-100">
                {activeConfig.triggersIngestion
                  ? "Indexes chapters for search"
                  : "Stores file in S3 only"}
              </dd>
            </div>
          </dl>
        </div>
      )}
    </section>
  );
}
