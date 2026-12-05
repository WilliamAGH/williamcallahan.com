/** Domain utilities: content-sharing domain detection and title slugs. */

import { titleToSlug } from "../../../src/lib/utils/domain-utils";
import { isContentSharingDomain } from "../../../src/lib/config/content-sharing-domains";

describe("Domain Utilities", () => {
  describe("isContentSharingDomain", () => {
    describe("basic functionality", () => {
      it("should return true for YouTube", () => {
        expect(isContentSharingDomain("youtube.com")).toBe(true);
      });

      it("should return true for Reddit", () => {
        expect(isContentSharingDomain("reddit.com")).toBe(true);
      });

      it("should return true for Medium", () => {
        expect(isContentSharingDomain("medium.com")).toBe(true);
      });

      it("should return false for regular domains", () => {
        expect(isContentSharingDomain("example.com")).toBe(false);
      });

      it("should handle www prefix", () => {
        expect(isContentSharingDomain("www.youtube.com")).toBe(true);
        expect(isContentSharingDomain("www.reddit.com")).toBe(true);
      });

      it("should be case insensitive", () => {
        expect(isContentSharingDomain("YouTube.com")).toBe(true);
        expect(isContentSharingDomain("REDDIT.COM")).toBe(true);
      });
    });

    describe("subdomain fallback support", () => {
      it("should support old.reddit.com subdomain", () => {
        expect(isContentSharingDomain("old.reddit.com")).toBe(true);
      });

      it("should support m.youtube.com mobile subdomain", () => {
        expect(isContentSharingDomain("m.youtube.com")).toBe(true);
      });

      it("should support www.old.reddit.com (www + subdomain)", () => {
        expect(isContentSharingDomain("www.old.reddit.com")).toBe(true);
      });

      it("should support various Reddit subdomains", () => {
        expect(isContentSharingDomain("new.reddit.com")).toBe(true);
        expect(isContentSharingDomain("i.reddit.com")).toBe(true);
        expect(isContentSharingDomain("v.reddit.com")).toBe(true);
      });

      it("should support various YouTube subdomains", () => {
        expect(isContentSharingDomain("music.youtube.com")).toBe(true);
        expect(isContentSharingDomain("studio.youtube.com")).toBe(true);
      });

      it("should support GitHub subdomains", () => {
        expect(isContentSharingDomain("gist.github.com")).toBe(true);
        expect(isContentSharingDomain("raw.github.com")).toBe(true);
      });

      it("should support Twitter/X subdomains", () => {
        expect(isContentSharingDomain("mobile.twitter.com")).toBe(true);
        expect(isContentSharingDomain("mobile.x.com")).toBe(true);
      });

      it("should NOT match arbitrary subdomains of non-content-sharing domains", () => {
        expect(isContentSharingDomain("blog.example.com")).toBe(false);
        expect(isContentSharingDomain("api.example.com")).toBe(false);
      });
    });

    describe("explicit subdomain entries priority", () => {
      it("should match docs.google.com explicitly (not via google.com fallback)", () => {
        expect(isContentSharingDomain("docs.google.com")).toBe(true);
      });

      it("should match sheets.google.com explicitly", () => {
        expect(isContentSharingDomain("sheets.google.com")).toBe(true);
      });

      it("should match slides.google.com explicitly", () => {
        expect(isContentSharingDomain("slides.google.com")).toBe(true);
      });

      it("should NOT match random.google.com (google.com not in list)", () => {
        expect(isContentSharingDomain("random.google.com")).toBe(false);
        expect(isContentSharingDomain("mail.google.com")).toBe(false);
      });

      it("should match news.ycombinator.com explicitly", () => {
        expect(isContentSharingDomain("news.ycombinator.com")).toBe(true);
      });

      it("should NOT match other ycombinator.com subdomains", () => {
        expect(isContentSharingDomain("www.ycombinator.com")).toBe(false);
        expect(isContentSharingDomain("apply.ycombinator.com")).toBe(false);
      });
    });

    describe("edge cases", () => {
      it("should handle single-level domains (no fallback needed)", () => {
        expect(isContentSharingDomain("localhost")).toBe(false);
        expect(isContentSharingDomain("example")).toBe(false);
      });

      it("should handle deeply nested subdomains", () => {
        expect(isContentSharingDomain("a.b.c.reddit.com")).toBe(true);
        expect(isContentSharingDomain("deeply.nested.youtube.com")).toBe(true);
      });

      it("should handle country-code TLDs correctly", () => {
        // youtube.co.uk should NOT match (would need .co.uk TLD awareness)
        // This is a known limitation of the simple eTLD+1 heuristic
        expect(isContentSharingDomain("youtube.co.uk")).toBe(false);
      });
    });
  });

  describe("titleToSlug", () => {
    it("should convert title to lowercase slug", () => {
      expect(titleToSlug("How to Use OpenAI for Java")).toBe("how-to-use-openai-for-java");
    });

    it("should replace spaces with hyphens", () => {
      expect(titleToSlug("React Best Practices")).toBe("react-best-practices");
    });

    it("should remove special characters", () => {
      expect(titleToSlug("React: Best Practices!")).toBe("react-best-practices");
    });

    it("should handle ampersands by converting to 'and'", () => {
      expect(titleToSlug("Cats & Dogs")).toBe("cats-and-dogs");
    });

    it("should remove quotes and apostrophes", () => {
      expect(titleToSlug("It's a 'Great' Day")).toBe("its-a-great-day");
    });

    it("should collapse multiple hyphens", () => {
      expect(titleToSlug("Too---Many---Hyphens")).toBe("too-many-hyphens");
    });

    it("should trim leading and trailing hyphens", () => {
      expect(titleToSlug("---Trimmed---")).toBe("trimmed");
    });

    it("should handle empty strings", () => {
      expect(titleToSlug("")).toBe("");
    });

    it("should handle non-string inputs", () => {
      expect(titleToSlug(null as unknown as string)).toBe("");
      expect(titleToSlug(undefined as unknown as string)).toBe("");
    });

    it("should truncate at max length (default 60)", () => {
      const longTitle =
        "This is a very long title that exceeds the maximum allowed length for a slug";
      const result = titleToSlug(longTitle);
      expect(result.length).toBeLessThanOrEqual(60);
      expect(result).not.toMatch(/-$/); // Should not end with hyphen
    });

    it("should truncate at word boundary when possible", () => {
      const longTitle = "Understanding the Importance of Clean Code in Modern Software";
      const result = titleToSlug(longTitle);
      expect(result.length).toBeLessThanOrEqual(60);
      expect(result).not.toMatch(/-$/); // Should not end with hyphen
    });

    it("should respect custom max length", () => {
      const title = "A reasonably long title for testing";
      const result = titleToSlug(title, 20);
      expect(result.length).toBeLessThanOrEqual(20);
    });

    it("should handle programming language names with special characters", () => {
      // Real-world test case: technical bookmarks with C++, C#, etc.
      const title = "C++ & C# Programming Guide";
      const result = titleToSlug(title);
      // Ampersand becomes "and", special chars removed
      expect(result).toBe("c-and-c-programming-guide");
    });

    describe("diacritics and special characters", () => {
      it("should handle diacritics by removing them (café → caf)", () => {
        // Note: Current implementation removes diacritics via \W regex
        // Spaces are preserved as hyphens
        expect(titleToSlug("Café au Lait")).toBe("caf-au-lait");
      });

      it("should handle multiple diacritics (collapse when no space)", () => {
        // Diacritics removed without replacement, causing letters to collapse
        expect(titleToSlug("Naïve résumé")).toBe("nave-rsum");
      });

      it("should handle Spanish characters (ñ removed, letters collapse)", () => {
        // ñ removed from "mañana" → "maana", á removed from "será" → "ser"
        expect(titleToSlug("Mañana será hermoso")).toBe("maana-ser-hermoso");
      });

      it("should handle German umlauts (ö removed, letters collapse)", () => {
        // Ü removed from "Über" → "ber", ö removed from "schön" → "schn"
        expect(titleToSlug("Über schön")).toBe("ber-schn");
      });

      it("should handle French accents (è/é removed, letters collapse)", () => {
        // è removed from "Très" → "trs", é removed from "élégant" → "lgant"
        expect(titleToSlug("Très élégant")).toBe("trs-lgant");
      });

      it("should handle plus signs in programming contexts", () => {
        // Real test case from PR feedback
        // ++ removed, & becomes "and", # removed
        expect(titleToSlug("C++ & C#")).toBe("c-and-c");
      });

      it("should handle mixed diacritics and special characters", () => {
        // é removed from both words, : and ! removed, & becomes "and"
        expect(titleToSlug("Café & Résumé: A Guide!")).toBe("caf-and-rsum-a-guide");
      });
    });
  });
});
