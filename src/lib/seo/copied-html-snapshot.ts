/**
 * Copied-HTML snapshot helpers for non-HTTP(S) document renderers (e.g., TRMNL Screenshot plugin).
 * @module lib/seo/copied-html-snapshot
 */

import { NEXT_PUBLIC_SITE_URL } from "@/lib/constants/client";

/**
 * Resolves the canonical HTTP(S) origin used as the fallback `<base href>` when
 * server-rendered HTML is loaded into a non-HTTP(S) document such as `about:blank`.
 */
export function resolveCopiedHtmlSiteOrigin(configuredSiteUrl?: string): string {
  const candidate = configuredSiteUrl?.trim() || NEXT_PUBLIC_SITE_URL;
  const parsedUrl = new URL(candidate);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(
      `[copied-html-snapshot] Expected http(s) site origin, received "${parsedUrl.protocol}".`,
    );
  }
  return parsedUrl.origin;
}

/**
 * Builds an inline `<head>` bootstrap script that activates only outside HTTP(S)
 * origins (`window.location.protocol !== "http:" && !== "https:"`).
 *
 * When a screenshot service fetches the page HTML and injects it into `about:blank`,
 * webpack chunks still invoke Next's client router, which crashes on
 * `new URL(canonicalUrl, "about:blank")` and surfaces Next's "This page couldn't load"
 * global error UI. Prepending `<base href>` fixes relative media URLs under
 * `images.unoptimized: true`, and installing inert chunk-queue sinks keeps the
 * server-rendered DOM and CSS intact without mutating standard browser globals or
 * running client hydration on non-HTTP(S) snapshots. Real `http:`/`https:` visits exit
 * immediately on the protocol check.
 */
export function buildCopiedHtmlSnapshotScript(configuredSiteUrl?: string): string {
  const baseHrefLiteral = JSON.stringify(
    `${resolveCopiedHtmlSiteOrigin(configuredSiteUrl)}/`,
  ).replaceAll("<", "\\u003c");

  return [
    "(function(){",
    'if(window.location.protocol==="http:"||window.location.protocol==="https:")return;',
    "var head=document.head;",
    'if(head&&!document.querySelector("base")){',
    'var base=document.createElement("base");',
    `base.href=${baseHrefLiteral};`,
    "head.prepend(base);",
    "}",
    "var noop=function(){return 0;};",
    "var sink={length:0,forEach:function(){}};",
    'Object.defineProperty(sink,"push",{get:function(){return noop;},set:function(){}});',
    'var keys=["webpackChunk_N_E","TURBOPACK"];',
    "for(var i=0;i<keys.length;i++){",
    "var key=keys[i];",
    "var desc=Object.getOwnPropertyDescriptor(window,key);",
    "if(!desc||desc.configurable){",
    "Object.defineProperty(window,key,{configurable:false,get:function(){return sink;},set:function(){}});",
    "}",
    "}",
    "})();",
  ].join("");
}
