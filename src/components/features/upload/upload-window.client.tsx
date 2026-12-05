/**
 * Upload Window Client Component
 * @module components/features/upload/upload-window.client
 * @description
 * Client-side file upload interface with macOS-style window chrome.
 * Supports drag-and-drop file uploads for books (PDF, ePub) to S3
 * with subsequent server-side processing.
 *
 * Design: "Technical Document Archive" aesthetic - refined, utilitarian,
 * with monospace typography and geometric elements.
 */

"use client";

"use client";

import React, { useState, useCallback, Suspense } from "react";
import { WindowControls } from "@/components/ui/navigation/window-controls";
import { useRegisteredWindowState } from "@/lib/context/global-window-registry-context.client";
import { cn } from "@/lib/utils";
import { Upload, Loader2, type LucideIcon } from "lucide-react";
import Link from "next/link";
import type { RegisteredWindowState } from "@/types/ui/window";
import {
  FILE_TYPE_CONFIGS,
  validateFileForType,
  UploadResponseSchema,
  type UploadFileType,
} from "@/types/schemas/upload";
import type {
  UploadStatus,
  UploadWindowProps,
  UploadWindowContentProps,
} from "@/types/features/upload";

import { FileTypeSelector, DropZone } from "./upload-form-controls.client";
import { UploadProgressIndicator } from "./upload-progress-indicator.client";

const DEFAULT_UPLOAD_WINDOW_ID = "upload-window";

/** HTTP status code range for successful responses */
const HTTP_SUCCESS_MIN = 200;
const HTTP_SUCCESS_MAX = 300;

function getUploadErrorMessage(responseText: string): string {
  const trimmed = responseText.trim();
  if (!trimmed) return "Upload failed";

  try {
    const parsed: unknown = JSON.parse(trimmed);
    const result = UploadResponseSchema.safeParse(parsed);
    if (result.success && !result.data.success && result.data.error) {
      return result.data.error;
    }
  } catch (error) {
    console.warn("[Upload] Failed to parse error response:", error);
  }

  return trimmed;
}

// =============================================================================
// UPLOAD WINDOW CONTENT
// =============================================================================

