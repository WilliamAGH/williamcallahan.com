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
      crawlStatus: "blocked",
    },
  })),
});

export const smokeLogoPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1e0AAAAASUVORK5CYII=",
  "base64",
);
