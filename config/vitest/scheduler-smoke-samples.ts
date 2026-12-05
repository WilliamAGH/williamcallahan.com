import { bookmarksApiResponseSchema } from "../../src/types/schemas/bookmark";

const timestamp = "2026-06-10T00:00:00.000Z";
export const smokeBookmarks = bookmarksApiResponseSchema.parse({
  nextCursor: null,
  bookmarks: ["orchard", "harbor"].map((name) => ({
    id: `smoke-${name}`,
    createdAt: timestamp,
    modifiedAt: timestamp,
    title: `Scheduler smoke ${name}`,
    archived: false,
    favourited: false,
    note: null,
    summary: null,
    tags: [{ id: name, name, attachedBy: "user" }],
    content: {
      type: "link",
      url: `https://${name}.example/`,
      title: `Scheduler smoke ${name}`,
      description: `Synthetic bookmark for the ${name} tag.`,
      crawlStatus: "success",
    },
  })),
});

/** Each sample's page, served by the child's preload so OpenGraph enrichment stays offline. */
export function smokeOpenGraphPage(url: URL): string | undefined {
  const sample = smokeBookmarks.bookmarks.find(({ content }) => content.url === url.href);
  return (
    sample &&
    `<html><head><meta property="og:title" content="OpenGraph ${sample.id}">` +
      `<meta property="og:image" content="${url.origin}/og.png"></head></html>`
  );
}

/** A 16x16 PNG: the image persister refuses images under 100 bytes as broken. */
export const smokeOpenGraphPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAPoAAAD6AG1e1JrAAADG0lEQVQozwEQA+/8AAD/AAH+BwL9DgP8FQT7HAX6Iwb5Kgf4MQj3OAn2Pwr1Rgv0TQzzVA3yWw7xYg/waQAQ73AR7ncS7X4T7IUU64wV6pMW6ZoX6KEY56gZ5q8a5bYb5L0c48Qd4sse4dIf4NkAIN/gId7nIt3uI9z1JNv8JdoDJtkKJ9gRKNcYKdYfKtUmK9QtLNM0LdI7LtFCL9BJADDPUDHOVzLNXjPMZTTLbDXKczbJejfIgTjHiDnGjzrFljvEnTzDpD3Cqz7Bsj/AuQBAv8BBvsdCvc5DvNVEu9xFuuNGuepHuPFIt/hJtv9KtQZLtA1MsxRNshtOsSJPsCkAUK8wUa43Uq0+U6xFVKtMVapTVqlaV6hhWKdoWaZvWqV2W6R9XKOEXaKLXqGSX6CZAGCfoGGep2KdrmOctWSbvGWaw2aZymeY0WiX2GmW32qV5muU7WyT9G2S+26RAm+QCQBwjxBxjhdyjR5zjCV0iyx1ijN2iTp3iEF4h0h5hk96hVZ7hF18g2R9gmt+gXJ/gHkAgH+AgX6Hgn2Og3yVhHuchXqjhnmqh3ixiHe4iXa/inXGi3TNjHPUjXLbjnHij3DpAJBv8JFu95Jt/pNsBZRrDJVqE5ZpGpdoIZhnKJlmL5plNptkPZxjRJ1iS55hUp9gWQCgX2ChXmeiXW6jXHWkW3ylWoOmWYqnWJGoV5ipVp+qVaarVK2sU7StUruuUcKvUMkAsE/QsU7Xsk3es0zltEvstUrztkn6t0gBuEcIuUYPukUWu0QdvEMkvUIrvkEyv0A5AMA/QME+R8I9TsM8VcQ7XMU6Y8Y5asc4ccg3eMk2f8o1hss0jcwzlM0ym84xos8wqQDQL7DRLrfSLb7TLMXUK8zVKtPWKdrXKOHYJ+jZJu/aJfbbJP3cIwTdIgveIRLfIBkA4B8g4R4n4h0u4xw15Bs85RpD5hlK5xhR6BdY6RZf6hVm6xRt7BN07RJ77hGC7xCJAPAPkPEOl/INnvMMpfQLrPUKs/YJuvcIwfgHyPkGz/oF1vsE3fwD5P0C6/4B8v8A+bqQfpAnZP9oAAAAAElFTkSuQmCC",
  "base64",
);

export const smokeLogoPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1e0AAAAASUVORK5CYII=",
  "base64",
);
