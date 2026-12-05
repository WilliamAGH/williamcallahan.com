"use client";

import React, { useState, useCallback, useRef } from "react";
import { cn } from "@/lib/utils";
import { Upload, FileText } from "lucide-react";
import { FILE_TYPE_CONFIGS, type UploadFileType } from "@/types/schemas/upload";
import type { FileTypeSelectorProps, DropZoneProps } from "@/types/features/upload";

import { formatUploadFileSize } from "./upload-file-size";

// =============================================================================
// FILE TYPE SELECTOR
// =============================================================================

export function FileTypeSelector({ value, onChange, isDisabled }: FileTypeSelectorProps) {
  const options = Object.values(FILE_TYPE_CONFIGS);

  return (
    <div className="relative">
      <label
        htmlFor="file-type-select"
        className="block text-xs font-mono uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-2"
      >
        Document Type
      </label>
      <select
        id="file-type-select"
        value={value}
        onChange={(e) => onChange(e.target.value as UploadFileType)}
        disabled={isDisabled}
        className={cn(
          "w-full px-4 py-3 font-mono text-sm",
          "bg-gray-50 dark:bg-gray-800/50",
          "border-2 border-gray-200 dark:border-gray-700",
          "rounded-lg",
          "text-gray-900 dark:text-gray-100",
          "focus:outline-none focus:border-emerald-500 dark:focus:border-emerald-400",
          "focus:ring-2 focus:ring-emerald-500/20 dark:focus:ring-emerald-400/20",
          "transition-all duration-200",
          "cursor-pointer",
          "disabled:opacity-50 disabled:cursor-not-allowed",
          // Custom arrow styling
          "appearance-none",
          "bg-no-repeat bg-right",
          "pr-10",
        )}
        style={{
          backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%236b7280' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")`,
          backgroundPosition: "right 12px center",
        }}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

// =============================================================================
// DROP ZONE
// =============================================================================

export function DropZone({
  onFileDrop,
  acceptedExtensions,
  acceptedMimeTypes,
  isDisabled,
  selectedFile,
  validationError,
}: DropZoneProps) {
  const [isDragActive, setIsDragActive] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragActive(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragActive(false);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragActive(false);

      if (isDisabled) return;

      const files = e.dataTransfer.files;
      const firstFile = files[0];
      if (firstFile) {
        onFileDrop(firstFile);
      }
    },
    [isDisabled, onFileDrop],
  );

  const handleFileSelect = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      const firstFile = files?.[0];
      if (firstFile) {
        onFileDrop(firstFile);
      }
    },
    [onFileDrop],
  );

  const handleClick = useCallback(() => {
    if (!isDisabled) {
      inputRef.current?.click();
    }
  }, [isDisabled]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if ((e.key === "Enter" || e.key === " ") && !isDisabled) {
        e.preventDefault();
        inputRef.current?.click();
      }
    },
    [isDisabled],
  );

  return (
    <div className="relative">
      <label
        htmlFor="file-upload-input"
        className="block text-xs font-mono uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-2"
      >
        Select File
      </label>

      {/* Hidden file input */}
      <input
        id="file-upload-input"
        ref={inputRef}
        type="file"
        accept={acceptedMimeTypes.join(",")}
        onChange={handleFileSelect}
        disabled={isDisabled}
        className="hidden"
        aria-label="File upload input"
      />

      {/* Drop zone */}
      <button
        type="button"
        tabIndex={isDisabled ? -1 : 0}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        onDragEnter={handleDragEnter}
        onDragLeave={handleDragLeave}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        className={cn(
          "relative overflow-hidden",
          "min-h-[200px]",
          "rounded-xl",
          "border-2 border-dashed",
          "transition-all duration-300 ease-out",
          "cursor-pointer",
          "focus:outline-none focus:ring-2 focus:ring-emerald-500/50",
          // Geometric background pattern
          "bg-gradient-to-br from-gray-50 to-gray-100 dark:from-gray-800/30 dark:to-gray-900/50",
          // State-based styling
          isDisabled && "opacity-50 cursor-not-allowed",
          isDragActive
            ? "border-emerald-500 dark:border-emerald-400 bg-emerald-50/50 dark:bg-emerald-900/20 scale-[1.02]"
            : validationError
              ? "border-red-400 dark:border-red-500"
              : selectedFile
                ? "border-emerald-400 dark:border-emerald-500"
                : "border-gray-300 dark:border-gray-600 hover:border-gray-400 dark:hover:border-gray-500",
        )}
      >
        {/* Geometric grid pattern overlay */}
        <div
          className="absolute inset-0 opacity-[0.03] dark:opacity-[0.05] pointer-events-none"
          style={{
            backgroundImage: `
              linear-gradient(to right, currentColor 1px, transparent 1px),
              linear-gradient(to bottom, currentColor 1px, transparent 1px)
            `,
            backgroundSize: "20px 20px",
          }}
        />

        {/* Content */}
        <div className="relative z-10 flex flex-col items-center justify-center h-full min-h-[200px] p-8">
          {selectedFile ? (
            <>
              <div
                className={cn(
                  "w-16 h-16 rounded-xl flex items-center justify-center mb-4",
                  "bg-emerald-100 dark:bg-emerald-900/30",
                  "text-emerald-600 dark:text-emerald-400",
                )}
              >
                <FileText className="w-8 h-8" />
              </div>
              <p className="font-mono text-sm text-gray-900 dark:text-gray-100 mb-1 text-center break-all max-w-full px-4">
                {selectedFile.name}
              </p>
              <p className="font-mono text-xs text-gray-500 dark:text-gray-400">
                {formatUploadFileSize(selectedFile.size)}
              </p>
              {validationError && (
                <p className="mt-3 text-sm text-red-600 dark:text-red-400 text-center">
                  {validationError}
                </p>
              )}
            </>
          ) : (
            <>
              <div
                className={cn(
                  "w-16 h-16 rounded-xl flex items-center justify-center mb-4",
                  "bg-gray-200/50 dark:bg-gray-700/50",
                  "text-gray-400 dark:text-gray-500",
                  "transition-all duration-300",
                  isDragActive &&
                    "bg-emerald-100 dark:bg-emerald-900/30 text-emerald-500 dark:text-emerald-400 scale-110",
                )}
              >
                <Upload className="w-8 h-8" />
              </div>
              <p className="font-mono text-sm text-gray-600 dark:text-gray-300 mb-1">
                {isDragActive ? "Drop file here" : "Drag & drop or click to browse"}
              </p>
              <p className="font-mono text-xs text-gray-400 dark:text-gray-500">
                Accepted: {acceptedExtensions.join(", ")}
              </p>
            </>
          )}
        </div>
      </button>
    </div>
  );
}
