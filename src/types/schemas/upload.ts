/**
 * Upload Feature Zod Schemas
 * @module types/schemas/upload
 * @description
 * Zod schemas for validating file upload requests and responses.
 * Used at API boundaries to ensure type safety.
 */

import { z } from "zod/v4";

// =============================================================================
// FILE TYPE SCHEMAS
// =============================================================================

/**
 * Valid file type identifiers
 */
export const UploadFileTypeSchema = z.enum(["book-pdf", "book-epub"]);
export type UploadFileType = z.infer<typeof UploadFileTypeSchema>;

/**
 * File type configuration with validation rules
 */
export const FileTypeConfigSchema = z.object({
  value: UploadFileTypeSchema,
  label: z.string(),
  mimeTypes: z.array(z.string()),
  extensions: z.array(z.string()),
  maxSizeBytes: z.number().positive(),
});
export type FileTypeConfig = z.infer<typeof FileTypeConfigSchema>;

// =============================================================================
// API REQUEST/RESPONSE SCHEMAS
// =============================================================================

/**
 * Upload initiation request
 */
export const UploadRequestSchema = z.object({
  fileType: UploadFileTypeSchema,
  fileName: z.string().min(1).max(255),
  fileSize: z
    .number()
    .positive()
    .max(100 * 1024 * 1024), // Max 100MB
  contentType: z.string().min(1),
});
export type UploadRequest = z.infer<typeof UploadRequestSchema>;

/**
 * Upload initiation response
 */
export const UploadResponseSchema = z.object({
  success: z.boolean(),
  uploadUrl: z.url().optional(),
  s3Key: z.string().optional(),
  error: z.string().optional(),
});
export type UploadResponse = z.infer<typeof UploadResponseSchema>;

/**
 * Upload completion request (after file is uploaded to S3)
 */
export const UploadCompleteRequestSchema = z.object({
  s3Key: z.string().min(1),
  fileType: UploadFileTypeSchema,
  fileName: z.string().min(1),
});
export type UploadCompleteRequest = z.infer<typeof UploadCompleteRequestSchema>;

/**
 * Upload completion response
 */
export const UploadCompleteResponseSchema = z.object({
  success: z.boolean(),
  vectorIndexStatus: z.enum(["indexed", "cached", "disabled", "skipped"]).optional(),
  processingTimeMs: z.number().optional(),
  error: z.string().optional(),
});
export type UploadCompleteResponse = z.infer<typeof UploadCompleteResponseSchema>;

// =============================================================================
// ADMIN DESTINATION UPLOAD SCHEMAS
// =============================================================================

export const UploadDestinationSchema = z.enum([
  "books/epubs/",
  "books/covers/",
  "images/",
  "documents/",
]);
export type UploadDestination = z.infer<typeof UploadDestinationSchema>;

export const UploadDestinationConfigSchema = z.object({
  destination: UploadDestinationSchema,
  label: z.string(),
  extensions: z.array(z.string()).readonly(),
  mimeTypes: z.array(z.string()).readonly(),
  acceptAttribute: z.string(),
  maxSizeBytes: z.number().positive(),
  triggersIngestion: z.boolean(),
});
export type UploadDestinationConfig = z.infer<typeof UploadDestinationConfigSchema>;

const BYTES_PER_MIB = 1024 * 1024;
const EPUB_MAX_MIB = 50;
const COVER_MAX_MIB = 15;
const IMAGE_MAX_MIB = 25;
const DOCUMENT_MAX_MIB = 100;

export const UPLOAD_DESTINATION_CONFIGS: {
  readonly [K in UploadDestination]: UploadDestinationConfig;
} = {
  "books/epubs/": {
    destination: "books/epubs/",
    label: "Book EPUBs",
    extensions: [".epub"],
    mimeTypes: ["application/epub+zip", "application/octet-stream", ""],
    acceptAttribute: ".epub,application/epub+zip",
    maxSizeBytes: EPUB_MAX_MIB * BYTES_PER_MIB,
    triggersIngestion: true,
  },
  "books/covers/": {
    destination: "books/covers/",
    label: "Book covers",
    extensions: [".jpg", ".jpeg", ".png", ".webp"],
    mimeTypes: ["image/jpeg", "image/png", "image/webp"],
    acceptAttribute: ".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp",
    maxSizeBytes: COVER_MAX_MIB * BYTES_PER_MIB,
    triggersIngestion: false,
  },
  "images/": {
    destination: "images/",
    label: "Images",
    extensions: [".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg", ".avif"],
    mimeTypes: [
      "image/jpeg",
      "image/png",
      "image/webp",
      "image/gif",
      "image/svg+xml",
      "image/avif",
    ],
    acceptAttribute: ".jpg,.jpeg,.png,.webp,.gif,.svg,.avif,image/*",
    maxSizeBytes: IMAGE_MAX_MIB * BYTES_PER_MIB,
    triggersIngestion: false,
  },
  "documents/": {
    destination: "documents/",
    label: "Documents",
    extensions: [".pdf", ".txt", ".md"],
    mimeTypes: ["application/pdf", "text/plain", "text/markdown", ""],
    acceptAttribute: ".pdf,.txt,.md,application/pdf,text/plain,text/markdown",
    maxSizeBytes: DOCUMENT_MAX_MIB * BYTES_PER_MIB,
    triggersIngestion: false,
  },
};

