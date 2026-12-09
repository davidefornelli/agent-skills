# What the page's canvas is drawn with

`react-flow.js` and `react-flow.css` are React and [React Flow](https://reactflow.dev), packed as
one file each, so that `loop-flow.html` needs no network, no install and no build. `loop-flow.mjs
view` serves them to the page; the page finds them as `window.LoopFlowLib` (`React`, `createRoot`,
`XY`, which is all of `@xyflow/react`). The page's own code is in `loop-flow.html`, plain
JavaScript with no JSX: changing it needs no build.

Versions: react 19.3.1, react-dom 19.3.1, @xyflow/react 13.0.1. Their licences, and those of what
they bring with them, are in `LICENSES.md`.

## Making the files again

Only to move to a newer version of React or React Flow. In an empty folder, with `entry.js` from
this folder:

```bash
npm install react react-dom @xyflow/react esbuild
npx esbuild entry.js --bundle --minify --format=iife \
  --define:process.env.NODE_ENV='"production"' --legal-comments=none --outfile=react-flow.js
npx esbuild node_modules/@xyflow/react/dist/style.css --minify --outfile=react-flow.css
```

Copy the two files here, update the versions above and `LICENSES.md`, then open a flow with
`loop-flow.mjs view` and try the Design tab: a new major version of React Flow can change what the
page uses.
