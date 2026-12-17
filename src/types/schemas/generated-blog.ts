import { z } from "zod/v4";

export const serializedMdxContentSchema = z.object({
  compiledSource: z.string(),
  scope: z.record(z.string(), z.never()),
  frontmatter: z.record(z.string(), z.never()),
});

export const generatedBlogPostSchema = z.object({
  fileName: z.string().min(1),
  id: z.string().min(1),
  title: z.string().min(1),
  slug: z.string().min(1),
  excerpt: z.string().min(1),
  content: serializedMdxContentSchema,
  rawContent: z.string().optional(),
  publishedAt: z.string().min(1),
  updatedAt: z.string().min(1).optional(),
  authorId: z.string().min(1),
  tags: z.array(z.string()),
  readingTime: z.number().optional(),
  coverImage: z.string().optional(),
  coverImageBlurDataURL: z.string().optional(),
  draft: z.boolean().optional(),
});

export const generatedBlogBundleSchema = z.object({
  generatedAt: z.string().nullable(),
  posts: z.array(generatedBlogPostSchema),
});

export type GeneratedBlogPostSnapshot = z.infer<typeof generatedBlogPostSchema>;
