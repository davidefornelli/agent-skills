// What the page of loop-flow.html needs to draw its canvas: React and React Flow, as one file.
import * as React from "react";
import { createRoot } from "react-dom/client";
import * as XY from "@xyflow/react";
window.LoopFlowLib = { React, createRoot, XY };
