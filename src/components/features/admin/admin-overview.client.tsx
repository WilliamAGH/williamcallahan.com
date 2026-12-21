/**
 * Admin Overview Workspace
 *
 * Direct entry to storage upload destinations and existing S3 EPUB indexing.
 */

"use client";

import { useState, type SyntheticEvent } from "react";
import Link from "next/link";
import { ChevronRight, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import type { AdminIngestStatus } from "@/types/features/upload";
import { UPLOAD_DESTINATION_OPTIONS } from "@/types/schemas/upload";

const PANEL_CLASS =
  "rounded-[18px] bg-white dark:bg-gray-900 shadow-[0_0_0_1px_rgba(0,0,0,0.08),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04)] dark:shadow-[0_0_0_1px_rgba(255,255,255,0.16)]";

export function AdminOverviewClient() {
  const [s3Key, setS3Key] = useState("");
  const [ingestState, setIngestState] = useState<AdminIngestStatus>({
    status: "idle",
    message: "",
  });

  const handleIngestSubmit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedKey = s3Key.trim();
    if (!trimmedKey || ingestState.status === "running") return;

    setIngestState({ status: "running", message: "Indexing EPUB chapters" });

    try {
      const response = await fetch("/api/books/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ s3Key: trimmedKey }),
      });
      const parsedBody = (await response.json()) as {
        success?: boolean;
        title?: string;
        bookSlug?: string;
        chunksIndexed?: number;
        cached?: boolean;
        error?: string;
      };

      if (!response.ok || !parsedBody.success) {
        setIngestState({
          status: "error",
          message: parsedBody.error ?? "EPUB indexing failed",
        });
        return;
      }

      const title = parsedBody.title ?? trimmedKey;
      const summary = parsedBody.cached
        ? `${title} is already indexed (${parsedBody.chunksIndexed ?? 0} passages)`
        : `Indexed ${parsedBody.chunksIndexed ?? 0} passages from ${title}`;

      setIngestState({
        status: "success",
        message: summary,
        bookSlug: parsedBody.bookSlug,
      });
    } catch {
      setIngestState({ status: "error", message: "Network request failed" });
    }
  };

  return (
    <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] lg:items-start">
      <section data-first-screen="primary" aria-labelledby="admin-upload-heading">
        <h1
          id="admin-upload-heading"
          className="mb-[12px] text-[0.9375rem] font-semibold leading-[1.35] text-gray-950 dark:text-gray-50"
        >
          Upload destinations
        </h1>

        <div className={cn(PANEL_CLASS, "overflow-hidden")}>
          <ul className="divide-y divide-gray-200 dark:divide-gray-800">
            {UPLOAD_DESTINATION_OPTIONS.map((option) => (
              <li key={option.destination}>
                <Link
                  href={`/admin/upload?dest=${encodeURIComponent(option.destination)}`}
                  className={cn(
                    "flex min-h-[52px] items-center justify-between gap-[12px] px-[16px] py-[12px]",
                    "transition-colors hover:bg-gray-50 dark:hover:bg-gray-800/60",
                    "focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-blue-600 dark:focus-visible:outline-blue-400",
                  )}
                >
                  <div className="flex min-w-0 flex-col gap-[2px]">
                    <span className="text-sm font-medium leading-[1.35] text-gray-950 dark:text-gray-100">
                      {option.label}
                    </span>
                    <span className="break-all font-mono text-xs leading-[1.35] text-gray-700 dark:text-gray-300">
                      {option.destination}
                    </span>
                    <span className="text-xs leading-[1.35] text-gray-600 dark:text-gray-400">
                      {option.extensions.join(", ")}
                    </span>
                  </div>
                  <ChevronRight
                    aria-hidden="true"
                    className="h-[16px] w-[16px] shrink-0 text-gray-500 dark:text-gray-400"
                  />
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section data-first-screen="supporting" aria-labelledby="admin-epub-ingest-heading">
        <h2
          id="admin-epub-ingest-heading"
          className="mb-[12px] text-[0.9375rem] font-semibold leading-[1.35] text-gray-950 dark:text-gray-50"
        >
          Index stored EPUB
        </h2>

        <form
          onSubmit={(event) => {
            void handleIngestSubmit(event);
          }}
          className={cn(PANEL_CLASS, "flex flex-col gap-[16px] p-[12px]")}
        >
          <div className="flex flex-col gap-[6px]">
            <label
              htmlFor="epub-storage-key"
              className="text-sm font-medium leading-[1.4] text-gray-800 dark:text-gray-200"
            >
              Storage path
            </label>
            <input
              id="epub-storage-key"
              type="text"
              value={s3Key}
              onChange={(event) => setS3Key(event.target.value)}
              placeholder="books/epubs/book.epub"
              className={cn(
                "min-h-[44px] w-full rounded-[6px] border border-gray-300 dark:border-gray-700",
                "bg-white dark:bg-gray-950 px-[12px] py-[6px] font-mono text-base leading-[1.25]",
                "text-gray-950 dark:text-gray-100 placeholder:text-gray-500 dark:placeholder:text-gray-400",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:focus-visible:outline-blue-400",
              )}
            />
          </div>

          <div className="flex flex-col gap-[12px] sm:flex-row sm:items-center">
            <button
              type="submit"
              disabled={!s3Key.trim() || ingestState.status === "running"}
              aria-busy={ingestState.status === "running"}
              className={cn(
                "inline-flex min-h-[44px] w-full sm:w-auto items-center justify-center gap-[8px] rounded-[6px] px-[16px] text-sm font-medium leading-[1.4]",
                "bg-blue-600 text-white hover:bg-blue-700 dark:bg-blue-600 dark:text-white dark:hover:bg-blue-500",
                "disabled:cursor-not-allowed disabled:bg-gray-200 disabled:text-gray-600 dark:disabled:bg-gray-800 dark:disabled:text-gray-400",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:focus-visible:outline-blue-400",
              )}
            >
              {ingestState.status === "running" && (
                <Loader2 aria-hidden="true" className="h-[16px] w-[16px] animate-spin" />
              )}
              <span>{ingestState.status === "running" ? "Indexing" : "Index EPUB"}</span>
            </button>
          </div>

          {ingestState.status !== "idle" && (
            <output
              className={cn(
                "flex flex-wrap items-center justify-between gap-[12px] border-t border-gray-200 pt-[12px] text-sm leading-[1.4] dark:border-gray-800",
                ingestState.status === "error"
                  ? "text-red-700 dark:text-red-400"
                  : "text-gray-800 dark:text-gray-200",
              )}
            >
              <span>{ingestState.message}</span>
              {ingestState.bookSlug && (
                <Link
                  href={`/books/${ingestState.bookSlug}`}
                  className="inline-flex min-h-[44px] items-center font-medium text-blue-700 hover:underline dark:text-blue-400"
                >
                  Open book
                </Link>
              )}
            </output>
          )}
        </form>
      </section>
    </div>
  );
}
