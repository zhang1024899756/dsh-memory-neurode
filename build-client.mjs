/**
 * Build the browser half (client.js) of dsh-memory-neurode.
 *
 * The DSH client module system loads plugin bundles through
 * `window.__ModuleLoader__.load({ id, factory(require) })`, where `require`
 * resolves against the frozen host module table (react is in it; force-graph
 * is not). So force-graph and every other non-baseline dependency is inlined
 * by esbuild, `react` stays external, and the banner/footer wrap the CJS
 * bundle into the loader factory shape.
 */
import { build } from "esbuild";

const PACKAGE_ID = "dsh-memory-neurode";

const banner = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(PACKAGE_ID)},
  factory(require) {
    const module = { exports: {} };
    const exports = module.exports;`;

const footer = `    return module.exports;
  },
});`;

await build({
  entryPoints: ["client-src/index.tsx"],
  outfile: "client.js",
  bundle: true,
  minify: true,
  format: "cjs",
  target: "es2022",
  platform: "browser",
  jsx: "transform",
  jsxFactory: "React.createElement",
  jsxFragment: "React.Fragment",
  // react and react-dom are both in the host module table (ui-chat's own bundle
  // emits `require("react-dom")`), so the overlay can portal out of the
  // ui-layout overlay layer without shipping a second renderer.
  external: ["react", "react-dom"],
  banner: { js: banner },
  footer: { js: footer },
  legalComments: "none",
  logLevel: "info",
});
