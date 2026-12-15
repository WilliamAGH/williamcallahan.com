import rehypePrism from "@mapbox/rehype-prism";
import type { MDXRemoteSerializeResult } from "next-mdx-remote";
import { serialize } from "next-mdx-remote/serialize";
import rehypeAutolinkHeadings from "rehype-autolink-headings";
import rehypeSlug from "rehype-slug";
import remarkGfm from "remark-gfm";

const LEGACY_PARAGRAPH_WRAPPER_TAGS = ["BackgroundInfo", "CollapseDropdown"] as const;

function normalizeCodeExpressionBlocks(content: string): string {
  return content.replaceAll(
    /<code([^>]*)>\{`([\s\S]*?)`}<\/code>/g,
    (_match, attributes: string, code: string) => {
      const serializedLines = code
        .split("\n")
        .map((line) => JSON.stringify(line))
        .join(", ");
      return `<code${attributes}>{[${serializedLines}].join("\\n")}</code>`;
    },
  );
}

function normalizeParagraphWrappers(content: string): string {
  return LEGACY_PARAGRAPH_WRAPPER_TAGS.reduce((normalizedContent, tagName) => {
    const pattern = new RegExp(`<${tagName}(\\b[^>]*)>([\\s\\S]*?)</${tagName}>`, "g");
    return normalizedContent.replaceAll(
      pattern,
      (_match, attributes: string, innerContent: string) => {
        const normalizedInnerContent = innerContent
          .replaceAll(/<p(\s[^>]*)?>/g, "<div$1>")
          .replaceAll("</p>", "</div>");
        return `<${tagName}${attributes ?? ""}>${normalizedInnerContent}</${tagName}>`;
      },
    );
  }, content);
}

export function normalizeBlogMdxContent(content: string): string {
  return normalizeParagraphWrappers(normalizeCodeExpressionBlocks(content))
    .replaceAll(/```cmd\b/g, "```batch")
    .replaceAll(/```dos\b/g, "```batch")
    .replaceAll(/```ps\b/g, "```powershell")
    .replaceAll(/```ps1\b/g, "```powershell");
}

export async function serializeBlogMdxContent(content: string): Promise<MDXRemoteSerializeResult> {
  return serialize(normalizeBlogMdxContent(content), {
    mdxOptions: {
      development: false,
      remarkPlugins: [remarkGfm],
      rehypePlugins: [rehypePrism, rehypeSlug, rehypeAutolinkHeadings],
    },
    scope: {},
    parseFrontmatter: false,
    blockJS: false,
    blockDangerousJS: true,
  });
}
