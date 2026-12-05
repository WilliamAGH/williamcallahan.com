"use client";

import { cn } from "@/lib/utils";
import { CheckCircle2, AlertCircle, Loader2 } from "lucide-react";
import type { UploadProgressIndicatorProps } from "@/types/features/upload";

// =============================================================================
// UPLOAD PROGRESS
// =============================================================================

export function UploadProgressIndicator({
  status,
  progress,
  message,
}: UploadProgressIndicatorProps) {
  if (status === "idle") return null;

  const getStatusIcon = () => {
    switch (status) {
      case "validating":
      case "uploading":
      case "processing":
        return <Loader2 className="w-5 h-5 animate-spin" />;
      case "success":
        return <CheckCircle2 className="w-5 h-5" />;
      case "error":
        return <AlertCircle className="w-5 h-5" />;
      default:
        return null;
    }
  };

  const getStatusColor = () => {
    switch (status) {
      case "success":
        return "text-emerald-600 dark:text-emerald-400";
      case "error":
        return "text-red-600 dark:text-red-400";
      default:
        return "text-blue-600 dark:text-blue-400";
    }
  };

  const getProgressColor = () => {
    switch (status) {
      case "success":
        return "bg-emerald-500";
      case "error":
        return "bg-red-500";
      default:
        return "bg-blue-500";
    }
  };

  return (
    <div className="mt-6 p-4 rounded-lg bg-gray-50 dark:bg-gray-800/50 border border-gray-200 dark:border-gray-700">
      <div className="flex items-center gap-3 mb-3">
        <span className={getStatusColor()}>{getStatusIcon()}</span>
        <span className={cn("font-mono text-sm", getStatusColor())}>{message}</span>
      </div>

      {(status === "uploading" || status === "processing") && (
        <div className="relative h-2 bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden">
          <div
            className={cn(
              "absolute inset-y-0 left-0 rounded-full transition-all duration-300 ease-out",
              getProgressColor(),
            )}
            style={{ width: `${progress}%` }}
          />
          {/* Animated shine effect */}
          <div
            className="absolute inset-y-0 left-0 w-full animate-pulse"
            style={{
              background: "linear-gradient(90deg, transparent, rgba(255,255,255,0.2), transparent)",
              animation: "shimmer 2s infinite",
            }}
          />
        </div>
      )}
    </div>
  );
}
