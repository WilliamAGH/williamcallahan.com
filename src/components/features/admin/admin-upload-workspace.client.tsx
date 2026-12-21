/**
 * Admin Destination File Upload Workspace
 *
 * Allows selecting an S3 destination prefix, dragging or browsing for a file,
 * tracking upload progress, and viewing uploaded asset links and EPUB indexing
 * status.
 */

"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import Image from "next/image";
import { useSearchParams } from "next/navigation";
import { FileText, Loader2, Upload } from "lucide-react";
import { AdminUploadDetailsPanel } from "@/components/features/admin/admin-upload-details.client";
import { formatUploadFileSize } from "@/components/features/upload/upload-file-size";
import { cn } from "@/lib/utils";
import {
  AdminUploadOutcomeSchema,
  UPLOAD_DESTINATION_CONFIGS,
  UPLOAD_DESTINATION_OPTIONS,
  UploadDestinationSchema,
  validateFileForDestination,
  type AdminUploadedAsset,
  type UploadDestination,
} from "@/types/schemas/upload";

const HTTP_SUCCESS_MIN = 200;
const HTTP_SUCCESS_MAX = 300;
const MAX_RECENT_UPLOADS = 12;

const PANEL_CLASS =
  "rounded-[18px] bg-white dark:bg-gray-900 shadow-[0_0_0_1px_rgba(0,0,0,0.08),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04)] dark:shadow-[0_0_0_1px_rgba(255,255,255,0.16)]";

function parseInitialDestination(raw: string | null): UploadDestination {
  const parsed = UploadDestinationSchema.safeParse(raw);
  return parsed.success ? parsed.data : "books/epubs/";
}

function parseErrorMessage(responseText: string): string {
  const trimmed = responseText.trim();
  if (!trimmed) return "Upload failed";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const outcome = AdminUploadOutcomeSchema.safeParse(parsed);
    if (outcome.success && outcome.data.error) return outcome.data.error;
  } catch {
    // Non-JSON response fallback
  }
  return trimmed;
}