function UploadWindowContentInner({
  windowState,
  onClose,
  onMinimize,
  onMaximize,
  windowTitle,
}: UploadWindowContentProps): React.JSX.Element {
  const isMaximized = windowState === "maximized";
  const formattedTitle = windowTitle ?? "~/upload";

  // State
  const [fileType, setFileType] = useState<UploadFileType>("book-pdf");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [uploadStatus, setUploadStatus] = useState<UploadStatus>("idle");
  const [uploadProgress, setUploadProgress] = useState(0);
  const [statusMessage, setStatusMessage] = useState("");

  const config = FILE_TYPE_CONFIGS[fileType];

  // Handle file selection
  const handleFileDrop = useCallback(
    (file: File) => {
      setSelectedFile(file);
      setValidationError(null);
      setUploadStatus("idle");

      // Validate the file
      const validation = validateFileForType(file, fileType);
      if ("error" in validation) {
        setValidationError(validation.error);
      }
    },
    [fileType],
  );

  // Handle file type change
  const handleFileTypeChange = useCallback(
    (newType: UploadFileType) => {
      setFileType(newType);
      // Re-validate if a file is selected
      if (selectedFile) {
        const validation = validateFileForType(selectedFile, newType);
        if ("error" in validation) {
          setValidationError(validation.error);
        } else {
          setValidationError(null);
        }
      }
    },
    [selectedFile],
  );

  // Handle upload
  const handleUpload = useCallback(async () => {
    if (!selectedFile || validationError) return;

    setUploadStatus("validating");
    setUploadProgress(0);
    setStatusMessage("Validating file...");

    try {
      // Simulate validation delay
      await new Promise((resolve) => setTimeout(resolve, 500));

      setUploadStatus("uploading");
      setStatusMessage("Uploading to storage...");

      // Create form data
      const formData = new FormData();
      formData.append("file", selectedFile);
      formData.append("fileType", fileType);

      // Upload with progress tracking
      const xhr = new XMLHttpRequest();

      await new Promise<void>((resolve, reject) => {
        xhr.upload.addEventListener("progress", (e) => {
          if (e.lengthComputable) {
            const percent = Math.round((e.loaded / e.total) * 100);
            setUploadProgress(percent);
          }
        });

        xhr.addEventListener("load", () => {
          if (xhr.status >= HTTP_SUCCESS_MIN && xhr.status < HTTP_SUCCESS_MAX) {
            try {
              const parsed: unknown = JSON.parse(xhr.responseText);
              const result = UploadResponseSchema.safeParse(parsed);

              if (!result.success) {
                // Invalid response format - log for debugging but reject clearly
                console.error("[Upload] Invalid response format:", result.error);
                reject(new Error("Invalid response format from server"));
                return;
              }

              const response = result.data;
              if (!response.success) {
                reject(new Error(response.error ?? "Upload failed"));
                return;
              }
              resolve();
            } catch {
              // Non-JSON response on 2xx is unexpected - reject with clear error
              reject(new Error("Server returned invalid response format"));
            }
          } else {
            reject(new Error(getUploadErrorMessage(xhr.responseText)));
          }
        });

        xhr.addEventListener("error", () => reject(new Error("Network error")));

        xhr.open("POST", "/api/upload");
        xhr.send(formData);
      });

      setUploadProgress(100);
      setUploadStatus("success");
      setStatusMessage("Document uploaded successfully!");
    } catch (error) {
      setUploadStatus("error");
      setStatusMessage(error instanceof Error ? error.message : "Upload failed");
    }
  }, [selectedFile, validationError, fileType]);

  // Reset form
  const handleReset = useCallback(() => {
    setSelectedFile(null);
    setValidationError(null);
    setUploadStatus("idle");
    setUploadProgress(0);
    setStatusMessage("");
  }, []);

  const isUploading =
    uploadStatus === "validating" || uploadStatus === "uploading" || uploadStatus === "processing";
  const canUpload = selectedFile && !validationError && !isUploading;

  return (
    <div
      className={cn(
        "bg-white dark:bg-gray-900 rounded-lg shadow-lg border border-gray-200 dark:border-gray-800 overflow-hidden",
        "transition-all duration-300 ease-in-out",
        isMaximized
          ? "fixed inset-0 top-16 bottom-16 md:bottom-4 max-w-none m-0 z-40"
          : "relative max-w-2xl mx-auto mt-8",
      )}
    >
      {/* Window header */}
      <div className="border-b border-gray-200 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/50 p-4 sticky top-0 z-10">
        <div className="flex items-center justify-between">
          <div className="flex items-center">
            <WindowControls onClose={onClose} onMinimize={onMinimize} onMaximize={onMaximize} />
            <h1 className="text-xl font-mono ml-4">
              <Link href="/upload-file" className="hover:underline">
                {formattedTitle}
              </Link>
            </h1>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs font-mono text-gray-400 dark:text-gray-500 uppercase tracking-wider">
              Document Archive
            </span>
          </div>
        </div>
      </div>

      {/* Window content */}
      <div className={cn("p-6", isMaximized ? "overflow-y-auto h-[calc(100%-64px)]" : "")}>
        {/* Intro text */}
        <div className="mb-6">
          <p className="text-gray-600 dark:text-gray-300 text-sm leading-relaxed">
            Upload books to the document archive. Files are stored securely and processed for
            semantic search via vector embeddings.
          </p>
        </div>

        {/* File type selector */}
        <div className="mb-6">
          <FileTypeSelector
            value={fileType}
            onChange={handleFileTypeChange}
            isDisabled={isUploading}
          />
        </div>

        {/* Drop zone */}
        <div className="mb-6">
          <DropZone
            onFileDrop={handleFileDrop}
            acceptedExtensions={config.extensions}
            acceptedMimeTypes={config.mimeTypes}
            isDisabled={isUploading}
            selectedFile={selectedFile}
            validationError={validationError}
          />
        </div>

        {/* Upload progress */}
        <UploadProgressIndicator
          status={uploadStatus}
          progress={uploadProgress}
          message={statusMessage}
        />

        {/* Action buttons */}
        <div className="mt-6 flex gap-3">
          {uploadStatus === "success" ? (
            <button
              type="button"
              onClick={handleReset}
              className={cn(
                "flex-1 px-6 py-3 font-mono text-sm",
                "bg-emerald-600 hover:bg-emerald-700",
                "text-white",
                "rounded-lg",
                "transition-all duration-200",
                "focus:outline-none focus:ring-2 focus:ring-emerald-500/50",
              )}
            >
              Upload Another
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  void handleUpload();
                }}
                disabled={!canUpload}
                className={cn(
                  "flex-1 px-6 py-3 font-mono text-sm",
                  "bg-emerald-600 hover:bg-emerald-700",
                  "text-white",
                  "rounded-lg",
                  "transition-all duration-200",
                  "focus:outline-none focus:ring-2 focus:ring-emerald-500/50",
                  "disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-emerald-600",
                  "flex items-center justify-center gap-2",
                )}
              >
                {isUploading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Processing...
                  </>
                ) : (
                  <>
                    <Upload className="w-4 h-4" />
                    Upload & Index
                  </>
                )}
              </button>
              {selectedFile && !isUploading && (
                <button
                  type="button"
                  onClick={handleReset}
                  className={cn(
                    "px-6 py-3 font-mono text-sm",
                    "bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700",
                    "text-gray-700 dark:text-gray-300",
                    "rounded-lg",
                    "transition-all duration-200",
                    "focus:outline-none focus:ring-2 focus:ring-gray-500/50",
                  )}
                >
                  Clear
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// =============================================================================
// UPLOAD WINDOW (Main Export)
// =============================================================================

export function UploadWindow({ windowTitle, windowId }: UploadWindowProps) {
  const uniqueId = windowId ?? DEFAULT_UPLOAD_WINDOW_ID;
  const restoreTitle = "Restore Upload";

  const {
    windowState,
    close: closeWindow,
    minimize: minimizeWindow,
    maximize: maximizeWindow,
    isRegistered,
  }: RegisteredWindowState = useRegisteredWindowState(
    uniqueId,
    Upload as LucideIcon,
    restoreTitle,
    "normal",
  );

  // Closed or minimized windows are hidden
  if (windowState === "closed" || windowState === "minimized") {
    return null;
  }

  return (
    <Suspense fallback={<div className="min-h-[400px] animate-pulse" />}>
      <UploadWindowContentInner
        windowState={isRegistered ? windowState : "normal"}
        onClose={closeWindow}
        onMinimize={minimizeWindow}
        onMaximize={maximizeWindow}
        windowTitle={windowTitle}
      />
    </Suspense>
  );
}
