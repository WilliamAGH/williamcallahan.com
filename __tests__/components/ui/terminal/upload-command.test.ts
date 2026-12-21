/**
 * @fileoverview Unit tests for terminal upload and admin auth-gated commands
 * @vitest-environment jsdom
 */

import { describe, expect, it } from "vitest";
import { handleCommand } from "@/components/ui/terminal/commands.client";

describe("terminal upload and admin commands", () => {
  it("navigates signed-in users directly to /admin/upload and destination shortcuts", async () => {
    const signedIn = { isSignedIn: true, isConfigured: true };

    const plain = await handleCommand("upload", undefined, signedIn);
    expect(plain.navigation).toBe("/admin/upload");

    const books = await handleCommand("upload books", undefined, signedIn);
    expect(books.navigation).toBe("/admin/upload?dest=books%2Fepubs%2F");

    const covers = await handleCommand("upload covers", undefined, signedIn);
    expect(covers.navigation).toBe("/admin/upload?dest=books%2Fcovers%2F");

    const docs = await handleCommand("upload docs", undefined, signedIn);
    expect(docs.navigation).toBe("/admin/upload?dest=documents%2F");

    const admin = await handleCommand("admin", undefined, signedIn);
    expect(admin.navigation).toBe("/admin");
  });

  it("redirects signed-out users to /sign-in with redirect_url preserved when Clerk is configured", async () => {
    const signedOut = { isSignedIn: false, isConfigured: true };

    const books = await handleCommand("upload books", undefined, signedOut);
    expect(books.navigation).toBe(
      `/sign-in?redirect_url=${encodeURIComponent("/admin/upload?dest=books%2Fepubs%2F")}`,
    );

    const admin = await handleCommand("admin", undefined, signedOut);
    expect(admin.navigation).toBe(`/sign-in?redirect_url=${encodeURIComponent("/admin")}`);
  });

  it("lists upload and admin commands in terminal help output", async () => {
    const help = await handleCommand("help");
    const first = help.results[0];
    expect(first?.type).toBe("text");
    if (first?.type === "text") {
      expect(first.output).toContain("upload [target]");
      expect(first.output).toContain("admin");
    }
  });
});