export const UPLOAD_DESTINATION_OPTIONS: readonly UploadDestinationConfig[] = [
  UPLOAD_DESTINATION_CONFIGS["books/epubs/"],
  UPLOAD_DESTINATION_CONFIGS["books/covers/"],
  UPLOAD_DESTINATION_CONFIGS["images/"],
  UPLOAD_DESTINATION_CONFIGS["documents/"],
];

export const AdminIngestionSummarySchema = z.object({
  status: z.enum(["complete", "cached", "skipped", "failed"]),
  bookId: z.string().optional(),
  bookSlug: z.string().optional(),
  title: z.string().optional(),
  chunksIndexed: z.number().int().nonnegative().optional(),
  totalWords: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
});
export type AdminIngestionSummary = z.infer<typeof AdminIngestionSummarySchema>;

export const AdminUploadOutcomeSchema = z.object({
  success: z.boolean(),
  s3Key: z.string().optional(),
  url: z.string().optional(),
  destination: UploadDestinationSchema.optional(),
  fileName: z.string().optional(),
  fileSize: z.number().nonnegative().optional(),
  uploadedAt: z.string().optional(),
  ingestion: AdminIngestionSummarySchema.optional(),
  error: z.string().optional(),
});
export type AdminUploadOutcome = z.infer<typeof AdminUploadOutcomeSchema>;

export const AdminUploadedAssetSchema = z.object({
  s3Key: z.string(),
  url: z.string(),
  destination: UploadDestinationSchema,
  fileName: z.string(),
  fileSize: z.number().nonnegative(),
  uploadedAt: z.string(),
  ingestion: AdminIngestionSummarySchema.optional(),
});
export type AdminUploadedAsset = z.infer<typeof AdminUploadedAssetSchema>;

export function validateFileForDestination(
  file: File,
  destination: UploadDestination,
): { valid: true } | { valid: false; error: string } {
  const config = UPLOAD_DESTINATION_CONFIGS[destination];

  if (file.size > config.maxSizeBytes) {
    const maxSizeMiB = Math.round(config.maxSizeBytes / BYTES_PER_MIB);
    return {
      valid: false,
      error: `File exceeds the ${maxSizeMiB} MB limit for ${config.label}`,
    };
  }

  const lowerName = file.name.toLowerCase();
  const hasValidExtension = config.extensions.some((ext) => lowerName.endsWith(ext));
  if (!hasValidExtension) {
    return {
      valid: false,
      error: `Expected ${config.extensions.join(", ")} for ${config.label}`,
    };
  }

  const normalizedMime = file.type.trim().toLowerCase();
  if (normalizedMime && !config.mimeTypes.includes(normalizedMime)) {
    return {
      valid: false,
      error: `Unsupported content type ${file.type} for ${config.label}`,
    };
  }

  return { valid: true };
}

// =============================================================================
// FILE TYPE CONFIGURATIONS
// =============================================================================

/**
 * Supported file type configurations
 * These define the validation rules for each file type
 */
export const FILE_TYPE_CONFIGS: Record<UploadFileType, FileTypeConfig> = {
  "book-pdf": {
    value: "book-pdf",
    label: "Book - PDF",
    mimeTypes: ["application/pdf"],
    extensions: [".pdf"],
    maxSizeBytes: 100 * 1024 * 1024, // 100MB
  },
  "book-epub": {
    value: "book-epub",
    label: "Book - ePub",
    mimeTypes: ["application/epub+zip"],
    extensions: [".epub"],
    maxSizeBytes: 50 * 1024 * 1024, // 50MB
  },
};

/**
 * Get accepted MIME types for a file type
 */
export function getAcceptedMimeTypes(fileType: UploadFileType): string[] {
  return FILE_TYPE_CONFIGS[fileType].mimeTypes;
}

/**
 * Get accepted file extensions for a file type
 */
export function getAcceptedExtensions(fileType: UploadFileType): string[] {
  return FILE_TYPE_CONFIGS[fileType].extensions;
}

/**
 * Validate file against type configuration
 */
export function validateFileForType(
  file: File,
  fileType: UploadFileType,
): { valid: true } | { valid: false; error: string } {
  const config = FILE_TYPE_CONFIGS[fileType];

  // Check file size
  if (file.size > config.maxSizeBytes) {
    const maxSizeMB = Math.round(config.maxSizeBytes / (1024 * 1024));
    return {
      valid: false,
      error: `File size exceeds maximum of ${maxSizeMB}MB for ${config.label}`,
    };
  }

  // Check MIME type
  if (!config.mimeTypes.includes(file.type)) {
    return {
      valid: false,
      error: `Invalid file type. Expected ${config.mimeTypes.join(" or ")} for ${config.label}`,
    };
  }

  // Check extension
  const fileName = file.name.toLowerCase();
  const hasValidExtension = config.extensions.some((ext) => fileName.endsWith(ext));
  if (!hasValidExtension) {
    return {
      valid: false,
      error: `Invalid file extension. Expected ${config.extensions.join(" or ")} for ${config.label}`,
    };
  }

  return { valid: true };
}
