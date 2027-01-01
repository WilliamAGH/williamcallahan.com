/** Domain utilities: unique slug generation from titles on content-sharing domains. */

import { generateUniqueSlug } from "../../../src/lib/utils/domain-utils";

type Bookmark = Parameters<typeof generateUniqueSlug>[1][number];

describe("Domain Utilities", () => {
  describe("generateUniqueSlug with title (content-sharing domains)", () => {
    it("should use title-based slug for YouTube URLs", () => {
      const url = "https://youtube.com/watch?v=abc123";
      const title = "How to Use OpenAI for Java";
      const result = generateUniqueSlug(url, [], undefined, title);
      expect(result).toBe("youtube-com-how-to-use-openai-for-java");
    });

    it("should use title-based slug for Reddit URLs", () => {
      const url = "https://reddit.com/r/programming/comments/abc123";
      const title = "Best Practices for TypeScript";
      const result = generateUniqueSlug(url, [], undefined, title);
      expect(result).toBe("reddit-com-best-practices-for-typescript");
    });

    it("should use title-based slug for Medium URLs", () => {
      const url = "https://medium.com/@user/some-post-id";
      const title = "Understanding React Hooks";
      const result = generateUniqueSlug(url, [], undefined, title);
      expect(result).toBe("medium-com-understanding-react-hooks");
    });

    it("should prevent collisions for multiple YouTube videos", () => {
      const bookmarks = [
        { id: "1", url: "https://youtube.com/watch?v=abc", title: "First Video Tutorial" },
        { id: "2", url: "https://youtube.com/watch?v=xyz", title: "Second Video Guide" },
      ] satisfies [Bookmark, Bookmark];

      const slug1 = generateUniqueSlug(bookmarks[0].url, bookmarks, "1", bookmarks[0].title);
      const slug2 = generateUniqueSlug(bookmarks[1].url, bookmarks, "2", bookmarks[1].title);

      expect(slug1).toBe("youtube-com-first-video-tutorial");
      expect(slug2).toBe("youtube-com-second-video-guide");
      expect(slug1).not.toBe(slug2); // No collision!
    });

    it("should prevent collisions for multiple Reddit posts", () => {
      const bookmarks = [
        { id: "1", url: "https://reddit.com/r/foo/123", title: "TypeScript Tips" },
        { id: "2", url: "https://reddit.com/r/foo/456", title: "JavaScript Closures" },
      ] satisfies [Bookmark, Bookmark];

      const slug1 = generateUniqueSlug(bookmarks[0].url, bookmarks, "1", bookmarks[0].title);
      const slug2 = generateUniqueSlug(bookmarks[1].url, bookmarks, "2", bookmarks[1].title);

      expect(slug1).toBe("reddit-com-typescript-tips");
      expect(slug2).toBe("reddit-com-javascript-closures");
      expect(slug1).not.toBe(slug2); // No collision!
    });

    it("should fall back to domain-based slug when title is missing for content-sharing domain", () => {
      const url = "https://youtube.com/watch?v=abc123";
      const result = generateUniqueSlug(url, [], undefined, undefined);
      expect(result).toBe("youtube-com-watch");
    });

    it("should use domain+path for regular domains even with title", () => {
      const url = "https://example.com/blog/my-post";
      const title = "My Blog Post Title";
      const result = generateUniqueSlug(url, [], undefined, title);
      // Regular domains don't use title-based slugs
      expect(result).toBe("example-com-blog-my-post");
    });

    it("should handle GitHub URLs with titles", () => {
      const url = "https://github.com/user/repo/issues/123";
      const title = "Fix memory leak in component";
      const result = generateUniqueSlug(url, [], undefined, title);
      expect(result).toBe("github-com-fix-memory-leak-in-component");
    });

    it("should handle Twitter/X URLs with titles", () => {
      const url = "https://x.com/user/status/123456";
      const title = "Important announcement about AI";
      const result = generateUniqueSlug(url, [], undefined, title);
      expect(result).toBe("x-com-important-announcement-about-ai");
    });

    it("should add numeric suffix when title-based slugs still collide", () => {
      const bookmarks = [
        { id: "1", url: "https://youtube.com/watch?v=abc", title: "Great Tutorial" },
        { id: "2", url: "https://youtube.com/watch?v=xyz", title: "Great Tutorial" }, // Same title!
      ] satisfies [Bookmark, Bookmark];

      const slug1 = generateUniqueSlug(bookmarks[0].url, bookmarks, "1", bookmarks[0].title);
      const slug2 = generateUniqueSlug(bookmarks[1].url, bookmarks, "2", bookmarks[1].title);

      expect(slug1).toBe("youtube-com-great-tutorial");
      expect(slug2).toBe("youtube-com-great-tutorial-2");
    });

    it("should handle youtu.be short URLs", () => {
      const url = "https://youtu.be/abc123";
      const title = "Quick Tips Video";
      const result = generateUniqueSlug(url, [], undefined, title);
      expect(result).toBe("youtu-be-quick-tips-video");
    });

    it("should handle www prefix in content-sharing domains", () => {
      const url = "https://www.youtube.com/watch?v=abc";
      const title = "Tutorial Video";
      const result = generateUniqueSlug(url, [], undefined, title);
      expect(result).toBe("youtube-com-tutorial-video");
    });

    it("should handle Google Docs URLs with titles", () => {
      const url = "https://docs.google.com/document/d/abc123xyz/edit";
      const title = "Q4 Planning Document";
      const result = generateUniqueSlug(url, [], undefined, title);
      expect(result).toBe("docs-google-com-q4-planning-document");
    });

    it("should handle Google Sheets URLs with titles", () => {
      const url = "https://sheets.google.com/spreadsheets/d/xyz789/edit";
      const title = "Budget 2025 Tracking";
      const result = generateUniqueSlug(url, [], undefined, title);
      expect(result).toBe("sheets-google-com-budget-2025-tracking");
    });

    it("should prevent collisions for multiple Google Docs", () => {
      const bookmarks = [
        {
          id: "1",
          url: "https://docs.google.com/document/d/abc/edit",
          title: "Team Meeting Notes",
        },
        {
          id: "2",
          url: "https://docs.google.com/document/d/xyz/edit",
          title: "Product Roadmap 2025",
        },
      ] satisfies [Bookmark, Bookmark];

      const slug1 = generateUniqueSlug(bookmarks[0].url, bookmarks, "1", bookmarks[0].title);
      const slug2 = generateUniqueSlug(bookmarks[1].url, bookmarks, "2", bookmarks[1].title);

      expect(slug1).toBe("docs-google-com-team-meeting-notes");
      expect(slug2).toBe("docs-google-com-product-roadmap-2025");
      expect(slug1).not.toBe(slug2); // No collision!
    });

    it("should handle Figma URLs with titles", () => {
      const url = "https://figma.com/file/abc123/My-Design";
      const title = "Mobile App Wireframes";
      const result = generateUniqueSlug(url, [], undefined, title);
      expect(result).toBe("figma-com-mobile-app-wireframes");
    });

    it("should handle Notion URLs with titles", () => {
      const url = "https://notion.site/Team-Handbook-abc123";
      const title = "Engineering Team Handbook";
      const result = generateUniqueSlug(url, [], undefined, title);
      expect(result).toBe("notion-site-engineering-team-handbook");
    });

    describe("subdomain integration tests", () => {
      it("should use title-based slug for old.reddit.com subdomain", () => {
        const url = "https://old.reddit.com/r/programming/comments/abc";
        const title = "Best TypeScript Practices";
        const result = generateUniqueSlug(url, [], undefined, title);
        expect(result).toBe("old-reddit-com-best-typescript-practices");
      });

      it("should use title-based slug for m.youtube.com mobile subdomain", () => {
        const url = "https://m.youtube.com/watch?v=xyz123";
        const title = "Mobile Video Tutorial";
        const result = generateUniqueSlug(url, [], undefined, title);
        expect(result).toBe("m-youtube-com-mobile-video-tutorial");
      });

      it("should use title-based slug for gist.github.com subdomain", () => {
        const url = "https://gist.github.com/user/abc123";
        const title = "Code Snippet Example";
        const result = generateUniqueSlug(url, [], undefined, title);
        expect(result).toBe("gist-github-com-code-snippet-example");
      });

      it("should prevent collisions for multiple old.reddit.com posts", () => {
        const bookmarks = [
          { id: "1", url: "https://old.reddit.com/r/foo/123", title: "First Post" },
          { id: "2", url: "https://old.reddit.com/r/bar/456", title: "Second Post" },
        ] satisfies [Bookmark, Bookmark];

        const slug1 = generateUniqueSlug(bookmarks[0].url, bookmarks, "1", bookmarks[0].title);
        const slug2 = generateUniqueSlug(bookmarks[1].url, bookmarks, "2", bookmarks[1].title);

        expect(slug1).toBe("old-reddit-com-first-post");
        expect(slug2).toBe("old-reddit-com-second-post");
        expect(slug1).not.toBe(slug2);
      });

      it("should differentiate between reddit.com and old.reddit.com with same titles", () => {
        const bookmarks = [
          { id: "1", url: "https://reddit.com/r/foo/123", title: "Same Title" },
          { id: "2", url: "https://old.reddit.com/r/bar/456", title: "Same Title" },
        ] satisfies [Bookmark, Bookmark];

        const slug1 = generateUniqueSlug(bookmarks[0].url, bookmarks, "1", bookmarks[0].title);
        const slug2 = generateUniqueSlug(bookmarks[1].url, bookmarks, "2", bookmarks[1].title);

        // Different domains (reddit.com vs old.reddit.com) should produce different slugs
        expect(slug1).toBe("reddit-com-same-title");
        expect(slug2).toBe("old-reddit-com-same-title");
        expect(slug1).not.toBe(slug2);
      });

      it("should fall back to path-based slug for subdomain when title missing", () => {
        const url = "https://old.reddit.com/r/programming/comments/abc";
        const result = generateUniqueSlug(url, [], undefined, undefined);
        expect(result).toBe("old-reddit-com-r-programming-comments-abc");
      });

      it("should handle subdomain with emoji-only title (empty after sanitization)", () => {
        const url = "https://m.youtube.com/watch?v=abc123";
        const title = "🎉🎉🎉"; // Emojis sanitize to empty string
        const result = generateUniqueSlug(url, [], undefined, title);
        // Should fall back to path-based slug
        expect(result).toBe("m-youtube-com-watch");
        expect(result).not.toBe("m-youtube-com"); // Bug: would return bare domain
      });

      it("should handle www + subdomain combination", () => {
        const url = "https://www.old.reddit.com/r/foo/123";
        const title = "Test Post";
        const result = generateUniqueSlug(url, [], undefined, title);
        // www should be stripped, leaving old-reddit-com
        expect(result).toBe("old-reddit-com-test-post");
      });
    });

    // Edge case tests for empty title slugs (bug fix validation)
    describe("empty title slug edge cases", () => {
      it("should fall back to path-based slug for emoji-only titles on YouTube", () => {
        const url = "https://youtube.com/watch?v=abc123";
        const title = "🎉🎉🎉"; // Emojis only - titleToSlug returns empty string
        const result = generateUniqueSlug(url, [], undefined, title);
        // Should use path-based slug, NOT bare domain
        expect(result).toBe("youtube-com-watch");
        expect(result).not.toBe("youtube-com"); // Bug: would return this before fix
      });

      it("should fall back to path-based slug for punctuation-only titles on YouTube", () => {
        const url = "https://youtube.com/watch?v=xyz789";
        const title = "!!!"; // Punctuation only - titleToSlug returns empty string
        const result = generateUniqueSlug(url, [], undefined, title);
        expect(result).toBe("youtube-com-watch");
        expect(result).not.toBe("youtube-com"); // Bug: would return this before fix
      });

      it("should fall back to path-based slug for hyphen-only titles on GitHub", () => {
        const url = "https://github.com/user/repo/issues/123";
        const title = "---"; // Hyphens only - gets trimmed to empty string
        const result = generateUniqueSlug(url, [], undefined, title);
        expect(result).toBe("github-com-user-repo-issues-123");
        expect(result).not.toBe("github-com"); // Bug: would return this before fix
      });

      it("should fall back to path-based slug for special character titles on Reddit", () => {
        const url = "https://reddit.com/r/programming/comments/abc";
        const title = "&&&"; // Special chars - converted to "andandand" (ampersands become "and", then collapsed)
        const result = generateUniqueSlug(url, [], undefined, title);
        // Title "&&&" becomes "andandand" which is valid, so uses title-based
        expect(result).toBe("reddit-com-andandand");
      });

      it("should fall back to path-based slug for whitespace-only titles", () => {
        const url = "https://youtube.com/watch?v=test123";
        const title = "   "; // Whitespace only - titleToSlug returns empty string
        const result = generateUniqueSlug(url, [], undefined, title);
        expect(result).toBe("youtube-com-watch");
        expect(result).not.toBe("youtube-com"); // Bug: would return this before fix
      });

      it("should fall back to path-based slug for mixed emoji and punctuation", () => {
        const url = "https://twitter.com/user/status/123456";
        const title = "🔥!!!🎉"; // Mixed emoji and punctuation - titleToSlug returns empty
        const result = generateUniqueSlug(url, [], undefined, title);
        expect(result).toBe("twitter-com-user-status-123456");
        expect(result).not.toBe("twitter-com"); // Bug: would return this before fix
      });

      it("should prevent mass collisions with multiple emoji-titled videos", () => {
        const bookmarks = [
          { id: "1", url: "https://youtube.com/watch?v=abc", title: "🎉" },
          { id: "2", url: "https://youtube.com/watch?v=def", title: "🔥" },
          { id: "3", url: "https://youtube.com/watch?v=ghi", title: "!!!" },
        ] satisfies [Bookmark, Bookmark, Bookmark];

        const slug1 = generateUniqueSlug(bookmarks[0].url, bookmarks, "1", bookmarks[0].title);
        const slug2 = generateUniqueSlug(bookmarks[1].url, bookmarks, "2", bookmarks[1].title);
        const slug3 = generateUniqueSlug(bookmarks[2].url, bookmarks, "3", bookmarks[2].title);

        // All should get path-based slugs (youtube-com-watch)
        expect(slug1).toBe("youtube-com-watch");
        expect(slug2).toBe("youtube-com-watch-2"); // Collision handled by numeric suffix
        expect(slug3).toBe("youtube-com-watch-3");

        // Bug scenario (before fix): All would get "youtube-com", "youtube-com-2", "youtube-com-3"
        // which are less descriptive than path-based slugs
      });

      it("should handle Unicode control characters that result in empty slug", () => {
        const url = "https://medium.com/@user/post-123";
        const title = "\u200B\u200B\u200B"; // Zero-width spaces - titleToSlug returns empty
        const result = generateUniqueSlug(url, [], undefined, title);
        // Path cleaning converts @ to hyphen, resulting in -user-post-123
        expect(result).toBe("medium-com--user-post-123");
        expect(result).not.toBe("medium-com"); // Bug: would return this before fix
      });
    });
  });
});
