import { defineConfig } from "tsup";

const externalizeSubpathsPlugin = {
  name: "externalize-subpaths",
  setup(build: {
    onResolve: (
      options: { filter: RegExp },
      callback: (args: { path: string }) => { path: string; external: boolean },
    ) => void;
  }) {
    build.onResolve({ filter: /^\.\.?\/core(?:\.js)?$/ }, () => ({
      path: "./core.js",
      external: true,
    }));
    build.onResolve({ filter: /^\.\/react(?:\.js)?$/ }, () => ({
      path: "./react.js",
      external: true,
    }));
  },
};

export default defineConfig([
  {
    entry: {
      core: "src/core.ts",
    },
    format: ["esm"],
    dts: true,
    sourcemap: true,
    clean: false,
    splitting: false,
    treeshake: false,
    target: "es2022",
  },
  {
    entry: {
      react: "src/react.ts",
    },
    format: ["esm"],
    dts: true,
    sourcemap: true,
    clean: false,
    splitting: false,
    treeshake: false,
    target: "es2022",
    external: ["react", "react-dom"],
    esbuildPlugins: [externalizeSubpathsPlugin],
    banner: {
      js: '"use client";',
    },
  },
  {
    entry: {
      index: "src/index.ts",
    },
    format: ["esm"],
    dts: true,
    sourcemap: true,
    clean: false,
    splitting: false,
    treeshake: false,
    target: "es2022",
    external: ["react", "react-dom"],
    esbuildPlugins: [externalizeSubpathsPlugin],
    banner: {
      js: '"use client";',
    },
  },
]);
