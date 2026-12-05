"use client";

import * as mdxRuntime from "@mdx-js/react";
import { type ComponentType } from "react";
import * as jsxProdRuntime from "react/jsx-runtime";
import * as jsxDevRuntime from "react/jsx-dev-runtime";

const compiledMdxCache = new Map<string, ComponentType>();

const devJsx = (...args: Parameters<typeof jsxDevRuntime.jsxDEV>) => {
  const [type, props, key, , source, self] = args;
  return jsxDevRuntime.jsxDEV(type, props, key, false, source, self);
};

const devJsxs = (...args: Parameters<typeof jsxDevRuntime.jsxDEV>) => {
  const [type, props, key, , source, self] = args;
  return jsxDevRuntime.jsxDEV(type, props, key, true, source, self);
};

const runtimeHelpers =
  process.env.NODE_ENV === "development"
    ? {
        Fragment: jsxDevRuntime.Fragment,
        jsx: devJsx,
        jsxs: devJsxs,
        jsxDEV: jsxDevRuntime.jsxDEV,
        _jsxDEV: jsxDevRuntime.jsxDEV,
      }
    : {
        Fragment: jsxProdRuntime.Fragment,
        jsx: jsxProdRuntime.jsx,
        jsxs: jsxProdRuntime.jsxs,
      };

export const buildMdxComponent = (
  content: import("next-mdx-remote").MDXRemoteSerializeResult<
    Record<string, unknown>,
    Record<string, unknown>
  >,
): ComponentType => {
  const cached = compiledMdxCache.get(content.compiledSource);
  if (cached) {
    return cached;
  }

  try {
    const scope = content.scope ?? {};
    const frontmatter = content.frontmatter ?? {};

    const fullScope: { [key: string]: unknown } = Object.assign(
      {
        opts: {
          ...mdxRuntime,
          ...runtimeHelpers,
        },
      },
      { frontmatter },
      scope,
    );

    const keys = Object.keys(fullScope);
    const values = Object.values(fullScope);
    const hydrateFn = Reflect.construct(Function, keys.concat(content.compiledSource)) as (
      ...fnArgs: unknown[]
    ) => { default: ComponentType };
    const { default: Component } = hydrateFn.apply(hydrateFn, values);
    const SafeComponent: ComponentType = (componentProps) => <Component {...componentProps} />;
    compiledMdxCache.set(content.compiledSource, SafeComponent);
    return SafeComponent;
  } catch (error) {
    console.error("[MDXContent] Failed to evaluate compiled MDX source", error);
    const Fallback: ComponentType = () => (
      <p className="text-red-600 dark:text-red-400">
        Unable to render this portion of the article. Please refresh or contact support if the issue
        persists.
      </p>
    );
    return Fallback;
  }
};