export function AdminUploadWorkspace() {
  const searchParams = useSearchParams();
  const [destination, setDestination] = useState<UploadDestination>(() =>
    parseInitialDestination(searchParams.get("dest")),
  );
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isDragActive, setIsDragActive] = useState(false);
  const [uploadState, setUploadState] = useState<"idle" | "uploading" | "success" | "error">(
    "idle",
  );
  const [progressPercent, setProgressPercent] = useState(0);
  const [statusMessage, setStatusMessage] = useState("");
  const [recentUploads, setRecentUploads] = useState<AdminUploadedAsset[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const activeConfig = UPLOAD_DESTINATION_CONFIGS[destination];

  const imagePreviewUrl = useMemo(() => {
    if (!selectedFile || !selectedFile.type.startsWith("image/")) {
      return null;
    }
    return URL.createObjectURL(selectedFile);
  }, [selectedFile]);

  useEffect(() => {
    if (!imagePreviewUrl) {
      return undefined;
    }
    return () => {
      URL.revokeObjectURL(imagePreviewUrl);
    };
  }, [imagePreviewUrl]);

  const selectFile = useCallback((file: File, targetDestination: UploadDestination) => {
    setSelectedFile(file);
    setUploadState("idle");
    setProgressPercent(0);
    setStatusMessage("");
    const validation = validateFileForDestination(file, targetDestination);
    setValidationError("error" in validation ? validation.error : null);
  }, []);

  const handleDestinationChange = (event: ChangeEvent<HTMLSelectElement>) => {
    const parsed = UploadDestinationSchema.safeParse(event.target.value);
    if (!parsed.success) return;
    setDestination(parsed.data);
    if (selectedFile) {
      const validation = validateFileForDestination(selectedFile, parsed.data);
      setValidationError("error" in validation ? validation.error : null);
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) selectFile(file, destination);
  };

  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDragActive(false);
    if (uploadState === "uploading") return;
    const file = event.dataTransfer.files[0];
    if (file) selectFile(file, destination);
  };

  const handleClear = () => {
    setSelectedFile(null);
    setValidationError(null);
    setUploadState("idle");
    setProgressPercent(0);
    setStatusMessage("");
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleUpload = async () => {
    if (!selectedFile || validationError || uploadState === "uploading") return;

    setUploadState("uploading");
    setProgressPercent(0);
    setStatusMessage(`Uploading ${selectedFile.name}`);

    const formPayload = new FormData();
    formPayload.append("file", selectedFile);
    formPayload.append("destination", destination);

    try {
      const outcome = await new Promise<AdminUploadedAsset>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.upload.addEventListener("progress", (progressEvent) => {
          if (progressEvent.lengthComputable && progressEvent.total > 0) {
            setProgressPercent(Math.round((progressEvent.loaded / progressEvent.total) * 100));
          }
        });
        xhr.addEventListener("load", () => {
          if (xhr.status >= HTTP_SUCCESS_MIN && xhr.status < HTTP_SUCCESS_MAX) {
            try {
              const parsed: unknown = JSON.parse(xhr.responseText);
              const validated = AdminUploadOutcomeSchema.safeParse(parsed);
              if (
                !validated.success ||
                !validated.data.success ||
                !validated.data.s3Key ||
                !validated.data.url ||
                !validated.data.destination ||
                !validated.data.fileName ||
                validated.data.fileSize === undefined ||
                !validated.data.uploadedAt
              ) {
                reject(
                  new Error(
                    validated.success
                      ? (validated.data.error ?? "Upload failed")
                      : "Unexpected server response",
                  ),
                );
                return;
              }
              resolve({
                s3Key: validated.data.s3Key,
                url: validated.data.url,
                destination: validated.data.destination,
                fileName: validated.data.fileName,
                fileSize: validated.data.fileSize,
                uploadedAt: validated.data.uploadedAt,
                ingestion: validated.data.ingestion,
              });
            } catch {
              reject(new Error("Unexpected server response"));
            }
          } else {
            reject(new Error(parseErrorMessage(xhr.responseText)));
          }
        });
        xhr.addEventListener("error", () => reject(new Error("Network error during upload")));
        xhr.open("POST", "/api/admin/upload");
        xhr.send(formPayload);
      });

      setProgressPercent(100);
      setUploadState("success");
      setStatusMessage(
        outcome.ingestion?.status === "complete"
          ? `Uploaded and indexed ${outcome.ingestion.chunksIndexed ?? 0} passages`
          : outcome.ingestion?.status === "cached"
            ? `Uploaded (already indexed with ${outcome.ingestion.chunksIndexed ?? 0} passages)`
            : `Uploaded to ${outcome.s3Key}`,
      );
      setRecentUploads((prev) => [outcome, ...prev].slice(0, MAX_RECENT_UPLOADS));
    } catch (error: unknown) {
      setUploadState("error");
      setStatusMessage(error instanceof Error ? error.message : "Upload failed");
    }
  };

  const isUploading = uploadState === "uploading";
  const canSubmit = Boolean(selectedFile) && !validationError && !isUploading;

  return (
    <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] lg:items-start">
      <section data-first-screen="primary" aria-labelledby="upload-page-heading">
        <h1
          id="upload-page-heading"
          className="mb-[12px] text-[0.9375rem] font-semibold leading-[1.35] text-gray-950 dark:text-gray-50"
        >
          Upload file
        </h1>

        <div className={cn(PANEL_CLASS, "flex flex-col gap-[16px] p-[12px]")}>
          <div className="flex flex-col gap-[6px]">
            <label
              htmlFor="upload-destination-select"
              className="text-sm font-medium leading-[1.4] text-gray-800 dark:text-gray-200"
            >
              Destination
            </label>
            <select
              id="upload-destination-select"
              value={destination}
              onChange={handleDestinationChange}
              onPointerDown={(event) => {
                event.currentTarget.dataset.pointerFocus = "true";
              }}
              onKeyDown={(event) => {
                delete event.currentTarget.dataset.pointerFocus;
              }}
              onBlur={(event) => {
                delete event.currentTarget.dataset.pointerFocus;
              }}
              disabled={isUploading}
              className={cn(
                "h-[44px] w-full rounded-[6px] border border-gray-300 dark:border-gray-600",
                "bg-white dark:bg-gray-950 px-[12px] py-0 text-base leading-[1.15] text-gray-950 dark:text-gray-100",
                "disabled:cursor-not-allowed disabled:opacity-50",
                "focus:outline-none focus-visible:[&:not([data-pointer-focus])]:outline-2 focus-visible:[&:not([data-pointer-focus])]:outline-offset-2 focus-visible:[&:not([data-pointer-focus])]:outline-blue-600 dark:focus-visible:[&:not([data-pointer-focus])]:outline-blue-400",
              )}
            >
              {UPLOAD_DESTINATION_OPTIONS.map((option) => (
                <option key={option.destination} value={option.destination}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-col gap-[12px]">
            <span
              id="admin-file-label"
              className="text-sm font-medium leading-[1.4] text-gray-800 dark:text-gray-200"
            >
              File
            </span>
            <input
              id="admin-file-input"
              ref={fileInputRef}
              type="file"
              accept={activeConfig.acceptAttribute}
              onChange={handleFileChange}
              disabled={isUploading}
              tabIndex={-1}
              aria-hidden="true"
              className="hidden"
            />
            <button
              type="button"
              aria-describedby="admin-file-label"
              disabled={isUploading}
              onClick={() => fileInputRef.current?.click()}
              onDragEnter={(event) => {
                event.preventDefault();
                setIsDragActive(true);
              }}
              onDragLeave={(event) => {
                event.preventDefault();
                setIsDragActive(false);
              }}
              onDragOver={(event) => event.preventDefault()}
              onDrop={handleDrop}
              className={cn(
                "flex min-h-[120px] w-full flex-col items-center justify-center gap-[4px] rounded-[6px] border border-dashed px-[16px] py-[6px] text-center transition-colors",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:focus-visible:outline-blue-400",
                "disabled:cursor-not-allowed disabled:opacity-50",
                isDragActive
                  ? "border-blue-600 bg-blue-50/40 dark:border-blue-400 dark:bg-blue-950/30"
                  : validationError
                    ? "border-red-600 bg-white dark:border-red-400 dark:bg-gray-950"
                    : "border-gray-400 bg-gray-50/60 hover:border-gray-500 dark:border-gray-500 dark:bg-gray-950/60 dark:hover:border-gray-400",
              )}
            >
              {selectedFile ? (
                <>
                  {imagePreviewUrl ? (
                    <Image
                      src={imagePreviewUrl}
                      alt={selectedFile.name}
                      width={48}
                      height={48}
                      unoptimized
                      className="h-[48px] w-[48px] rounded-[4px] object-cover"
                    />
                  ) : (
                    <FileText
                      aria-hidden="true"
                      className="h-[20px] w-[20px] text-gray-700 dark:text-gray-300"
                    />
                  )}
                  <span className="max-w-full break-all text-sm font-medium leading-[1.25] text-gray-950 dark:text-gray-100">
                    {selectedFile.name}
                  </span>
                  <span className="tabular-nums text-xs leading-[1.25] text-gray-600 dark:text-gray-400">
                    {formatUploadFileSize(selectedFile.size)}
                  </span>
                </>
              ) : (
                <>
                  <Upload
                    aria-hidden="true"
                    className="h-[20px] w-[20px] text-gray-600 dark:text-gray-400"
                  />
                  <span className="text-sm font-medium leading-[1.25] text-gray-900 dark:text-gray-100">
                    {isDragActive ? "Drop file to attach" : "Choose a file or drop it here"}
                  </span>
                  <span className="text-xs leading-[1.25] text-gray-600 dark:text-gray-400">
                    {activeConfig.extensions.join(", ")}
                  </span>
                </>
              )}
            </button>
            {validationError && (
              <p role="alert" className="text-sm leading-[1.4] text-red-700 dark:text-red-400">
                {validationError}
              </p>
            )}
          </div>

          {uploadState !== "idle" && (
            <output className="flex flex-col gap-[8px]">
              <div className="flex items-center justify-between gap-[12px] text-sm leading-[1.4]">
                <span
                  className={cn(
                    uploadState === "error"
                      ? "text-red-700 dark:text-red-400"
                      : "text-gray-900 dark:text-gray-100",
                  )}
                >
                  {statusMessage}
                </span>
                {isUploading && (
                  <span className="tabular-nums text-xs text-gray-600 dark:text-gray-400">
                    {progressPercent}%
                  </span>
                )}
              </div>
              {isUploading && (
                <progress
                  value={progressPercent}
                  max={100}
                  aria-label="Upload progress"
                  className="h-[6px] w-full overflow-hidden rounded-[4px] bg-gray-200 accent-blue-600 dark:bg-gray-800 dark:accent-blue-400"
                />
              )}
            </output>
          )}

          <div className="flex flex-col gap-[12px] sm:flex-row sm:items-center">
            <button
              type="button"
              onClick={() => {
                void handleUpload();
              }}
              disabled={!canSubmit}
              aria-busy={isUploading}
              className={cn(
                "inline-flex min-h-[44px] items-center justify-center gap-[8px] rounded-[6px] px-[16px] text-sm font-medium leading-[1.4]",
                "bg-blue-600 text-white hover:bg-blue-700 dark:bg-blue-600 dark:text-white dark:hover:bg-blue-500",
                "disabled:cursor-not-allowed disabled:bg-gray-200 disabled:text-gray-600 dark:disabled:bg-gray-800 dark:disabled:text-gray-400",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:focus-visible:outline-blue-400",
              )}
            >
              {isUploading && (
                <Loader2 aria-hidden="true" className="h-[16px] w-[16px] animate-spin" />
              )}
              <span>{isUploading ? "Uploading" : "Upload"}</span>
            </button>

            {selectedFile && !isUploading && (
              <button
                type="button"
                onClick={handleClear}
                className={cn(
                  "inline-flex min-h-[44px] items-center justify-center rounded-[6px] border border-gray-300 px-[16px] text-sm font-medium leading-[1.4]",
                  "text-gray-800 hover:bg-gray-100 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800",
                  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:focus-visible:outline-blue-400",
                )}
              >
                Clear
              </button>
            )}
          </div>
        </div>
      </section>

      <AdminUploadDetailsPanel
        activeConfig={activeConfig}
        selectedFileName={selectedFile?.name ?? null}
        recentUploads={recentUploads}
      />
    </div>
  );
}
